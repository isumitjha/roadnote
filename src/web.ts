import type { Api, CallResult, Principal } from "./api.ts";
import { localPath, newSecret, nextPage } from "./auth.ts";
import type { WorkspaceRow } from "./core/context.ts";
import type { PostJson } from "./core/posts.ts";
import { identify, signInWithEmail, userById, workspaceBySlug } from "./core/workspaces.ts";
import { buildOpenApi } from "./openapi.ts";
import { BY_NAME, isChange } from "./operations.ts";
import * as pages from "./pages.ts";
import { renderRss } from "./rss.ts";
import { STYLE } from "./style.ts";

const SECURITY_HEADERS: Record<string, string> = {
    // No scripts at all; styles only from this server; forms only post back here.
    "content-security-policy":
        "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "x-frame-options": "DENY",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
};

export interface WebOptions {
    api: Api;
    /** The public origin, such as https://feedback.example.com. https turns on secure cookies. */
    baseUrl: string;
    log?: (message: string) => void;
}

interface Visit {
    req: Request;
    url: URL;
    ip: string;
    cookies: Map<string, string>;
    /** Cookies to set on the response. */
    setCookies: string[];
    csrfSeed: string;
}

function parseCookies(header: string | null): Map<string, string> {
    const out = new Map<string, string>();
    for (const part of (header ?? "").split(";")) {
        const i = part.indexOf("=");
        if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    return out;
}

const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json; charset=utf-8", ...headers },
    });

const page = (status: number, body: string) =>
    new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

const redirect = (to: string) => new Response(null, { status: 303, headers: { location: to } });

const csvFile = (body: string) =>
    new Response(body, {
        headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": 'attachment; filename="posts.csv"',
        },
    });

/**
 * Every route: the JSON API, the pages, the form posts behind them, sign-in, the feed and the
 * health check. Pages and forms call the same API operations as any other client.
 */
export class Web {
    private readonly api: Api;
    private readonly secure: boolean;
    private readonly origin: string;
    private readonly baseUrl: string;
    private readonly log: (message: string) => void;
    private readonly openapi: string;

    constructor(o: WebOptions) {
        this.api = o.api;
        this.baseUrl = o.baseUrl;
        this.origin = new URL(o.baseUrl).origin;
        this.secure = this.origin.startsWith("https:");
        this.log = o.log ?? (() => {});
        this.openapi = JSON.stringify(buildOpenApi(o.baseUrl), null, 2);
    }

    private get ctx() {
        return this.api.ctx;
    }

    /** `__Host-` cookies can't be set by subdomains or over plain HTTP. */
    private cookieName(base: string): string {
        return this.secure ? `__Host-${base}` : base;
    }

    private cookie(base: string, value: string, maxAgeSeconds: number): string {
        return `${this.cookieName(base)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${this.secure ? "; Secure" : ""}`;
    }

