import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.ts";
import { cleanLine, normalizeEmail } from "./text.ts";

export const SESSION_MS = 30 * 24 * 3_600_000;
export const MAGIC_LINK_MS = 15 * 60_000;
/** Identify tokens may live at most this long, so a token that leaks from a URL is soon useless. */
export const IDENTIFY_MAX_SECONDS = 15 * 60;
const CLOCK_SKEW_SECONDS = 60;

export function newSecret(bytes = 32): string {
    return randomBytes(bytes).toString("base64url");
}

export function sha256(text: string): string {
    return createHash("sha256").update(text).digest("base64url");
}

export function sameText(a: string, b: string): boolean {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
}

/** A path on this server, never another site: "/x" yes; "//evil.example", "/\\evil" or "x" no. */
export function localPath(next: string | null | undefined, fallback: string): string {
    if (typeof next !== "string" || !/^\/(?![/\\])[\x21-\x7e]*$/.test(next)) return fallback;
    return next;
}

const ACTIONS = new Set(["identify", "auth", "logout", "do", "unsubscribe", "login"]);

/**
 * Where to send someone after they sign in: a page of this workspace. Never another sign-in
 * step, which could swap their fresh session for someone else's.
 */
export function nextPage(next: string | null | undefined, slug: string): string {
    const home = `/${slug}`;
    const path = localPath(next, home);
    let segments: string[];
    try {
        // Read as the router will: URL rules (dot segments, backslashes), empty segments
        // dropped, each segment decoded. "/acme//identify" and "/acme/%69dentify" are identify.
        segments = new URL(path, "http://local").pathname
            .split("/")
            .filter(Boolean)
            .map(decodeURIComponent);
    } catch {
        return home;
    }
    const [first, second] = segments;
    if (first !== slug || (second !== undefined && ACTIONS.has(second))) return home;
    return path;
}

export interface IdentifyClaims {
    sub: string;
    email: string | null;
    name: string | null;
    exp: number;
    jti: string;
}

export class IdentifyError extends Error {}

function decodeJson(part: string): Record<string, unknown> | null {
    try {
        const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
        return typeof value === "object" && value !== null && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : null;
    } catch {
        return null;
    }
}

/**
 * Checks an identify token: a JWT signed with HS256 and the workspace's identify secret. Only
 * HS256 is accepted (never "none" or a public-key algorithm). `sub`, `exp` and `jti` are
 * required; the token may be valid for at most IDENTIFY_MAX_SECONDS. Replays are checked by the
 * caller against the stored `jti`s.
 */
export function verifyIdentifyToken(token: string, secret: string, nowMs: number): IdentifyClaims {
    const parts = token.split(".");
    if (parts.length !== 3 || token.length > 4096) throw new IdentifyError("malformed token");
    const [head, body, signature] = parts as [string, string, string];
    const header = decodeJson(head);
    if (header === null || header.alg !== "HS256") throw new IdentifyError("alg must be HS256");
    const expected = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
    if (!sameText(signature, expected)) throw new IdentifyError("signature does not match");
    const c = decodeJson(body);
    if (c === null) throw new IdentifyError("malformed claims");
    const now = nowMs / 1000;
    if (typeof c.exp !== "number" || !Number.isFinite(c.exp))
        throw new IdentifyError("exp is required");
    if (c.exp <= now) throw new IdentifyError("token expired");
    if (c.exp > now + IDENTIFY_MAX_SECONDS + CLOCK_SKEW_SECONDS) {
        throw new IdentifyError(`exp may be at most ${IDENTIFY_MAX_SECONDS} seconds ahead`);
    }
    if (c.iat !== undefined && (typeof c.iat !== "number" || c.iat > now + CLOCK_SKEW_SECONDS)) {
        throw new IdentifyError("iat is in the future");
    }
    if (typeof c.sub !== "string" || c.sub.length === 0 || c.sub.length > 200) {
        throw new IdentifyError("sub must be a string of 1 to 200 characters");
    }
    if (typeof c.jti !== "string" || c.jti.length < 8 || c.jti.length > 200) {
        throw new IdentifyError("jti must be a unique string of 8 to 200 characters");
    }
    let email: string | null = null;
    if (c.email !== undefined && c.email !== null) {
        email = typeof c.email === "string" ? normalizeEmail(c.email) : null;
        if (email === null) throw new IdentifyError("email is not a valid address");
    }
    let name: string | null = null;
    if (typeof c.name === "string") name = cleanLine(c.name).slice(0, 100) || null;
    return { sub: c.sub, email, name, exp: c.exp, jti: c.jti };
}

/** Signs an identify token; for tests and for the README's example. */
export function signIdentifyToken(claims: Record<string, unknown>, secret: string): string {
    const head = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const sig = createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url");
    return `${head}.${body}.${sig}`;
}

/**
 * Sessions, magic links, identify replays, API tokens and signed values. Every secret token is
 * stored only as a SHA-256 hash.
 */
