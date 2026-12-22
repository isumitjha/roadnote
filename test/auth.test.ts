import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MAGIC_LINK_MS, signIdentifyToken } from "../src/auth.ts";
import { ipKey, LIMITS } from "../src/limits.ts";
import { BASE, Browser, OPERATOR, post, signIn, world } from "./helpers.ts";

const secretOf = (w: ReturnType<typeof world>) => w.ws.identify_secret;
const claims = (w: ReturnType<typeof world>, extra: Record<string, unknown> = {}) => ({
    sub: "user-42",
    email: "pat@customer.example",
    name: "Pat",
    exp: Math.floor(w.now.ms / 1000) + 300,
    jti: `jti-${Math.random().toString(36).slice(2)}`,
    ...extra,
});

async function identify(b: Browser, token: string) {
    return b.get(`/acme/identify?token=${encodeURIComponent(token)}&next=/acme/b/features`);
}

describe("identify tokens", () => {
    it("sign people in from your app, matched by sub", async () => {
        const w = world();
        const b = new Browser(w.app);
        const res = await identify(b, signIdentifyToken(claims(w), secretOf(w)));
        expect(res.status).toBe(303);
        expect(res.headers.get("location")).toBe("/acme/b/features");
        await b.get("/acme");
        expect(b.lastHtml).toContain("Pat");
        // The same person again (a new token) is the same account, with the newer name.
        const again = new Browser(w.app);
        await identify(again, signIdentifyToken(claims(w, { name: "Pat Lee" }), secretOf(w)));
        const users = w.app.db.all("SELECT name FROM users WHERE kind = 'identified'");
        expect(users).toEqual([{ name: "Pat Lee" }]);
    });

    it.each([
        [
            "a bad signature",
            (w: ReturnType<typeof world>) => signIdentifyToken(claims(w), "wrong-secret"),
            "signature",
        ],
        [
            "an expired token",
            (w: ReturnType<typeof world>) =>
                signIdentifyToken(claims(w, { exp: Math.floor(w.now.ms / 1000) - 1 }), secretOf(w)),
            "expired",
        ],
        [
            "a token valid for too long",
            (w: ReturnType<typeof world>) =>
                signIdentifyToken(
                    claims(w, { exp: Math.floor(w.now.ms / 1000) + 86_400 }),
                    secretOf(w),
                ),
            "at most",
        ],
        [
            "no jti",
            (w: ReturnType<typeof world>) =>
                signIdentifyToken(claims(w, { jti: undefined }), secretOf(w)),
            "jti",
        ],
        [
            "no sub",
            (w: ReturnType<typeof world>) => signIdentifyToken(claims(w, { sub: 42 }), secretOf(w)),
            "sub",
        ],
        [
            'alg "none"',
            (w: ReturnType<typeof world>) => {
                const head = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
                const body = Buffer.from(JSON.stringify(claims(w))).toString("base64url");
                return `${head}.${body}.`;
            },
            "HS256",
        ],
        [
            "another algorithm signed with the secret",
            (w: ReturnType<typeof world>) => {
                const head = Buffer.from(JSON.stringify({ alg: "HS512" })).toString("base64url");
                const body = Buffer.from(JSON.stringify(claims(w))).toString("base64url");
                const sig = createHmac("sha512", secretOf(w))
                    .update(`${head}.${body}`)
                    .digest("base64url");
                return `${head}.${body}.${sig}`;
            },
            "HS256",
        ],
        ["garbage", () => "garbage-token", "malformed"],
        ["a token with a broken header", () => "not.a.jwt", "HS256"],
    ])("reject %s", async (_name, make, reason) => {
        const w = world();
        const b = new Browser(w.app);
        const res = await identify(b, make(w));
        expect(res.status).toBe(401);
        expect(await res.text()).toContain(reason);
        expect([...b.cookies.keys()].some((k) => k.includes("rn_acme"))).toBe(false);
    });

    it("reject a replayed token", async () => {
        const w = world();
        const token = signIdentifyToken(claims(w), secretOf(w));
        expect((await identify(new Browser(w.app), token)).status).toBe(303);
        const replay = await identify(new Browser(w.app), token);
        expect(replay.status).toBe(401);
        expect(await replay.text()).toContain("already used");
    });

    it("never reach an account by email, so a token can't take over an admin", async () => {
        const w = world();
        const b = new Browser(w.app);
        await identify(
            b,
            signIdentifyToken(claims(w, { email: "admin@example.com" }), secretOf(w)),
        );
        const r = await b.get("/acme/admin");
        expect(r.status).toBe(403);
        const admin = w.app.db.get<{ role: string }>(
            "SELECT role FROM users WHERE kind = 'email' AND email = 'admin@example.com'",
        );
        expect(admin?.role).toBe("admin");
        expect(w.app.db.get("SELECT role FROM users WHERE kind = 'identified'")).toEqual({
            role: null,
        });
    });

    it("only work in their own workspace, and stop when the secret is replaced", async () => {
        const w = world();
        w.call(OPERATOR, "createWorkspace", { slug: "other", name: "Other" });
        const token = signIdentifyToken(claims(w), secretOf(w));
        expect((await new Browser(w.app).get(`/other/identify?token=${token}`)).status).toBe(401);
        w.call(w.admin, "rotateIdentifySecret", { workspace: "acme" });
        const fresh = signIdentifyToken(claims(w), secretOf(w));
        expect((await identify(new Browser(w.app), fresh)).status).toBe(401);
    });

    it("send people only to paths on this server", async () => {
        const w = world();
        const token = signIdentifyToken(claims(w), secretOf(w));
        const res = await new Browser(w.app).get(
            `/acme/identify?token=${token}&next=//evil.example/x`,
        );
        expect(res.headers.get("location")).toBe("/acme");
    });
});

