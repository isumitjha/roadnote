import type { Principal } from "../src/api.ts";
import { type App, openApp } from "../src/app.ts";
import { emailUser, type WorkspaceRow } from "../src/core/context.ts";
import { workspaceBySlug } from "../src/core/workspaces.ts";

export const BASE = "https://feedback.example.com";

/** API answers in tests: their shapes are asserted, not declared. */
// biome-ignore lint/suspicious/noExplicitAny: tests read answers by asserting on them
type Answer = any;
export const OPERATOR: Principal = { kind: "operator" };
export const ANON: Principal = { kind: "anonymous" };

export interface World {
    app: App;
    now: { ms: number };
    ws: WorkspaceRow;
    admin: Principal;
    /** Calls an API operation as `who`, from `ip`. */
    call: (
        who: Principal,
        op: string,
        params?: Record<string, unknown>,
        ip?: string,
    ) => { status: number; data: Answer; retryAfter?: number };
    /** An email user of the workspace (created if needed), as a signed-in caller. */
    person: (email: string, workspace?: WorkspaceRow) => Principal & { userId: number };
    outbox: () => { to_addr: string; subject: string; body: string }[];
}

/**
 * A workspace "acme" with an admin, a public board "features" and a private board "internal",
 * on an in-memory database with a clock the test moves.
 */
export function world(): World {
    const now = { ms: Date.UTC(2026, 5, 1, 12) };
    const app = openApp({ dbPath: ":memory:", baseUrl: BASE, now: () => now.ms });
    const call: World["call"] = (who, op, params = {}, ip = "203.0.113.9") =>
        app.api.call(who, ip, op, params) as { status: number; data: Answer; retryAfter?: number };
    const ok = (r: { status: number; data: unknown }) => {
        if (r.status >= 400) throw new Error(`setup failed: ${JSON.stringify(r.data)}`);
    };
    ok(
        call(OPERATOR, "createWorkspace", {
            slug: "acme",
            name: "Acme",
            admin: "admin@example.com",
        }),
    );
    ok(call(OPERATOR, "createBoard", { workspace: "acme", slug: "features", name: "Features" }));
    ok(
        call(OPERATOR, "createBoard", {
            workspace: "acme",
            slug: "internal",
            name: "Internal",
            private: true,
        }),
    );
    const ws = workspaceBySlug(app.ctx, "acme") as WorkspaceRow;
    const person: World["person"] = (email, workspace = ws) => {
        const u = emailUser(app.ctx, workspace.id, email, email.split("@")[0] as string);
        return { kind: "user", userId: u.id, workspaceId: workspace.id, via: "token" };
    };
    return {
        app,
        now,
        ws,
        admin: person("admin@example.com"),
        call,
        person,
        outbox: () =>
            app.db.all(
                "SELECT to_addr, subject, body FROM outbox WHERE sent_at IS NULL ORDER BY id",
            ),
    };
}

/** Creates a post as `who` and returns its ID. */
export function post(w: World, who: Principal, title: string, board = "features"): number {
    const r = w.call(who, "createPost", { workspace: "acme", board, title, body: "" });
    if (r.status !== 201) throw new Error(`createPost failed: ${JSON.stringify(r.data)}`);
    return r.data.post.id;
}

/** A browser with a cookie jar, talking to the server's handler directly (no port is bound). */
export class Browser {
    readonly cookies = new Map<string, string>();
    readonly app: App;
    readonly ip: string;
    lastHtml = "";

    constructor(app: App, ip = "198.51.100.7") {
        this.app = app;
        this.ip = ip;
    }

    async request(path: string, init: RequestInit = {}): Promise<Response> {
        const headers = new Headers(init.headers);
        if (this.cookies.size > 0) {
            headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
        }
        const res = await this.app.web.handle(
            new Request(`${BASE}${path}`, { ...init, headers }),
            this.ip,
        );
        for (const c of res.headers.getSetCookie()) {
            const [pair] = c.split(";");
            const [name, value] = (pair as string).split("=") as [string, string];
            if (/Max-Age=0/.test(c)) this.cookies.delete(name);
            else this.cookies.set(name, value);
        }
        return res;
    }

    async get(path: string): Promise<Response> {
        const res = await this.request(path);
        if ((res.headers.get("content-type") ?? "").startsWith("text/html")) {
            this.lastHtml = await res.clone().text();
        }
        return res;
    }

    /** The CSRF token of the last page loaded. */
    csrf(): string {
        const m = /name="_csrf" value="([^"]+)"/.exec(this.lastHtml);
        if (!m) throw new Error("no CSRF token on the last page");
        return m[1] as string;
    }

    post(path: string, form: Record<string, string>, headers: Record<string, string> = {}) {
        return this.request(path, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
            body: new URLSearchParams(form).toString(),
        });
    }

    /** Runs an API operation through a page form, the way a person clicking a button does. */
    async act(slug: string, op: string, fields: Record<string, string>, from = `/${slug}`) {
        await this.get(from);
        return this.post(`/${slug}/do`, { _op: op, _csrf: this.csrf(), _back: from, ...fields });
    }
}

/** Signs a browser in through the whole magic-link flow, as a person would. */
export async function signIn(b: Browser, w: World, email: string): Promise<void> {
    await b.get("/acme/login");
    const sent = await b.post("/acme/do", {
        _op: "requestMagicLink",
        _csrf: b.csrf(),
        _back: "/acme/login?sent=1",
        email,
    });
    if (sent.status !== 303) throw new Error(`magic link request failed: ${sent.status}`);
    const mail = w
        .outbox()
        .filter((m) => m.to_addr === email)
        .pop();
    const token = /token=([\w-]+)/.exec(mail?.body ?? "")?.[1];
    if (!token) throw new Error("no magic link was queued");
    w.app.db.run("DELETE FROM outbox");
    await b.get(`/acme/auth/verify?token=${token}`);
    const done = await b.post("/acme/auth/verify", { _csrf: b.csrf(), token });
    if (done.status !== 303) throw new Error(`verify failed: ${done.status}`);
}
