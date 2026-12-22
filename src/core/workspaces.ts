import { IdentifyError, newSecret, nextPage, verifyIdentifyToken } from "../auth.ts";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { ipKey } from "../limits.ts";
import { enqueue } from "../mail.ts";
import { SLUG } from "../text.ts";
import {
    type Ctx,
    displayName,
    email,
    emailUser,
    iso,
    line,
    type P,
    RESERVED_SLUGS,
    requireAdmin,
    requireUser,
    type UserRow,
    type Viewer,
    type WorkspaceRow,
    workspaceUrl,
} from "./context.ts";

export function workspaceBySlug(ctx: Ctx, slug: string): WorkspaceRow | null {
    return (
        ctx.db.get<WorkspaceRow>("SELECT * FROM workspaces WHERE slug = $s", { s: slug }) ?? null
    );
}

export function userById(ctx: Ctx, id: number): UserRow | null {
    return ctx.db.get<UserRow>("SELECT * FROM users WHERE id = $id", { id }) ?? null;
}

const workspaceJson = (ctx: Ctx, w: WorkspaceRow) => ({
    slug: w.slug,
    name: w.name,
    url: workspaceUrl(ctx, w),
});

export function listWorkspaces(ctx: Ctx) {
    const rows = ctx.db.all<WorkspaceRow>("SELECT * FROM workspaces ORDER BY name");
    return { workspaces: rows.map((w) => workspaceJson(ctx, w)) };
}

/** Only the local CLI (the operator) creates workspaces. */
export function createWorkspace(ctx: Ctx, p: P) {
    const slug = String(p.slug);
    if (!SLUG.test(slug) || RESERVED_SLUGS.has(slug)) {
        throw badRequest(
            "slug must be 1 to 40 lower-case letters, digits or hyphens, and not a reserved word",
        );
    }
    if (workspaceBySlug(ctx, slug)) throw conflict(`a workspace called ${slug} already exists`);
    const name = line(p.name, "name", 1, 80);
    const { id } = ctx.db.run(
        "INSERT INTO workspaces (slug, name, identify_secret, created_at) VALUES ($s, $n, $secret, $now)",
        { s: slug, n: name, secret: newSecret(), now: ctx.now() },
    );
    if (p.admin !== undefined) {
        const admin = emailUser(ctx, id, email(p.admin), null);
        ctx.db.run("UPDATE users SET role = 'admin' WHERE id = $id", { id: admin.id });
    }
    return { workspace: workspaceJson(ctx, workspaceBySlug(ctx, slug) as WorkspaceRow) };
}

export function getWorkspace(ctx: Ctx, v: Viewer) {
    const u = v.user;
    return {
        workspace: workspaceJson(ctx, v.workspace),
        viewer: u
            ? {
                  id: u.id,
                  name: displayName(u.name),
                  email: u.email,
                  emailUpdates: u.email_opt_out === 0,
                  kind: u.kind,
                  role: u.role,
              }
            : v.operator
              ? {
                    id: null,
                    name: "Operator",
                    email: null,
                    emailUpdates: false,
                    kind: "operator",
                    role: "admin",
                }
              : null,
    };
}

/** People choose the name shown with their posts, and whether status emails reach them. */
export function updateProfile(ctx: Ctx, v: Viewer, p: P) {
    const user = requireUser(v);
    const name = p.name === undefined ? user.name : line(p.name, "name", 1, 100);
    const optOut =
        p.emailUpdates === undefined ? user.email_opt_out : p.emailUpdates === true ? 0 : 1;
    ctx.db.run("UPDATE users SET name = $n, email_opt_out = $o WHERE id = $id", {
        id: user.id,
        n: name,
        o: optOut,
    });
    return { name: displayName(name), emailUpdates: optOut === 0 };
}

export function updateWorkspace(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const name = line(p.name, "name", 1, 80);
    ctx.db.run("UPDATE workspaces SET name = $n WHERE id = $id", { id: v.workspace.id, n: name });
    return { workspace: { ...workspaceJson(ctx, v.workspace), name } };
}