describe("magic links", () => {
    it("sign in once, and only within 15 minutes", async () => {
        const w = world();
        const b = new Browser(w.app);
        await signIn(b, w, "ana@example.org");
        await b.get("/acme");
        expect(b.lastHtml).toContain("Sign out");

        const link = () => {
            const r = w.call({ kind: "anonymous" }, "requestMagicLink", {
                workspace: "acme",
                email: "ben@example.org",
            });
            expect(r.status).toBe(200);
            const body = w.outbox().pop()?.body ?? "";
            w.app.db.run("DELETE FROM outbox");
            return /token=([\w-]+)/.exec(body)?.[1] as string;
        };
        const verify = async (browser: Browser, token: string) => {
            const opened = await browser.get(`/acme/auth/verify?token=${token}`);
            // A used or expired link shows no form; post with a token from another page.
            if (opened.status !== 200) await browser.get("/acme/login");
            return browser.post("/acme/auth/verify", { _csrf: browser.csrf(), token });
        };

        // Opening the link (a mail scanner, say) does not use it up.
        const once = link();
        const c = new Browser(w.app);
        await c.get(`/acme/auth/verify?token=${once}`);
        await c.get(`/acme/auth/verify?token=${once}`);
        expect((await verify(c, once)).status).toBe(303);
        expect((await verify(new Browser(w.app), once)).status).toBe(400);

        const late = link();
        w.now.ms += MAGIC_LINK_MS + 1;
        expect((await new Browser(w.app).get(`/acme/auth/verify?token=${late}`)).status).toBe(400);
        expect((await verify(new Browser(w.app), late)).status).toBe(400);
    });

    it("work only in the workspace that sent them, and using one cancels the others", async () => {
        const w = world();
        w.call(OPERATOR, "createWorkspace", { slug: "other", name: "Other" });
        const anon = { kind: "anonymous" } as const;
        w.call(anon, "requestMagicLink", { workspace: "acme", email: "ana@example.org" });
        w.now.ms += 60_000; // the second request comes a little later
        w.call(anon, "requestMagicLink", { workspace: "acme", email: "ana@example.org" });
        const [first, second] = w.outbox().map((m) => /token=([\w-]+)/.exec(m.body)?.[1] as string);
        const b = new Browser(w.app);
        expect((await b.get(`/other/auth/verify?token=${first}`)).status).toBe(400);
        await b.get("/other/login");
        expect(
            (await b.post("/other/auth/verify", { _csrf: b.csrf(), token: first as string }))
                .status,
        ).toBe(400);
        await b.get(`/acme/auth/verify?token=${second}`);
        expect(
            (await b.post("/acme/auth/verify", { _csrf: b.csrf(), token: second as string }))
                .status,
        ).toBe(303);
        const c = new Browser(w.app);
        await c.get("/acme/login");
        expect(
            (await c.post("/acme/auth/verify", { _csrf: c.csrf(), token: first as string })).status,
        ).toBe(400);
    });

    it("are rate limited per address and per IP, with the same answer for everyone", () => {
        const w = world();
        const anon = { kind: "anonymous" } as const;
        const [perEmail] = LIMITS.magicEmail;
        for (let i = 0; i < perEmail; i++) {
            expect(
                w.call(anon, "requestMagicLink", { workspace: "acme", email: "ana@example.org" })
                    .status,
            ).toBe(200);
        }
        const blocked = w.call(anon, "requestMagicLink", {
            workspace: "acme",
            email: "ana@example.org",
        });
        expect(blocked.status).toBe(429);
        expect(blocked.retryAfter).toBeGreaterThan(0);
        const [perIp] = LIMITS.magicIp;
        let status = 0;
        for (let i = 0; i <= perIp; i++) {
            status = w.call(
                anon,
                "requestMagicLink",
                { workspace: "acme", email: `p${i}@example.org` },
                "192.0.2.50",
            ).status;
        }
        expect(status).toBe(429);
        expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM magic_links")?.n).toBe(
            perEmail + perIp,
        );
    });

    it("send people only to pages of their workspace after signing in", () => {
        const w = world();
        const anon = { kind: "anonymous" } as const;
        const next = (value: string) => {
            w.app.db.run("DELETE FROM magic_links");
            w.call(
                anon,
                "requestMagicLink",
                { workspace: "acme", email: `n${Math.random()}@example.org`, next: value },
                `198.51.100.${Math.floor(Math.random() * 200)}`,
            );
            return w.app.db.get<{ next: string }>("SELECT next FROM magic_links")?.next;
        };
        expect(next("/acme/b/features?sort=new")).toBe("/acme/b/features?sort=new");
        // Chaining into another sign-in could swap the fresh session for an attacker's account.
        expect(next("/acme/identify?token=attacker")).toBe("/acme");
        expect(next("/acme/auth/verify?token=x")).toBe("/acme");
        expect(next("/other/b/x")).toBe("/acme");
        // The router drops empty segments, decodes %xx and applies URL rules; so does the check.
        expect(next("/acme//identify?token=attacker")).toBe("/acme");
        expect(next("/acme/%69dentify?token=attacker")).toBe("/acme");
        expect(next("/acme/b/../identify?token=attacker")).toBe("/acme");
        expect(next("/acme\\identify?token=attacker")).toBe("/acme");
        expect(next("/acme/%E0%A4%A")).toBe("/acme");
        expect(next("//evil.example")).toBe("/acme");
    });

    it("never chain a sign-in link into someone else's identify token", async () => {
        const w = world();
        const attacker = signIdentifyToken(claims(w, { sub: "attacker" }), secretOf(w));
        for (const next of [
            `/acme//identify?token=${attacker}`,
            `/acme/%69dentify?token=${attacker}`,
        ]) {
            w.app.db.run("DELETE FROM magic_links");
            w.app.db.run("DELETE FROM outbox");
            const b = new Browser(w.app, `198.51.100.${next.length % 200}`);
            await b.get("/acme/login");
            await b.post("/acme/do", {
                _op: "requestMagicLink",
                _csrf: b.csrf(),
                _back: "/acme/login?sent=1",
                email: "victim@example.org",
                next,
            });
            const token = /token=([\w-]+)/.exec(w.outbox()[0]?.body ?? "")?.[1] as string;
            await b.get(`/acme/auth/verify?token=${token}`);
            const done = await b.post("/acme/auth/verify", { _csrf: b.csrf(), token });
            expect(done.headers.get("location"), next).toBe("/acme");
        }
    });

    it("check addresses the same way every time", () => {
        const w = world();
        const anon = { kind: "anonymous" } as const;
        const ask = (email: string) =>
            w.call(anon, "requestMagicLink", { workspace: "acme", email }).status;
        expect(ask(`${"a".repeat(30)}\u0000@x.com`)).toBe(400);
        expect(ask("victim\u0001@example.com")).toBe(400);
        expect(ask("victim\u0001@example.com")).toBe(400);
        expect(ask("victim@example.com")).toBe(200);
    });

    it("replace the previous session when someone signs in again", async () => {
        const w = world();
        const b = new Browser(w.app);
        await signIn(b, w, "ana@example.org");
        const session = () => [...b.cookies].find(([k]) => k.includes("rn_acme"))?.[1] as string;
        const first = session();
        await signIn(b, w, "ana@example.org");
        expect(session()).not.toBe(first);
        expect(w.app.ctx.auth.sessionUser(first)).toBeNull();
        expect(w.app.ctx.auth.sessionUser(session())).not.toBeNull();
    });

    it("store only hashes of tokens", async () => {
        const w = world();
        const b = new Browser(w.app);
        await signIn(b, w, "ana@example.org");
        const session = [...b.cookies].find(([k]) => k.includes("rn_acme"))?.[1] as string;
        const dump = JSON.stringify([
            w.app.db.all("SELECT * FROM sessions"),
            w.app.db.all("SELECT * FROM magic_links"),
        ]);
        expect(session.length).toBeGreaterThan(20);
        expect(dump).not.toContain(session);
    });
});

