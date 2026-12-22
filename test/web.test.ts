import { describe, expect, it } from "vitest";
import { buildOpenApi } from "../src/openapi.ts";
import { ANON, BASE, Browser, OPERATOR, post, signIn, world } from "./helpers.ts";

const XSS = '<script>alert("x")</script><img src=x onerror=alert(1)>';

describe("pages", () => {
    it("render every public page through the API, with safe headers", async () => {
        const w = world();
        const id = post(w, w.person("ana@example.org"), "Dark mode");
        w.call(w.admin, "updatePost", {
            workspace: "acme",
            post: id,
            status: "planned",
            tags: ["ux"],
        });
        w.call(w.admin, "createChangelogEntry", {
            workspace: "acme",
            title: "Shipped dark mode",
            body: "**Finally**",
            posts: [id],
            publish: true,
        });
        const b = new Browser(w.app);
        for (const [path, text] of [
            ["/acme", "Feature"],
            ["/acme/b/features", "Dark mode"],
            ["/acme/b/features?sort=new&status=all", "Dark mode"],
            ["/acme/b/features?tag=ux", "Dark mode"],
            [`/acme/p/${id}`, "Planned"],
            ["/acme/roadmap", "Dark mode"],
            ["/acme/changelog", "<strong>Finally</strong>"],
            ["/acme/changelog/1", "Shipped dark mode"],
            ["/acme/search?q=dark", "Dark mode"],
            ["/acme/login", "Email me a link"],
        ] as const) {
            const res = await b.get(path);
            expect(res.status, path).toBe(200);
            expect(b.lastHtml, path).toContain(text);
            expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
            expect(res.headers.get("x-frame-options")).toBe("DENY");
            expect(res.headers.get("strict-transport-security")).toContain("max-age");
            expect(res.headers.get("cache-control")).toBe("no-store");
        }
        const rss = await b.get("/acme/changelog.rss");
        expect(rss.headers.get("content-type")).toContain("application/rss+xml");
        const xml = await rss.text();
        expect(xml).toContain("<title>Shipped dark mode</title>");
        expect(xml).toContain(`<link>${BASE}/acme/changelog/1</link>`);
        expect(xml).toContain("&lt;strong&gt;Finally&lt;/strong&gt;");
        expect((await b.get("/healthz")).status).toBe(200);
        expect((await b.get("/static/style.css")).headers.get("content-type")).toContain(
            "text/css",
        );
        expect(await (await b.get("/openapi.json")).json()).toEqual(buildOpenApi(BASE));
        expect((await b.get("/")).headers.get("location")).toBe("/acme");
        // A server hosting several workspaces never lists them to visitors.
        w.call(OPERATOR, "createWorkspace", { slug: "client-two", name: "Client Two" });
        const root = await b.get("/");
        expect(root.status).toBe(200);
        expect(b.lastHtml).not.toContain("client-two");
        expect((await b.request("/api/workspaces")).status).toBe(403);
        expect((await b.get("/nope")).status).toBe(404);
        expect((await b.get("/acme/p/999")).status).toBe(404);
        expect((await b.get("/acme/admin")).status).toBe(401);
    });

    it("let a person sign in, post, vote and comment with forms alone", async () => {
        const w = world();
        const b = new Browser(w.app);
        await signIn(b, w, "ana@example.org");
        await b.act("acme", "updateProfile", { name: "Ana", emailUpdates: "true" }, "/acme/me");
        const created = await b.act(
            "acme",
            "createPost",
            { board: "features", title: "Calendar sync", body: "Please" },
            "/acme/b/features",
        );
        expect(created.status).toBe(303);
        const path = created.headers.get("location") as string;
        await b.get(path);
        expect(b.lastHtml).toContain("by Ana");
        expect(b.lastHtml).toContain('class="on"'); // the author's own vote
        const id = path.split("/").pop() as string;
        expect((await b.act("acme", "unvote", { post: id }, path)).status).toBe(303);
        expect(
            (await b.act("acme", "addComment", { post: id, body: "More detail" }, path)).status,
        ).toBe(303);
        await b.get(path);
        expect(b.lastHtml).toContain("More detail");
        expect(b.lastHtml).toContain('0</span><span class="label">votes');
        expect(b.lastHtml).not.toContain('name="emailVoters"');
        await b.get("/acme/b/features");
        expect(b.lastHtml).not.toContain("Export these posts");
        expect((await b.request("/api/workspaces/acme/posts/export")).status).toBe(403);
        const r = await b.act("acme", "updatePost", { post: id, status: "done" }, path);
        expect(r.status).toBe(403);
    });

    it("show the roadmap of one board, with a link to each board", async () => {
        const w = world();
        w.call(OPERATOR, "createBoard", { workspace: "acme", slug: "bugs", name: "Bugs" });
        const ana = w.person("ana@example.org");
        for (const id of [post(w, ana, "Dark mode"), post(w, ana, "Crash on login", "bugs")])
            w.call(w.admin, "updatePost", { workspace: "acme", post: id, status: "planned" });
        const b = new Browser(w.app);
        expect((await b.get("/acme/roadmap?board=bugs")).status).toBe(200);
        expect(b.lastHtml).toContain("Crash on login");
        expect(b.lastHtml).not.toContain("Dark mode");
        expect(b.lastHtml).toContain('href="/acme/roadmap?board=bugs" aria-current="page">Bugs');
        expect(b.lastHtml).toMatch(/<a href="\/acme\/roadmap"\s*>All boards/);
        expect(b.lastHtml).not.toContain("Internal");
        expect((await b.get("/acme/roadmap?board=internal")).status).toBe(404);
        await b.get("/acme/roadmap");
        expect(b.lastHtml).toContain("Dark mode");
        expect(b.lastHtml).toContain("Crash on login");
    });

    it("drop posts from bots that fill in the hidden field", async () => {
        const w = world();
        const b = new Browser(w.app);
        await signIn(b, w, "bot@example.org");
        const r = await b.act(
            "acme",
            "createPost",
            { board: "features", title: "Cheap pills", website: "https://spam.example" },
            "/acme/b/features",
        );
        expect(r.status).toBe(303);
        expect(w.call(ANON, "listPosts", { workspace: "acme" }).data.posts).toEqual([]);
    });

    it("let admins manage a post from its page", async () => {
        const w = world();
        const id = post(w, w.person("ana@example.org"), "Dark mode");
        const dupe = post(w, w.person("ben@example.org"), "Night theme");
        const b = new Browser(w.app);
        await signIn(b, w, "admin@example.com");
        const path = `/acme/p/${dupe}`;
        await b.get(path);
        expect(b.lastHtml).toContain("Log a vote for a customer");
        expect(
            (
                await b.act(
                    "acme",
                    "addComment",
                    { post: String(dupe), body: "Same as dark mode?", emailVoters: "true" },
                    path,
                )
            ).status,
        ).toBe(303);
        expect(w.outbox().map((m) => m.to_addr)).toEqual(["ben@example.org"]);
        expect(
            (
                await b.act(
                    "acme",
                    "voteFor",
                    { post: String(dupe), email: "buyer@customer.example" },
                    path,
                )
            ).status,
        ).toBe(303);
        const merged = await b.act(
            "acme",
            "mergePost",
            { post: String(dupe), into: String(id) },
            path,
        );
        expect(merged.headers.get("location")).toBe(`/acme/p/${id}`);
        expect((await b.get(path)).headers.get("location")).toBe(`/acme/p/${id}`);
        await b.get(`/acme/p/${id}`);
        expect(b.lastHtml).toContain("buyer@customer.example");
        await b.get("/acme/b/features?status=all");
        const link = "/api/workspaces/acme/posts/export?board=features&amp;status=all";
        expect(b.lastHtml).toContain(`href="${link}"`);
        const file = await b.request(link.replace("&amp;", "&"));
        expect(file.headers.get("content-type")).toBe("text/csv; charset=utf-8");
        expect(file.headers.get("content-disposition")).toBe('attachment; filename="posts.csv"');
        expect(await file.text()).toContain("Dark mode");
        const visitor = new Browser(w.app);
        await visitor.get("/acme/b/features");
        expect(visitor.lastHtml).not.toContain("Export these posts");
        expect((await visitor.request(link.replace("&amp;", "&"))).status).toBe(401);
        expect((await b.get("/acme/admin")).status).toBe(200);
        expect(b.lastHtml).toContain(w.ws.identify_secret);
        const token = await b.act("acme", "createApiToken", { label: "laptop" }, "/acme/admin");
        expect(await token.text()).toMatch(/rn_[\w-]{40,}/);
    });
});