// --- members --------------------------------------------------------------------------------

const memberJson = (u: UserRow) => ({
    userId: u.id,
    email: u.email,
    name: displayName(u.name),
    role: u.role,
    signedIn: u.verified_at !== null,
});

export function listMembers(ctx: Ctx, v: Viewer) {
    requireAdmin(v);
    const rows = ctx.db.all<UserRow>(
        "SELECT * FROM users WHERE workspace_id = $w AND role IS NOT NULL ORDER BY role, email",
        { w: v.workspace.id },
    );
    return { members: rows.map(memberJson) };
}

function adminCount(ctx: Ctx, workspaceId: number): number {
    return ctx.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM users WHERE workspace_id = $w AND role = 'admin'",
        {
            w: workspaceId,
        },
    )?.n as number;
}

function keepAnAdmin(ctx: Ctx, v: Viewer, user: UserRow) {
    if (user.role === "admin" && adminCount(ctx, v.workspace.id) === 1) {
        throw conflict("a workspace needs at least one admin; add another one first");
    }
}

/** Gives a person a role by email address. They sign in with a magic link to that address. */
export function setMember(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const name = p.name === undefined ? null : line(p.name, "name", 1, 100);
    const user = emailUser(ctx, v.workspace.id, email(p.email), name);
    if (p.role !== "admin") keepAnAdmin(ctx, v, user);
    ctx.db.run("UPDATE users SET role = $r WHERE id = $id", { id: user.id, r: String(p.role) });
    return { member: memberJson(userById(ctx, user.id) as UserRow) };
}

export function removeMember(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const user = userById(ctx, Number(p.user));
    if (user === null || user.workspace_id !== v.workspace.id || user.role === null)
        throw notFound("no such member");
    keepAnAdmin(ctx, v, user);
    ctx.db.run("UPDATE users SET role = NULL WHERE id = $id", { id: user.id });
    ctx.db.run("DELETE FROM api_tokens WHERE user_id = $id", { id: user.id });
    return { removed: user.id };
}

// --- signing in -----------------------------------------------------------------------------

/**
 * Emails a one-time sign-in link. The answer is the same whether or not the address is known,
 * and both the address and the asking IP are rate limited.
 */
export function requestMagicLink(ctx: Ctx, v: Viewer, p: P) {
    const address = email(p.email);
    ctx.limiter.take("magicEmail", `${v.workspace.id}:${address}`);
    ctx.limiter.take("magicIp", ipKey(v.ip));
    const next = nextPage(p.next as string | undefined, v.workspace.slug);
    const token = ctx.auth.createMagicLink(v.workspace.id, address, next);
    const link = workspaceUrl(ctx, v.workspace, `/auth/verify?token=${token}`);
    enqueue(ctx, {
        to: address,
        subject: `Sign in to ${v.workspace.name}`,
        text: [
            `Use this link to sign in to ${v.workspace.name}. It works once, for 15 minutes:`,
            "",
            link,
            "",
            "If you didn't ask to sign in, ignore this email.",
            "",
        ].join("\n"),
        unsubscribe: null,
    });
    return { sent: true };
}

/** Uses a magic link and returns the signed-in user's ID and where to go next. */
export function signInWithEmail(
    ctx: Ctx,
    ws: WorkspaceRow,
    token: string,
): { userId: number; next: string } | null {
    return ctx.db.tx(() => {
        const link = ctx.auth.consumeMagicLink(ws.id, token);
        if (link === null) return null;
        const user = emailUser(ctx, ws.id, link.email, null);
        ctx.db.run("UPDATE users SET verified_at = COALESCE(verified_at, $now) WHERE id = $id", {
            id: user.id,
            now: ctx.now(),
        });
        return { userId: user.id, next: link.next };
    });
}

/**
 * Signs in a person from the workspace's own app. They are matched by the token's `sub` only:
 * the email in a token is kept for notifications and never used to find an account, so a
 * token can't take over an admin's or anyone else's account.
 */
