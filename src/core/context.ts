import type { Auth } from "../auth.ts";
import type { Db } from "../db.ts";
import { ApiError, badRequest, forbidden, notFound } from "../errors.ts";
import { ipKey, type Limiter, type LimitName } from "../limits.ts";
import { cleanLine, cleanText, normalizeEmail } from "../text.ts";

export interface Ctx {
    db: Db;
    auth: Auth;
    limiter: Limiter;
    /** The server's public origin, for links in emails and feeds. */
    baseUrl: string;
    now: () => number;
}

export const STATUSES = ["open", "planned", "in_progress", "done", "closed"] as const;
export type Status = (typeof STATUSES)[number];
export const STATUS_LABELS: Record<Status, string> = {
    open: "Open",
    planned: "Planned",
    in_progress: "In progress",
    done: "Done",
    closed: "Closed",
};
/** People can vote on ideas that are still ahead. */
export const VOTEABLE = new Set<string>(["open", "planned", "in_progress"]);
/** Voters get one email when a post reaches each of these. */
export const NOTIFY = new Set<string>(["planned", "in_progress", "done"]);

export const RESERVED_SLUGS = new Set([
    "api",
    "static",
    "healthz",
    "openapi.json",
    "favicon.ico",
    "robots.txt",
    "auth",
    "login",
    "logout",
    "admin",
]);

export interface WorkspaceRow {
    id: number;
    slug: string;
    name: string;
    identify_secret: string;
    created_at: number;
}

export interface UserRow {
    id: number;
    workspace_id: number;
    kind: "email" | "identified";
    email: string | null;
    external_id: string | null;
    name: string | null;
    role: "admin" | "member" | null;
    email_opt_out: number;
    verified_at: number | null;
    created_at: number;
}

/** Who is asking, inside one workspace. The local CLI is the operator and may do anything. */
export interface Viewer {
    workspace: WorkspaceRow;
    user: UserRow | null;
    operator: boolean;
    ip: string;
}

export type P = Record<string, unknown>;

export const isAdmin = (v: Viewer) => v.operator || v.user?.role === "admin";
/** Admins and members: they see private boards and internal comments. */
export const isStaff = (v: Viewer) => v.operator || (v.user?.role ?? null) !== null;

export function requireAdmin(v: Viewer): void {
    if (!isAdmin(v))
        throw v.user ? forbidden("only admins can do this") : new ApiError(401, "sign in first");
}

export function requireUser(v: Viewer): UserRow {
    if (v.user === null) throw new ApiError(401, "sign in first");
    return v.user;
}

/** Rate limits apply to everyone except admins and the local CLI. */
export function limit(ctx: Ctx, v: Viewer, user: LimitName, ip: LimitName): void {
    if (isAdmin(v)) return;
    if (v.user) ctx.limiter.take(user, String(v.user.id));
    ctx.limiter.take(ip, ipKey(v.ip));
}

export const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

export function displayName(name: string | null | undefined): string {
    return name && name.trim() !== "" ? name : "Anonymous";
}

/** A one-line field: trimmed, whitespace collapsed, within its length limits. */
export function line(value: unknown, field: string, min: number, max: number): string {
    const s = cleanLine(String(value ?? ""));
    if (s.length < min)
        throw badRequest(
            min <= 1 ? `${field} is required` : `${field} must be at least ${min} characters`,
        );
    if (s.length > max) throw badRequest(`${field} must be at most ${max} characters`);
    return s;
}

/** A multi-line field. */
export function text(value: unknown, field: string, max: number, min = 0): string {
    const s = cleanText(String(value ?? ""));
    if (s.length < min) throw badRequest(`${field} is required`);
    if (s.length > max) throw badRequest(`${field} must be at most ${max} characters`);
    return s;
}

export function email(value: unknown): string {
    const e = normalizeEmail(String(value ?? ""));
    if (e === null) throw badRequest("email is not a valid address");
    return e;
}

export function workspaceUrl(ctx: Ctx, ws: WorkspaceRow, path = ""): string {
    return `${ctx.baseUrl}/${ws.slug}${path}`;
}

export interface BoardRow {
    id: number;
    slug: string;
    name: string;
    description: string;
    private: number;
}

/** A board the viewer may see, or 404: a private board looks exactly like a missing one. */
export function visibleBoard(ctx: Ctx, v: Viewer, slug: unknown): BoardRow {
    const b = ctx.db.get<BoardRow>(
        "SELECT id, slug, name, description, private FROM boards WHERE workspace_id = $w AND slug = $s",
        { w: v.workspace.id, s: String(slug) },
    );
    if (b === undefined || (b.private === 1 && !isStaff(v))) throw notFound("no such board");
    return b;
}

export interface PostRow {
    id: number;
    board_id: number;
    author_id: number | null;
    title: string;
    body: string;
    status: Status;
    merged_into: number | null;
    board_private: number;
}

/** A post the viewer may see, or 404. Posts of other workspaces are never found. */
export function visiblePost(ctx: Ctx, v: Viewer, id: unknown): PostRow {
    const p = ctx.db.get<PostRow>(
        `SELECT p.id, p.board_id, p.author_id, p.title, p.body, p.status, p.merged_into,
                b.private AS board_private
         FROM posts p JOIN boards b ON b.id = p.board_id
         WHERE p.id = $id AND p.workspace_id = $w`,
        { id: Number(id), w: v.workspace.id },
    );
    if (p === undefined || (p.board_private === 1 && !isStaff(v))) throw notFound("no such post");
    return p;
}

/** An open post: merged posts are only a pointer to the post they were merged into. */
export function livePost(ctx: Ctx, v: Viewer, id: unknown): PostRow {
    const p = visiblePost(ctx, v, id);
    if (p.merged_into !== null) {
        throw new ApiError(409, "this post was merged into another post");
    }
    return p;
}

/**
 * The email user for an address in a workspace, created if needed. Creating one grants nothing:
 * signing in as it still needs the magic link sent to that address.
 */
export function emailUser(
    ctx: Ctx,
    workspaceId: number,
    address: string,
    name: string | null,
): UserRow {
    const found = ctx.db.get<UserRow>(
        "SELECT * FROM users WHERE workspace_id = $w AND kind = 'email' AND email = $e",
        { w: workspaceId, e: address },
    );
    if (found) return found;
    const { id } = ctx.db.run(
        "INSERT INTO users (workspace_id, kind, email, name, created_at) VALUES ($w, 'email', $e, $n, $now)",
        { w: workspaceId, e: address, n: name, now: ctx.now() },
    );
    return ctx.db.get<UserRow>("SELECT * FROM users WHERE id = $id", { id }) as UserRow;
}