describe("escaping", () => {
    it("keeps user content from becoming markup on every page and in the feed", async () => {
        const w = world();
        const ana = w.person("ana@example.org");
        w.app.db.run("UPDATE users SET name = $n WHERE email = 'ana@example.org'", { n: XSS });
        const created = w.call(ana, "createPost", {
            workspace: "acme",
            board: "features",
            title: `Title ${XSS}`,
            body: `Body ${XSS} [x](javascript:alert(1))`,
        });
        const id = created.data.post.id;
        w.call(ana, "addComment", { workspace: "acme", post: id, body: `Comment ${XSS}` });
        w.call(w.admin, "updatePost", {
            workspace: "acme",
            post: id,
            tags: [XSS],
            status: "planned",
        });
        w.call(w.admin, "createChangelogEntry", {
            workspace: "acme",
            title: `Entry ${XSS}`,
            body: `Text ${XSS}`,
            posts: [id],
            publish: true,
        });
        w.call(w.admin, "updateBoard", {
            workspace: "acme",
            board: "features",
            name: `Board ${XSS}`,
            description: XSS,
        });
        const b = new Browser(w.app);
        await signIn(b, w, "admin@example.com");
        for (const path of [
            "/acme",
            "/acme/b/features",
            `/acme/p/${id}`,
            "/acme/roadmap",
            "/acme/changelog",
            "/acme/changelog/1",
            "/acme/search?q=title",
            "/acme/admin",
            `/acme/b/features?tag=${encodeURIComponent(XSS)}`,
        ]) {
            await b.get(path);
            expect(b.lastHtml, path).not.toContain("<script>alert");
            expect(b.lastHtml, path).not.toMatch(/<img[^>]*onerror/);
            expect(b.lastHtml, path).not.toContain('href="javascript:');
        }
        await b.get(`/acme/p/${id}`);
        expect(b.lastHtml).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
        const xml = await (await b.get("/acme/changelog.rss")).text();
        expect(xml).not.toContain("<script>");
        expect(xml).toContain("Entry &lt;script&gt;");
    });
});