describe("workspace boundaries", () => {
    function twoWorkspaces() {
        const w = world();
        w.call(OPERATOR, "createWorkspace", {
            slug: "other",
            name: "Other",
            admin: "boss@other.example",
        });
        const boss = w.app.db.get<{ id: number; workspace_id: number }>(
            "SELECT id, workspace_id FROM users WHERE email = 'boss@other.example'",
        ) as { id: number; workspace_id: number };
        return { w, boss };
    }

    it("the API refuses an account of another workspace, whatever the caller claims", () => {
        const { w, boss } = twoWorkspaces();
        const asSession = {
            kind: "user",
            userId: boss.id,
            workspaceId: w.ws.id,
            via: "session",
        } as const;
        const asToken = { ...asSession, via: "token" } as const;
        expect(w.call(asSession, "getIdentifySecret", { workspace: "acme" }).status).toBe(401);
        expect(w.call(asToken, "getIdentifySecret", { workspace: "acme" }).status).toBe(403);
        expect(w.call(asSession, "getWorkspace", { workspace: "acme" }).data.viewer).toBeNull();
    });

    it("pages treat another workspace's session cookie as no session", async () => {
        const { w, boss } = twoWorkspaces();
        const id = post(w, w.person("ana@example.org"), "Dark mode");
        const b = new Browser(w.app);
        b.cookies.set("__Host-rn_acme", w.app.ctx.auth.createSession(boss.id));
        await b.get("/acme");
        expect(b.lastHtml).toContain("Sign in");
        // As a session, this change would need a CSRF header (403); as nobody, it needs sign-in.
        const r = await b.request(`/api/workspaces/acme/posts/${id}/vote`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
        });
        expect(r.status).toBe(401);
    });
});