export class Auth {
    private readonly db: Db;
    private readonly key: string;
    private readonly now: () => number;

    constructor(db: Db, now: () => number) {
        this.db = db;
        this.key = db.meta("secret") as string;
        this.now = now;
    }

    sign(purpose: string, data: string): string {
        return createHmac("sha256", this.key).update(`${purpose}\u0000${data}`).digest("base64url");
    }

    checkSigned(purpose: string, data: string, mac: string | null | undefined): boolean {
        return typeof mac === "string" && sameText(mac, this.sign(purpose, data));
    }

    createSession(userId: number): string {
        const token = newSecret();
        const now = this.now();
        this.db.run("DELETE FROM sessions WHERE expires_at <= $now", { now });
        this.db.run(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($h, $u, $now, $exp)",
            { h: sha256(token), u: userId, now, exp: now + SESSION_MS },
        );
        return token;
    }

    sessionUser(token: string | undefined): number | null {
        if (token === undefined || token.length > 200) return null;
        const row = this.db.get<{ user_id: number }>(
            "SELECT user_id FROM sessions WHERE token_hash = $h AND expires_at > $now",
            { h: sha256(token), now: this.now() },
        );
        return row?.user_id ?? null;
    }

    endSession(token: string | undefined): void {
        if (token !== undefined)
            this.db.run("DELETE FROM sessions WHERE token_hash = $h", { h: sha256(token) });
    }

    createMagicLink(workspaceId: number, email: string, next: string): string {
        const token = newSecret();
        const now = this.now();
        this.db.run("DELETE FROM magic_links WHERE expires_at <= $cutoff", {
            cutoff: now - MAGIC_LINK_MS,
        });
        this.db.run(
            `INSERT INTO magic_links (token_hash, workspace_id, email, next, created_at, expires_at)
             VALUES ($h, $w, $email, $next, $now, $exp)`,
            { h: sha256(token), w: workspaceId, email, next, now, exp: now + MAGIC_LINK_MS },
        );
        return token;
    }

    /** Whether a magic link can still be used, without using it. */
    peekMagicLink(workspaceId: number, token: string): boolean {
        return (
            this.db.get(
                `SELECT 1 FROM magic_links WHERE token_hash = $h AND workspace_id = $w
                 AND used_at IS NULL AND expires_at > $now`,
                { h: sha256(token), w: workspaceId, now: this.now() },
            ) !== undefined
        );
    }

    /**
     * Uses a magic link: only once, only before it expires, only in its own workspace. Every
     * other unused link for the same address is cancelled too.
     */
    consumeMagicLink(workspaceId: number, token: string): { email: string; next: string } | null {
        return this.db.tx(() => {
            const now = this.now();
            const h = sha256(token);
            const used = this.db.run(
                `UPDATE magic_links SET used_at = $now WHERE token_hash = $h AND workspace_id = $w
                 AND used_at IS NULL AND expires_at > $now`,
                { h, w: workspaceId, now },
            );
            if (used.changes !== 1) return null;
            const link = this.db.get<{ email: string; next: string }>(
                "SELECT email, next FROM magic_links WHERE token_hash = $h",
                { h },
            ) as { email: string; next: string };
            this.db.run(
                "UPDATE magic_links SET used_at = $now WHERE workspace_id = $w AND email = $e AND used_at IS NULL",
                { now, w: workspaceId, e: link.email },
            );
            return link;
        });
    }

    /** Records an identify token's jti; false if it was used before (a replay). */
    useIdentifyToken(workspaceId: number, jti: string, exp: number): boolean {
        const now = this.now();
        this.db.run("DELETE FROM identify_tokens WHERE expires_at <= $now", { now });
        const r = this.db.run(
            "INSERT OR IGNORE INTO identify_tokens (workspace_id, jti, expires_at) VALUES ($w, $jti, $exp)",
            // Kept past exp plus the clock skew allowance, so a replay is caught while still valid.
            { w: workspaceId, jti, exp: Math.ceil(exp * 1000) + CLOCK_SKEW_SECONDS * 1000 },
        );
        return r.changes === 1;
    }

    createApiToken(userId: number, label: string): { id: number; token: string } {
        const token = `rn_${newSecret()}`;
        const { id } = this.db.run(
            "INSERT INTO api_tokens (user_id, token_hash, label, created_at) VALUES ($u, $h, $l, $now)",
            { u: userId, h: sha256(token), l: label, now: this.now() },
        );
        return { id, token };
    }

    apiTokenUser(token: string): number | null {
        if (!token.startsWith("rn_") || token.length > 200) return null;
        const h = sha256(token);
        const row = this.db.get<{ user_id: number }>(
            "SELECT user_id FROM api_tokens WHERE token_hash = $h",
            { h },
        );
        if (row === undefined) return null;
        this.db.run("UPDATE api_tokens SET last_used_at = $now WHERE token_hash = $h", {
            h,
            now: this.now(),
        });
        return row.user_id;
    }
}