describe("boundaries", () => {
    it("never show private boards, other workspaces or drafts to the wrong people", async () => {
        const w = world();
        const secret = post(w, w.admin, "Secret plan", "internal");
        w.call(w.admin, "createChangelogEntry", { workspace: "acme", title: "Draft entry" });
        w.call(OPERATOR, "createWorkspace", {
            slug: "other",
            name: "Other",
            admin: "boss@other.example",
        });
        const b = new Browser(w.app);
        await signIn(b, w, "ana@example.org");
        expect((await b.get(`/acme/p/${secret}`)).status).toBe(404);
        expect((await b.get("/acme/b/internal")).status).toBe(404);
        expect((await b.get(`/other/p/${secret}`)).status).toBe(404);
        expect((await b.get("/acme/changelog/1")).status).toBe(404);
        await b.get("/acme/search?q=secret");
        expect(b.lastHtml).not.toContain("Secret plan");
        const api = await b.request(`/api/workspaces/acme/posts/${secret}`);
        expect(api.status).toBe(404);
        expect(await (await b.request("/api/workspaces/acme/posts?board=internal")).json()).toEqual(
            { error: "no such board" },
        );
        // A session for one workspace means nothing in another.
        await b.get("/other");
        expect(b.lastHtml).toContain("Sign in");
        // An API token for one workspace can't be used on another.
        const token = w.call(OPERATOR, "createApiToken", {
            workspace: "other",
            label: "x",
            email: "boss@other.example",
        }).data.token;
        const cross = await b.request("/api/workspaces/acme/members", {
            headers: { authorization: `Bearer ${token}` },
        });
        expect(cross.status).toBe(403);
    });

    it("refuse cross-site and non-JSON API changes", async () => {
        const w = world();
        const id = post(w, w.person("ana@example.org"), "Dark mode");
        const token = w.call(OPERATOR, "createApiToken", {
            workspace: "acme",
            label: "x",
            email: "admin@example.com",
        }).data.token;
        const b = new Browser(w.app);
        const send = (headers: Record<string, string>, body: string) =>
            b.request(`/api/workspaces/acme/posts/${id}`, {
                method: "PATCH",
                headers: { authorization: `Bearer ${token}`, ...headers },
                body,
            });
        expect((await send({ "content-type": "text/plain" }, '{"status":"done"}')).status).toBe(
            415,
        );
        expect(
            (
                await send(
                    { "content-type": "application/json", origin: "https://evil.example" },
                    '{"status":"done"}',
                )
            ).status,
        ).toBe(403);
        expect((await send({ "content-type": "application/json" }, "[1]")).status).toBe(400);
        const sneaky = await send(
            { "content-type": "application/json" },
            '{"__proto__":{"status":"closed"}}',
        );
        expect(sneaky.status).toBe(400);
        expect(
            (await send({ "content-type": "application/json" }, '{"status":"done","post":999}'))
                .status,
        ).toBe(200);
        expect(w.call(ANON, "getPost", { workspace: "acme", post: id }).data.post.status).toBe(
            "done",
        );
        const dry = await b.request(`/api/workspaces/acme/posts/${id}?dryRun=true`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${token}` },
        });
        expect(await dry.json()).toEqual({ dryRun: true, result: { deleted: id } });
        expect(w.call(ANON, "getPost", { workspace: "acme", post: id }).status).toBe(200);
    });

    it("builds every URL from the configured origin, not the Host header", async () => {
        const w = world();
        const res = await w.app.web.handle(
            new Request("https://evil.example/acme/login"),
            "198.51.100.1",
        );
        expect(await res.text()).not.toContain("evil.example");
        w.call({ kind: "anonymous" }, "requestMagicLink", {
            workspace: "acme",
            email: "ana@example.org",
        });
        expect(w.outbox()[0]?.body).toContain(`${BASE}/acme/auth/verify?token=`);
    });
});