describe("cookies and CSRF", () => {
    it("use __Host- cookies that are Secure, HttpOnly and SameSite=Lax", async () => {
        const w = world();
        const res = await new Browser(w.app).get("/acme");
        const cookie = res.headers.getSetCookie()[0] as string;
        expect(cookie).toMatch(/^__Host-rn_csrf=/);
        expect(cookie).toContain("Secure");
        expect(cookie).toContain("HttpOnly");
        expect(cookie).toContain("SameSite=Lax");
        expect(cookie).toContain("Path=/");
    });

    it("refuse form posts without the token, with another browser's token, or from another site", async () => {
        const w = world();
        const id = post(w, w.person("ana@example.org"), "Dark mode");
        const b = new Browser(w.app);
        await signIn(b, w, "ben@example.org");
        const vote = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
            b.post(
                "/acme/do",
                { _op: "vote", post: String(id), _back: "/acme", ...fields },
                headers,
            );
        expect((await vote({})).status).toBe(403);
        const other = new Browser(w.app);
        await other.get("/acme/login");
        expect((await vote({ _csrf: other.csrf() })).status).toBe(403);
        await b.get("/acme");
        expect((await vote({ _csrf: b.csrf() }, { origin: "https://evil.example" })).status).toBe(
            403,
        );
        expect(w.call(w.admin, "getPost", { workspace: "acme", post: id }).data.post.votes).toBe(1);
        expect((await vote({ _csrf: b.csrf() }, { origin: BASE })).status).toBe(303);
        expect(w.call(w.admin, "getPost", { workspace: "acme", post: id }).data.post.votes).toBe(2);
    });

    it("require the CSRF header for API changes made with a browser session, not with a token", async () => {
        const w = world();
        const id = post(w, w.person("ana@example.org"), "Dark mode");
        const b = new Browser(w.app);
        await signIn(b, w, "ben@example.org");
        const api = (headers: Record<string, string>) =>
            b.request(`/api/workspaces/acme/posts/${id}/vote`, {
                method: "POST",
                headers: { "content-type": "application/json", ...headers },
                body: "{}",
            });
        expect((await api({})).status).toBe(403);
        await b.get("/acme");
        expect((await api({ "x-csrf-token": b.csrf() })).status).toBe(200);

        const token = w.call(OPERATOR, "createApiToken", {
            workspace: "acme",
            label: "ci",
            email: "admin@example.com",
        }).data.token as string;
        const bearer = new Browser(w.app);
        const r = await bearer.request(`/api/workspaces/acme/posts/${id}`, {
            method: "PATCH",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ status: "planned" }),
        });
        expect(r.status).toBe(200);
        const bad = await bearer.request("/api/workspaces/acme/members", {
            headers: { authorization: "Bearer rn_forged" },
        });
        expect(bad.status).toBe(401);
    });
});