export function identify(ctx: Ctx, ws: WorkspaceRow, token: string, ip: string): number {
    ctx.limiter.take("identifyIp", ipKey(ip));
    let claims: ReturnType<typeof verifyIdentifyToken>;
    try {
        claims = verifyIdentifyToken(token, ws.identify_secret, ctx.now());
    } catch (err) {
        if (err instanceof IdentifyError)
            throw new ApiError(401, `identify token rejected: ${err.message}`);
        throw err;
    }
    return ctx.db.tx(() => {
        if (!ctx.auth.useIdentifyToken(ws.id, claims.jti, claims.exp)) {
            throw new ApiError(401, "identify token rejected: it was already used");
        }
        const found = ctx.db.get<{ id: number }>(
            "SELECT id FROM users WHERE workspace_id = $w AND kind = 'identified' AND external_id = $x",
            { w: ws.id, x: claims.sub },
        );
        if (found) {
            ctx.db.run(
                "UPDATE users SET email = COALESCE($e, email), name = COALESCE($n, name) WHERE id = $id",
                {
                    id: found.id,
                    e: claims.email,
                    n: claims.name,
                },
            );
            return found.id;
        }
        return ctx.db.run(
            `INSERT INTO users (workspace_id, kind, external_id, email, name, verified_at, created_at)
             VALUES ($w, 'identified', $x, $e, $n, $now, $now)`,
            { w: ws.id, x: claims.sub, e: claims.email, n: claims.name, now: ctx.now() },
        ).id;
    });
}

// --- secrets and tokens ---------------------------------------------------------------------

export function getIdentifySecret(_ctx: Ctx, v: Viewer) {
    requireAdmin(v);
    return { secret: v.workspace.identify_secret };
}

/** A new identify secret: tokens signed with the old one stop working at once. */
export function rotateIdentifySecret(ctx: Ctx, v: Viewer) {
    requireAdmin(v);
    const secret = newSecret();
    ctx.db.run("UPDATE workspaces SET identify_secret = $s WHERE id = $id", {
        id: v.workspace.id,
        s: secret,
    });
    return { secret };
}

export function listApiTokens(ctx: Ctx, v: Viewer) {
    requireAdmin(v);
    const rows = ctx.db.all<{
        id: number;
        label: string;
        email: string | null;
        created_at: number;
        last_used_at: number | null;
    }>(
        `SELECT t.id, t.label, u.email, t.created_at, t.last_used_at FROM api_tokens t
         JOIN users u ON u.id = t.user_id WHERE u.workspace_id = $w ORDER BY t.id`,
        { w: v.workspace.id },
    );
    return {
        tokens: rows.map((t) => ({
            id: t.id,
            label: t.label,
            owner: t.email,
            createdAt: iso(t.created_at),
            lastUsedAt: iso(t.last_used_at),
        })),
    };
}

/** A token for the CLI and the MCP server over HTTP. It acts as the admin it belongs to. */
export function createApiToken(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const label = line(p.label, "label", 1, 80);
    let owner = v.user;
    if (v.operator) {
        if (p.email === undefined)
            throw badRequest("email of the admin who owns the token is required");
        owner =
            ctx.db.get<UserRow>(
                "SELECT * FROM users WHERE workspace_id = $w AND kind = 'email' AND email = $e",
                {
                    w: v.workspace.id,
                    e: email(p.email),
                },
            ) ?? null;
        if (owner === null || owner.role !== "admin")
            throw badRequest("that address is not an admin of this workspace");
    } else if (p.email !== undefined && p.email !== v.user?.email) {
        throw forbidden("you can only create tokens for yourself");
    }
    const { id, token } = ctx.auth.createApiToken((owner as UserRow).id, label);
    return { id, label, token };
}

export function revokeApiToken(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const r = ctx.db.run(
        "DELETE FROM api_tokens WHERE id = $id AND user_id IN (SELECT id FROM users WHERE workspace_id = $w)",
        { id: Number(p.token), w: v.workspace.id },
    );
    if (r.changes === 0) throw notFound("no such token");
    return { revoked: Number(p.token) };
}