    async handle(req: Request, ip: string): Promise<Response> {
        let res: Response;
        const cookies = parseCookies(req.headers.get("cookie"));
        const seed = cookies.get(this.cookieName("rn_csrf"));
        const visit: Visit = {
            req,
            url: new URL(req.url),
            ip,
            cookies,
            setCookies: [],
            csrfSeed: seed && /^[\w-]{20,100}$/.test(seed) ? seed : "",
        };
        try {
            res = await this.route(visit);
        } catch (err) {
            this.log(
                `request failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
            );
            res = new Response("Something went wrong.", {
                status: 500,
                headers: { "content-type": "text/plain" },
            });
        }
        for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
        if (this.secure) res.headers.set("strict-transport-security", "max-age=31536000");
        if (!res.headers.has("cache-control")) res.headers.set("cache-control", "no-store");
        for (const c of visit.setCookies) res.headers.append("set-cookie", c);
        return res;
    }

    private async route(v: Visit): Promise<Response> {
        const path = v.url.pathname;
        const method = v.req.method === "HEAD" ? "GET" : v.req.method;
        if (path === "/healthz") return this.health();
        if (path === "/static/style.css") {
            return new Response(STYLE, {
                headers: {
                    "content-type": "text/css; charset=utf-8",
                    "cache-control": "public, max-age=3600",
                },
            });
        }
        if (path === "/openapi.json") {
            return new Response(this.openapi, {
                headers: { "content-type": "application/json; charset=utf-8" },
            });
        }
        if (path.startsWith("/api/")) return this.apiRequest(v, method, path);
        let segments: string[];
        try {
            segments = path.split("/").filter(Boolean).map(decodeURIComponent);
        } catch {
            return page(
                400,
                pages.messagePage(
                    this.chrome(v, null, null),
                    "Bad request",
                    "That address is malformed.",
                ),
            );
        }
        if (segments.length === 0) {
            if (method !== "GET") return new Response("Method not allowed", { status: 405 });
            // A server with one workspace opens it; one hosting several never lists them.
            const list = this.call(v, { kind: "operator" }, "listWorkspaces", {}).data as {
                workspaces: { slug: string }[];
            };
            if (list.workspaces.length === 1)
                return redirect(`/${(list.workspaces[0] as { slug: string }).slug}`);
            return page(
                200,
                pages.workspacesPage(this.chrome(v, null, null), list.workspaces.length === 0),
            );
        }
        const ws = workspaceBySlug(this.ctx, segments[0] as string);
        if (ws === null)
            return page(
                404,
                pages.messagePage(
                    this.chrome(v, null, null),
                    "Not found",
                    "There is no such page.",
                ),
            );
        return this.workspaceRoute(v, method, ws, segments.slice(1));
    }

    private health(): Response {
        try {
            this.ctx.db.get("SELECT 1");
            return json(200, { status: "ok" });
        } catch {
            return json(503, { status: "unavailable" });
        }
    }

    // --- callers and CSRF -------------------------------------------------------------------

    private sessionToken(v: Visit, ws: WorkspaceRow): string | undefined {
        return v.cookies.get(this.cookieName(`rn_${ws.slug}`));
    }

    private principal(v: Visit, ws: WorkspaceRow): Principal {
        const userId = this.ctx.auth.sessionUser(this.sessionToken(v, ws));
        const user = userId === null ? null : userById(this.ctx, userId);
        if (user === null || user.workspace_id !== ws.id) return { kind: "anonymous" };
        return { kind: "user", userId: user.id, workspaceId: ws.id, via: "session" };
    }

    /** A token for this browser's forms, bound to its CSRF cookie and its session. */
    private csrf(v: Visit, ws: WorkspaceRow | null): string {
        if (v.csrfSeed === "") {
            v.csrfSeed = newSecret(24);
            v.setCookies.push(this.cookie("rn_csrf", v.csrfSeed, 400 * 86_400));
        }
        const session = ws ? (this.sessionToken(v, ws) ?? "") : "";
        return this.ctx.auth.sign("csrf", `${v.csrfSeed}\u0000${session}`);
    }

    private csrfValid(v: Visit, ws: WorkspaceRow, token: string | null): boolean {
        if (v.csrfSeed === "" || token === null) return false;
        const session = this.sessionToken(v, ws) ?? "";
        return this.ctx.auth.checkSigned("csrf", `${v.csrfSeed}\u0000${session}`, token);
    }

    /** Browsers say where a form or request came from; anything from another site is refused. */
    private sameOrigin(v: Visit): boolean {
        const origin = v.req.headers.get("origin");
        return origin === null || origin === this.origin;
    }

    private call(
        v: Visit,
        principal: Principal,
        op: string,
        params: Record<string, unknown>,
        fromStrings = false,
    ): CallResult {
        return this.api.call(principal, v.ip, op, params, fromStrings);
    }

    private chrome(
        v: Visit,
        ws: WorkspaceRow | null,
        viewer: pages.ViewerJson | null,
    ): pages.Chrome {
        return {
            workspace: ws ? { slug: ws.slug, name: ws.name } : null,
            viewer,
            csrf: this.csrf(v, ws),
            path: v.url.pathname + v.url.search,
        };
    }

    // --- the JSON API -----------------------------------------------------------------------

    private async apiRequest(v: Visit, method: string, path: string): Promise<Response> {
        const found = this.api.match(method, path);
        if (found === null) return json(404, { error: "no such API route" });
        if (found === "method") return json(405, { error: "method not allowed" });
        const { op, params } = found;
        const raw: Record<string, unknown> = { ...params };
        let principal: Principal;
        const ws =
            params.workspace === undefined ? null : workspaceBySlug(this.ctx, params.workspace);
        const auth = v.req.headers.get("authorization");
        if (auth !== null) {
            const userId = auth.startsWith("Bearer ")
                ? this.ctx.auth.apiTokenUser(auth.slice(7).trim())
                : null;
            const user = userId === null ? null : userById(this.ctx, userId);
            if (user === null)
                return json(401, { error: "invalid API token" }, { "www-authenticate": "Bearer" });
            principal = {
                kind: "user",
                userId: user.id,
                workspaceId: user.workspace_id,
                via: "token",
            };
        } else {
            principal = ws ? this.principal(v, ws) : { kind: "anonymous" };
        }
        if (isChange(op)) {
            if (!this.sameOrigin(v))
                return json(403, { error: "cross-origin requests are not accepted" });
            // Browser sessions need the page's CSRF token; API tokens are not sent by browsers.
            if (
                principal.kind === "user" &&
                principal.via === "session" &&
                !(ws && this.csrfValid(v, ws, v.req.headers.get("x-csrf-token")))
            ) {
                return json(403, { error: "missing or wrong x-csrf-token header" });
            }
            const body = await v.req.text();
            if (body.trim() !== "") {
                // A form on another site can't send JSON without asking first, and we never say yes.
                if (!(v.req.headers.get("content-type") ?? "").startsWith("application/json")) {
                    return json(415, { error: "send JSON with content-type application/json" });
                }
                let parsed: unknown;
                try {
                    parsed = JSON.parse(body);
                } catch {
                    return json(400, { error: "the body is not valid JSON" });
                }
                if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                    return json(400, { error: "the body must be a JSON object" });
                }
                for (const [k, val] of Object.entries(parsed)) {
                    if (k === "__proto__")
                        return json(400, { error: "unknown parameter __proto__" });
                    if (!Object.hasOwn(params, k)) raw[k] = val;
                }
            }
            for (const [k, val] of v.url.searchParams) {
                if (k !== "dryRun") return json(400, { error: `unknown query parameter ${k}` });
                raw.dryRun = val === "true";
            }
        } else {
            for (const [k, val] of v.url.searchParams) {
                if (k === "__proto__") return json(400, { error: "unknown parameter __proto__" });
                if (!Object.hasOwn(params, k)) raw[k] = val;
            }
        }
        const r = this.call(v, principal, op.name, raw);
        if (op.result === "Csv" && r.status === 200)
            return csvFile((r.data as { csv: string }).csv);
        return json(r.status, r.data, r.retryAfter ? { "retry-after": String(r.retryAfter) } : {});
    }

    // --- pages ------------------------------------------------------------------------------

    private async workspaceRoute(
        v: Visit,
        method: string,
        ws: WorkspaceRow,
        rest: string[],
    ): Promise<Response> {
        const [first, second, ...more] = rest;
        const principal = this.principal(v, ws);
        const viewer = (
            this.call(v, principal, "getWorkspace", { workspace: ws.slug }).data as {
                viewer: pages.ViewerJson | null;
            }
        ).viewer;
        const c = this.chrome(v, ws, viewer);
        const get = (op: string, params: Record<string, unknown> = {}) =>
            this.call(v, principal, op, { workspace: ws.slug, ...params }, true);
        const fail = (r: CallResult) =>
            page(
                r.status,
                pages.messagePage(
                    c,
                    r.status === 404 ? "Not found" : "That didn't work",
                    (r.data as { error: string }).error,
                    `/${ws.slug}`,
                ),
            );
        const only = (m: string) =>
            method === m
                ? null
                : new Response("Method not allowed", { status: 405, headers: { allow: m } });

        if (first === "do" && rest.length === 1)
            return only("POST") ?? this.formPost(v, ws, principal, c);
        if (first === "logout" && rest.length === 1) return only("POST") ?? this.logout(v, ws);
        if (first === "identify" && rest.length === 1) return this.identify(v, ws, method, c);
        if (first === "auth" && second === "verify" && more.length === 0)
            return this.verify(v, ws, method, c);
        if (first === "unsubscribe" && rest.length === 1) return this.unsubscribe(v, ws, method, c);
        if (method !== "GET")
            return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });

        if (rest.length === 0) {
            const boards = get("listBoards");
            const trending = get("listPosts", { sort: "trending", limit: "10" });
            const latest = get("listChangelog", { limit: "1" });
            return page(
                200,
                pages.homePage(
                    c,
                    (boards.data as { boards: pages.BoardJson[] }).boards,
                    (trending.data as { posts: PostJson[] }).posts,
                    (latest.data as { entries: pages.EntryJson[] }).entries[0] ?? null,
                ),
            );
        }
        if (first === "me" && rest.length === 1) {
            if (!viewer) return redirect(`/${ws.slug}/login?next=/${ws.slug}/me`);
            return page(200, pages.profilePage(c));
        }
        if (first === "login" && rest.length === 1) {
            const next = nextPage(v.url.searchParams.get("next"), ws.slug);
            return page(200, pages.loginPage(c, next, v.url.searchParams.get("sent") === "1"));
        }
        if (first === "b" && second !== undefined && more.length === 0) {
            const q = v.url.searchParams;
            const sort = ["top", "new", "trending"].includes(q.get("sort") ?? "")
                ? (q.get("sort") as string)
                : "top";
            const status = q.get("status") ?? "active";
            const tag = q.get("tag");
            const offset = Math.max(0, Number(q.get("offset")) || 0);
            const boards = get("listBoards");
            const board = (boards.data as { boards: pages.BoardJson[] }).boards.find(
                (b) => b.slug === second,
            );
            if (!board)
                return page(
                    404,
                    pages.messagePage(c, "Not found", "There is no such board.", `/${ws.slug}`),
                );
            const list = get("listPosts", {
                board: second,
                sort,
                status,
                ...(tag ? { tag } : {}),
                offset: String(offset),
            });
            if (list.status !== 200) return fail(list);
            const { posts, hasMore } = list.data as { posts: PostJson[]; hasMore: boolean };
            const tags = (get("listTags").data as { tags: { name: string; posts: number }[] }).tags;
            return page(
                200,
                pages.boardPage(c, board, posts, hasMore, { sort, status, tag }, tags, offset),
            );
        }
        if (first === "p" && second !== undefined && more.length === 0) {
            if (!/^\d{1,15}$/.test(second))
                return page(
                    404,
                    pages.messagePage(c, "Not found", "There is no such post.", `/${ws.slug}`),
                );
            const r = get("getPost", { post: second });
            if (r.status !== 200) return fail(r);
            const d = r.data as { post: PostJson; comments: pages.CommentJson[] };
            if (d.post.mergedInto !== null) return redirect(`/${ws.slug}/p/${d.post.mergedInto}`);
            const admin = viewer?.role === "admin";
            const voters = admin
                ? (
                      get("listVoters", { post: second }).data as {
                          voters: NonNullable<pages.PostPageData["voters"]>;
                      }
                  ).voters
                : null;
            const boards = admin
                ? (get("listBoards").data as { boards: pages.BoardJson[] }).boards
                : [];
            return page(
                200,
                pages.postPage(c, { post: d.post, comments: d.comments, voters, boards }),
            );
        }
        if (first === "roadmap" && rest.length === 1) {
            const board = v.url.searchParams.get("board");
            const r = get("getRoadmap", board ? { board } : {});
            if (r.status !== 200) return fail(r);
            return page(
                200,
                pages.roadmapPage(
                    c,
                    r.data as Parameters<typeof pages.roadmapPage>[1],
                    (get("listBoards").data as { boards: pages.BoardJson[] }).boards,
                    board,
                ),
            );
        }
        if (first === "changelog.rss" && rest.length === 1) {
            const entries = (
                get("listChangelog", { limit: "30" }).data as { entries: pages.EntryJson[] }
            ).entries;
            return new Response(
                renderRss({ name: ws.name, url: `${this.baseUrl}/${ws.slug}` }, entries),
                {
                    headers: {
                        "content-type": "application/rss+xml; charset=utf-8",
                        "cache-control": "public, max-age=300",
                    },
                },
            );
        }
        if (first === "changelog" && rest.length === 1) {
            const offset = Math.max(0, Number(v.url.searchParams.get("offset")) || 0);
            const r = get("listChangelog", { offset: String(offset) });
            const d = r.data as { entries: pages.EntryJson[]; hasMore: boolean };
            return page(200, pages.changelogPage(c, d.entries, d.hasMore, offset));
        }
        if (first === "changelog" && second !== undefined && more.length === 0) {
            if (!/^\d{1,15}$/.test(second))
                return page(
                    404,
                    pages.messagePage(c, "Not found", "There is no such entry.", `/${ws.slug}`),
                );
            const r = get("getChangelogEntry", { entry: second });
            if (r.status !== 200) return fail(r);
            return page(200, pages.entryPage(c, (r.data as { entry: pages.EntryJson }).entry));
        }
        if (first === "search" && rest.length === 1) {
            const q = (v.url.searchParams.get("q") ?? "").slice(0, 200);
            const r = q ? get("listPosts", { q, status: "all" }) : null;
            return page(
                200,
                pages.searchPage(
                    c,
                    q,
                    r && r.status === 200 ? (r.data as { posts: PostJson[] }).posts : [],
                ),
            );
        }
        if (first === "admin" && rest.length === 1) {
            if (viewer?.role !== "admin") {
                return page(
                    viewer ? 403 : 401,
                    pages.messagePage(
                        c,
                        "Admins only",
                        viewer ? "Only admins can open this page." : "Sign in as an admin first.",
                        `/${ws.slug}/login?next=/${ws.slug}/admin`,
                    ),
                );
            }
            return page(
                200,
                pages.adminPage(c, {
                    boards: (get("listBoards").data as { boards: pages.BoardJson[] }).boards,
                    tags: (get("listTags").data as pages.AdminData).tags,
                    members: (get("listMembers").data as pages.AdminData).members,
                    drafts: (
                        get("listChangelog", { drafts: "true", limit: "100" }).data as {
                            entries: pages.EntryJson[];
                        }
                    ).entries.filter((e) => !e.published),
                    secret: (get("getIdentifySecret").data as { secret: string }).secret,
                    tokens: (get("listApiTokens").data as pages.AdminData).tokens,
                    baseUrl: this.baseUrl,
                }),
            );
        }
        return page(
            404,
            pages.messagePage(c, "Not found", "There is no such page.", `/${ws.slug}`),
        );
    }

    private async form(v: Visit): Promise<URLSearchParams | null> {
        if (
            !(v.req.headers.get("content-type") ?? "").startsWith(
                "application/x-www-form-urlencoded",
            )
        )
            return null;
        return new URLSearchParams(await v.req.text());
    }

    /** A form post from a page: one API operation, with the browser's session and CSRF token. */
    private async formPost(
        v: Visit,
        ws: WorkspaceRow,
        principal: Principal,
        c: pages.Chrome,
    ): Promise<Response> {
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, ws, form.get("_csrf"))) {
            return page(
                403,
                pages.messagePage(
                    c,
                    "Form expired",
                    "Reload the page and try again.",
                    `/${ws.slug}`,
                ),
            );
        }
        const back = localPath(form.get("_back"), `/${ws.slug}`);
        // Bots fill in every field, including the one people never see.
        if ((form.get("website") ?? "") !== "") return redirect(back);
        const name = form.get("_op") ?? "";
        const op = BY_NAME.get(name);
        if (op === undefined || !isChange(op) || op.access === "operator") {
            return page(400, pages.messagePage(c, "That didn't work", "Unknown action.", back));
        }
        const raw: Record<string, unknown> = { workspace: ws.slug };
        for (const param of op.params) {
            const values = form.getAll(param.name);
            if (param.name !== "workspace" && values.length > 0)
                raw[param.name] = values[values.length - 1];
        }
        const r = this.call(v, principal, name, raw, true);
        if (r.status >= 400) {
            const error = (r.data as { error: string }).error;
            return page(
                r.status,
                pages.messagePage(
                    c,
                    r.status === 429 ? "Slow down" : "That didn't work",
                    error,
                    back,
                ),
            );
        }
        if (name === "createApiToken")
            return page(200, pages.tokenPage(c, (r.data as { token: string }).token));
        if (name === "mergePost") return redirect(`/${ws.slug}/p/${raw.into}`);
        if (name === "createPost")
            return redirect(`/${ws.slug}/p/${(r.data as { post: { id: number } }).post.id}`);
        return redirect(back);
    }

    private startSession(v: Visit, ws: WorkspaceRow, userId: number): void {
        this.ctx.auth.endSession(this.sessionToken(v, ws));
        const token = this.ctx.auth.createSession(userId);
        v.setCookies.push(this.cookie(`rn_${ws.slug}`, token, 30 * 86_400));
    }

    private async logout(v: Visit, ws: WorkspaceRow): Promise<Response> {
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, ws, form.get("_csrf")))
            return redirect(`/${ws.slug}`);
        this.ctx.auth.endSession(this.sessionToken(v, ws));
        v.setCookies.push(this.cookie(`rn_${ws.slug}`, "", 0));
        return redirect(`/${ws.slug}`);
    }

    /**
     * Magic links: opening the link only shows a button, so mail scanners that fetch links
     * can't use them up; pressing it (a POST with this browser's CSRF token) signs in.
     */
    private async verify(
        v: Visit,
        ws: WorkspaceRow,
        method: string,
        c: pages.Chrome,
    ): Promise<Response> {
        if (method === "GET") {
            const token = v.url.searchParams.get("token") ?? "";
            const valid =
                token.length > 0 && token.length < 200 && this.ctx.auth.peekMagicLink(ws.id, token);
            return page(valid ? 200 : 400, pages.verifyPage(c, token, valid));
        }
        if (method !== "POST") return new Response("Method not allowed", { status: 405 });
        const form = await this.form(v);
        if (form === null || !this.sameOrigin(v) || !this.csrfValid(v, ws, form.get("_csrf"))) {
            return page(
                403,
                pages.messagePage(
                    c,
                    "Form expired",
                    "Open the link from your email again.",
                    `/${ws.slug}/login`,
                ),
            );
        }
        const token = form.get("token") ?? "";
        const signed =
            token.length > 0 && token.length < 200 ? signInWithEmail(this.ctx, ws, token) : null;
        if (signed === null) return page(400, pages.verifyPage(c, "", false));
        this.startSession(v, ws, signed.userId);
        return redirect(nextPage(signed.next, ws.slug));
    }

    /** Sign-in from the workspace's own app with a signed token (see the README). */
    private async identify(
        v: Visit,
        ws: WorkspaceRow,
        method: string,
        c: pages.Chrome,
    ): Promise<Response> {
        let token = v.url.searchParams.get("token");
        let next = v.url.searchParams.get("next");
        if (method === "POST") {
            const form = await this.form(v);
            token = form?.get("token") ?? token;
            next = form?.get("next") ?? next;
        } else if (method !== "GET") {
            return new Response("Method not allowed", { status: 405 });
        }
        if (!token)
            return page(400, pages.messagePage(c, "Sign-in failed", "The link has no token."));
        try {
            const userId = identify(this.ctx, ws, token, v.ip);
            this.startSession(v, ws, userId);
        } catch (err) {
            const status = (err as { status?: number }).status ?? 500;
            if (status === 500) throw err;
            return page(status, pages.messagePage(c, "Sign-in failed", (err as Error).message));
        }
        return redirect(nextPage(next, ws.slug));
    }

    /** One-click unsubscribe: the signed link itself is the permission, so it works from mail apps. */
    private unsubscribe(v: Visit, ws: WorkspaceRow, method: string, c: pages.Chrome): Response {
        const id = Number(v.url.searchParams.get("u"));
        const valid =
            Number.isSafeInteger(id) &&
            this.ctx.auth.checkSigned("unsubscribe", String(id), v.url.searchParams.get("t"));
        const user = valid ? userById(this.ctx, id) : null;
        if (user === null || user.workspace_id !== ws.id)
            return page(400, pages.unsubscribePage(c, null, false));
        if (method === "GET")
            return page(200, pages.unsubscribePage(c, v.url.pathname + v.url.search, false));
        if (method !== "POST") return new Response("Method not allowed", { status: 405 });
        this.ctx.db.run("UPDATE users SET email_opt_out = 1 WHERE id = $id", { id: user.id });
        return page(200, pages.unsubscribePage(c, null, true));
    }
}