describe("rate limits", () => {
    it("cap votes and posts per person, but not for admins", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const [posts] = LIMITS.postUser;
        let last = 0;
        for (let i = 0; i <= posts; i++) {
            last = w.call(ana, "createPost", {
                workspace: "acme",
                board: "features",
                title: `Idea ${i}`,
            }).status;
        }
        expect(last).toBe(429);
        for (let i = 0; i <= posts; i++) post(w, w.admin, `Admin idea ${i}`);
        const [votes] = LIMITS.voteUser;
        const ben = w.person("ben@example.org");
        const id = post(w, w.admin, "Something");
        const statuses = new Set<number>();
        for (let i = 0; i <= votes; i++) {
            statuses.add(
                w.call(ben, i % 2 ? "unvote" : "vote", { workspace: "acme", post: id }).status,
            );
        }
        expect(statuses.has(429)).toBe(true);
        w.now.ms += 3_600_000;
        expect(w.call(ben, "vote", { workspace: "acme", post: id }).status).toBe(200);
    });

    it("cap votes per IP across many accounts", () => {
        const w = world();
        const id = post(w, w.admin, "Stuff me");
        const [perIp] = LIMITS.voteIp;
        let status = 0;
        for (let i = 0; i <= perIp; i++) {
            status = w.call(
                w.person(`sock${i}@example.org`),
                "vote",
                { workspace: "acme", post: id },
                "192.0.2.77",
            ).status;
        }
        expect(status).toBe(429);
        expect(w.call(w.admin, "getPost", { workspace: "acme", post: id }).data.post.votes).toBe(
            perIp + 1,
        );
    });

    it("count a whole IPv6 /64 as one address", () => {
        const w = world();
        const id = post(w, w.admin, "Stuff me");
        const [perIp] = LIMITS.voteIp;
        let status = 0;
        for (let i = 0; i <= perIp; i++) {
            const ip = `2001:db8:5:7:${i.toString(16)}::1`;
            status = w.call(
                w.person(`v6-${i}@example.org`),
                "vote",
                { workspace: "acme", post: id },
                ip,
            ).status;
        }
        expect(status).toBe(429);
        expect(ipKey("::ffff:192.0.2.1")).toBe("192.0.2.1");
        expect(ipKey("2001:db8:5:7::1")).toBe(ipKey("2001:0db8:0005:0007:ffff::"));
        expect(ipKey("2001:db8:5:8::1")).not.toBe(ipKey("2001:db8:5:7::1"));
    });

    it("answer 429 with Retry-After over HTTP", async () => {
        const w = world();
        const b = new Browser(w.app, "192.0.2.99");
        let res: Response | null = null;
        for (let i = 0; i <= LIMITS.magicIp[0]; i++) {
            res = await b.request("/api/workspaces/acme/auth/magic-link", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ email: `x${i}@example.org` }),
            });
        }
        expect(res?.status).toBe(429);
        expect(Number(res?.headers.get("retry-after"))).toBeGreaterThan(0);
    });
});
