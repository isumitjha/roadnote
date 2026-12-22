import { describe, expect, it } from "vitest";
import type { Principal } from "../src/api.ts";
import { ANON, OPERATOR, post, world } from "./helpers.ts";

const W = { workspace: "acme" };

describe("votes", () => {
    it("counts one vote per person however often they vote", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const ben = w.person("ben@example.org");
        const id = post(w, ana, "Dark mode");
        expect(w.call(ana, "vote", { ...W, post: id }).data).toEqual({ voted: true, votes: 1 });
        expect(w.call(ana, "vote", { ...W, post: id }).data.votes).toBe(1);
        expect(w.call(ben, "vote", { ...W, post: id }).data.votes).toBe(2);
        expect(w.call(ben, "vote", { ...W, post: id }).data.votes).toBe(2);
        expect(w.call(ben, "unvote", { ...W, post: id }).data).toEqual({ voted: false, votes: 1 });
        const n = w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM votes")?.n;
        expect(n).toBe(1);
    });

    it("needs a signed-in person, and refuses posts that are done or closed", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const id = post(w, ana, "Dark mode");
        expect(w.call(ANON, "vote", { ...W, post: id }).status).toBe(401);
        w.call(w.admin, "updatePost", { ...W, post: id, status: "done" });
        expect(w.call(w.person("ben@example.org"), "vote", { ...W, post: id }).status).toBe(409);
        // Taking a vote back still works.
        expect(w.call(ana, "unvote", { ...W, post: id }).status).toBe(200);
    });

    it("lets admins log a vote for a customer, recording who logged it", () => {
        const w = world();
        const id = post(w, w.person("ana@example.org"), "SSO");
        const ana = w.person("ana@example.org");
        expect(
            w.call(ana, "voteFor", { ...W, post: id, email: "cto@customer.example" }).status,
        ).toBe(403);
        const r = w.call(w.admin, "voteFor", {
            ...W,
            post: id,
            email: "CTO@Customer.example",
            name: "Big customer",
        });
        expect(r.data).toEqual({ added: true, votes: 2 });
        expect(
            w.call(w.admin, "voteFor", { ...W, post: id, email: "cto@customer.example" }).data,
        ).toEqual({ added: false, votes: 2 });
        const voters = w.call(w.admin, "listVoters", { ...W, post: id }).data.voters;
        expect(voters[1]).toMatchObject({
            email: "cto@customer.example",
            name: "Big customer",
            loggedBy: "admin@example.com",
        });
        expect(voters[0].loggedBy).toBeNull();
        expect(w.call(ana, "listVoters", { ...W, post: id }).status).toBe(403);
    });
});

describe("merging duplicates", () => {
    it("moves votes (once per person), comments and tags, and leaves a pointer", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const ben = w.person("ben@example.org");
        const cy = w.person("cy@example.org");
        const keep = post(w, ana, "Dark theme");
        const dupe = post(w, ben, "Night mode please");
        w.call(cy, "vote", { ...W, post: dupe });
        w.call(ana, "vote", { ...W, post: dupe }); // ana voted on both
        w.call(cy, "addComment", { ...W, post: dupe, body: "Yes!" });
        w.call(w.admin, "updatePost", { ...W, post: dupe, tags: ["ux"] });
        const r = w.call(w.admin, "mergePost", { ...W, post: dupe, into: keep });
        expect(r.status).toBe(200);
        expect(r.data.post.votes).toBe(3); // ana, ben, cy
        expect(r.data.post.tags).toEqual(["ux"]);
        const target = w.call(ana, "getPost", { ...W, post: keep }).data;
        expect(target.comments.map((c: { body: string }) => c.body)).toEqual(["Yes!"]);
        const gone = w.call(ana, "getPost", { ...W, post: dupe }).data.post;
        expect(gone.mergedInto).toBe(keep);
        expect(gone.votes).toBe(0);
        expect(w.call(ana, "vote", { ...W, post: dupe }).status).toBe(409);
        const listed = w.call(ana, "listPosts", W).data.posts.map((p: { id: number }) => p.id);
        expect(listed).toEqual([keep]);
    });

    it("refuses posts of other workspaces, itself, and non-admins", () => {
        const w = world();
        w.call(OPERATOR, "createWorkspace", { slug: "other", name: "Other" });
        w.call(OPERATOR, "createBoard", { workspace: "other", slug: "b", name: "B" });
        const theirs = w.call(OPERATOR, "createPost", {
            workspace: "other",
            board: "b",
            title: "Theirs",
        });
        expect(theirs.status).toBe(401); // the operator has no person to post as
        const otherUser = w.person("x@example.org", {
            ...w.ws,
            id: w.app.db.get<{ id: number }>("SELECT id FROM workspaces WHERE slug = 'other'")
                ?.id as number,
        });
        const foreign = w.call(otherUser, "createPost", {
            workspace: "other",
            board: "b",
            title: "Theirs",
        }).data.post.id;
        const mine = post(w, w.person("ana@example.org"), "Mine");
        expect(w.call(w.admin, "mergePost", { ...W, post: mine, into: foreign }).status).toBe(404);
        expect(w.call(w.admin, "mergePost", { ...W, post: mine, into: mine }).status).toBe(400);
        const other = post(w, w.person("ana@example.org"), "Other");
        expect(
            w.call(w.person("ana@example.org"), "mergePost", { ...W, post: mine, into: other })
                .status,
        ).toBe(403);
    });

    it("says where a post went only to people who can see the target", () => {
        const w = world();
        const open = post(w, w.person("ana@example.org"), "Billing exports");
        const secret = post(w, w.admin, "Billing rewrite", "internal");
        w.call(w.admin, "mergePost", { ...W, post: open, into: secret });
        const ana = w.person("ana@example.org");
        expect(w.call(ANON, "getPost", { ...W, post: open }).data.post.mergedInto).toBeNull();
        expect(w.call(ana, "getPost", { ...W, post: open }).data.post.mergedInto).toBeNull();
        const vote = w.call(ana, "vote", { ...W, post: open });
        expect(vote.status).toBe(409);
        expect(JSON.stringify(vote.data)).not.toContain(String(secret));
        expect(w.call(w.admin, "getPost", { ...W, post: open }).data.post.mergedInto).toBe(secret);
    });

    it("keeps comments from a private board internal when they move to a public one", () => {
        const w = world();
        const secret = post(w, w.admin, "Billing rewrite", "internal");
        w.call(w.admin, "addComment", { ...W, post: secret, body: "Budget numbers" });
        const open = post(w, w.person("ana@example.org"), "Billing");
        w.call(w.admin, "mergePost", { ...W, post: secret, into: open });
        const seen = w.call(w.person("ana@example.org"), "getPost", { ...W, post: open }).data;
        expect(seen.comments).toEqual([]);
        expect(w.call(w.admin, "getPost", { ...W, post: open }).data.comments[0].internal).toBe(
            true,
        );
    });
});

describe("status changes", () => {
    it("email each voter once per status, never again for the same status", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const ben = w.person("ben@example.org");
        const id = post(w, ana, "Dark mode");
        w.call(ben, "vote", { ...W, post: id });
        const set = (status: string) => w.call(w.admin, "updatePost", { ...W, post: id, status });
        set("planned");
        expect(w.outbox().map((m) => m.to_addr)).toEqual(["ana@example.org", "ben@example.org"]);
        expect(w.outbox()[0]?.subject).toBe("Planned: Dark mode");
        set("open");
        set("planned");
        expect(w.outbox()).toHaveLength(2);
        set("in_progress");
        set("done");
        expect(w.outbox()).toHaveLength(6);
        expect(w.outbox()[5]?.body).toContain("has shipped");
        expect(w.outbox()[5]?.body).toMatch(/\/acme\/unsubscribe\?u=\d+&t=/);
        set("closed");
        expect(w.outbox()).toHaveLength(6);
    });

    it("never reach voters who can no longer see the post", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const id = post(w, ana, "Acquire Initech");
        w.call(w.admin, "vote", { ...W, post: id });
        w.call(w.admin, "setMember", { ...W, email: "team@example.com", role: "member" });
        w.call(w.person("team@example.com"), "vote", { ...W, post: id });
        w.call(w.admin, "updatePost", { ...W, post: id, board: "internal" });
        w.call(w.admin, "updatePost", { ...W, post: id, status: "planned" });
        expect(w.outbox().map((m) => m.to_addr)).toEqual(["admin@example.com", "team@example.com"]);
    });

    it("skip people who unsubscribed or have no address, and only admins change it", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const id = post(w, ana, "Dark mode");
        w.app.db.run("UPDATE users SET email_opt_out = 1 WHERE email = 'ana@example.org'");
        expect(w.call(ana, "updatePost", { ...W, post: id, status: "done" }).status).toBe(403);
        w.call(w.admin, "updatePost", { ...W, post: id, status: "done" });
        expect(w.outbox()).toEqual([]);
    });

    it("notify voters once when a changelog entry marks its posts done", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const id = post(w, ana, "CSV export");
        const r = w.call(w.admin, "createChangelogEntry", {
            ...W,
            title: "CSV export is here",
            body: "Download any view.",
            posts: [id],
            publish: true,
            markDone: true,
        });
        expect(r.status).toBe(201);
        expect(w.call(ana, "getPost", { ...W, post: id }).data.post.status).toBe("done");
        w.call(w.admin, "updateChangelogEntry", {
            ...W,
            entry: r.data.entry.id,
            markDone: true,
        });
        expect(w.outbox()).toHaveLength(1);
    });
});

describe("team replies", () => {
    it("email each voter who wants updates, when an admin asks", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const ben = w.person("ben@example.org");
        const id = post(w, ana, "Dark mode");
        w.call(ben, "vote", { ...W, post: id });
        w.call(w.admin, "vote", { ...W, post: id });
        w.app.db.run("UPDATE users SET email_opt_out = 1 WHERE email = 'ben@example.org'");
        const quiet = w.call(w.admin, "addComment", { ...W, post: id, body: "Thanks!" });
        expect(quiet.data.emailed).toBe(0);
        w.call(ana, "addComment", { ...W, post: id, body: "Any news?" });
        expect(w.outbox()).toEqual([]);
        const r = w.call(w.admin, "addComment", {
            ...W,
            post: id,
            body: "We start next week.",
            emailVoters: true,
        });
        expect(r.status).toBe(201);
        expect(r.data.emailed).toBe(1);
        // Ben unsubscribed, and the admin who wrote it doesn't get their own reply.
        expect(w.outbox().map((m) => m.to_addr)).toEqual(["ana@example.org"]);
        const mail = w.outbox()[0];
        expect(mail?.subject).toBe("Reply: Dark mode");
        expect(mail?.body).toContain('Acme replied to "Dark mode":\n\nWe start next week.');
        expect(mail?.body).toContain(`/acme/p/${id}#c${r.data.comment.id}`);
        expect(mail?.body).toMatch(/\/acme\/unsubscribe\?u=\d+&t=/);
    });

    it("are only for admins, never for internal notes, and dry runs send nothing", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const id = post(w, ana, "Dark mode");
        w.call(w.admin, "setMember", { ...W, email: "team@example.com", role: "member" });
        const reply = (who: Principal, extra: Record<string, unknown>) =>
            w.call(who, "addComment", {
                ...W,
                post: id,
                body: "Soon",
                emailVoters: true,
                ...extra,
            });
        expect(reply(ana, {}).status).toBe(403);
        expect(reply(w.person("team@example.com"), {}).status).toBe(403);
        expect(reply(w.admin, { internal: true }).status).toBe(400);
        const dry = reply(w.admin, { dryRun: true });
        expect(dry.data).toMatchObject({ dryRun: true, result: { emailed: 1 } });
        expect(w.outbox()).toEqual([]);
        expect(w.app.db.get("SELECT COUNT(*) AS n FROM comments")).toEqual({ n: 0 });
    });

    it("never reach voters who can no longer see the post", () => {
        const w = world();
        const id = post(w, w.person("ana@example.org"), "Acquire Initech");
        w.call(w.admin, "setMember", { ...W, email: "team@example.com", role: "member" });
        w.call(w.person("team@example.com"), "vote", { ...W, post: id });
        w.call(w.admin, "updatePost", { ...W, post: id, board: "internal" });
        w.call(w.admin, "addComment", { ...W, post: id, body: "Ask legal", emailVoters: true });
        expect(w.outbox().map((m) => m.to_addr)).toEqual(["team@example.com"]);
    });
});

describe("dry runs", () => {
    it("validate and report a change without keeping it or sending email", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const id = post(w, ana, "Dark mode");
        const before = w.app.db.get("SELECT status, updated_at FROM posts WHERE id = $id", { id });
        const r = w.call(w.admin, "updatePost", { ...W, post: id, status: "done", dryRun: true });
        expect(r.status).toBe(200);
        expect(r.data).toMatchObject({ dryRun: true, result: { post: { status: "done" } } });
        expect(w.app.db.get("SELECT status, updated_at FROM posts WHERE id = $id", { id })).toEqual(
            before,
        );
        expect(w.outbox()).toEqual([]);
        expect(
            w.call(w.admin, "updatePost", { ...W, post: id, status: "nope", dryRun: true }).status,
        ).toBe(400);
    });
});

describe("private boards", () => {
    it("are invisible to everyone but the team, everywhere", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const secret = post(w, w.admin, "Acquire competitor", "internal");
        w.call(w.admin, "updatePost", { ...W, post: secret, status: "planned", tags: ["m-and-a"] });
        w.call(w.admin, "createChangelogEntry", {
            ...W,
            title: "Done",
            posts: [secret],
            publish: true,
        });
        for (const who of [ANON, ana]) {
            const names = w
                .call(who, "listBoards", W)
                .data.boards.map((b: { slug: string }) => b.slug);
            expect(names).toEqual(["features"]);
            expect(w.call(who, "getPost", { ...W, post: secret }).status).toBe(404);
            expect(w.call(who, "listPosts", { ...W, board: "internal" }).status).toBe(404);
            expect(
                w.call(who, "listPosts", { ...W, q: "competitor", status: "all" }).data.posts,
            ).toEqual([]);
            expect(w.call(who, "getRoadmap", W).data.planned).toEqual([]);
            expect(w.call(who, "listTags", W).data.tags).toEqual([]);
            expect(w.call(who, "listChangelog", W).data.entries[0].posts).toEqual([]);
            expect(w.call(who, "vote", { ...W, post: secret }).status).toBe(
                who === ANON ? 401 : 404,
            );
        }
        w.call(w.admin, "setMember", { ...W, email: "ana@example.org", role: "member" });
        expect(w.call(ana, "getPost", { ...W, post: secret }).status).toBe(200);
        expect(w.call(ana, "updatePost", { ...W, post: secret, status: "done" }).status).toBe(403);
    });

    it("keep internal notes from people outside the team", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const id = post(w, ana, "Dark mode");
        expect(
            w.call(ana, "addComment", { ...W, post: id, body: "x", internal: true }).status,
        ).toBe(403);
        w.call(w.admin, "addComment", {
            ...W,
            post: id,
            body: "Customer pays 50k",
            internal: true,
        });
        expect(w.call(ana, "getPost", { ...W, post: id }).data.comments).toEqual([]);
        expect(w.call(ana, "getPost", { ...W, post: id }).data.post.comments).toBe(0);
    });
});

describe("listing and search", () => {
    it("sorts by top, new and trending, and finds words by prefix", () => {
        const w = world();
        const people = ["a", "b", "c", "d"].map((n) => w.person(`${n}@example.org`));
        const [a, b, c, d] = people as [
            (typeof people)[0],
            (typeof people)[0],
            (typeof people)[0],
            (typeof people)[0],
        ];
        const old = post(w, a, "Calendar sync");
        for (const p of [b, c, d]) w.call(p, "vote", { ...W, post: old }); // 4 votes, long ago
        w.now.ms += 30 * 86_400_000;
        const fresh = post(w, b, "Dark mode for the dashboard");
        w.call(c, "vote", { ...W, post: fresh }); // 2 recent votes
        const ids = (sort: string) =>
            w.call(ANON, "listPosts", { ...W, sort }).data.posts.map((p: { id: number }) => p.id);
        expect(ids("top")).toEqual([old, fresh]);
        expect(ids("new")).toEqual([fresh, old]);
        expect(ids("trending")).toEqual([fresh, old]);
        const found = w.call(ANON, "listPosts", { ...W, q: "dash" }).data.posts;
        expect(found.map((p: { id: number }) => p.id)).toEqual([fresh]);
        // FTS syntax from people is never passed through.
        expect(w.call(ANON, "listPosts", { ...W, q: 'NEAR(" OR *' }).status).toBe(200);
        expect(w.call(ANON, "listPosts", { ...W, q: "))" }).data.posts).toEqual([]);
    });

    it("validates parameters from the operations table", () => {
        const w = world();
        expect(w.call(ANON, "listPosts", { ...W, sort: "best" }).status).toBe(400);
        expect(w.call(ANON, "listPosts", { ...W, limit: 1000 }).status).toBe(400);
        expect(w.call(ANON, "listPosts", { ...W, extra: 1 }).status).toBe(400);
        expect(w.call(ANON, "getPost", { ...W, post: "1; DROP TABLE posts" }).status).toBe(400);
        expect(w.call(ANON, "listPosts", { workspace: "nope" }).status).toBe(404);
        const ana = w.person("ana@example.org");
        expect(w.call(ana, "createPost", { ...W, board: "features", title: "ab" }).status).toBe(
            400,
        );
        expect(
            w.call(ana, "createPost", { ...W, board: "features", title: "Title‮gnp.exe" }).data.post
                .title,
        ).toBe("Titlegnp.exe");
    });
});

describe("the roadmap", () => {
    it("shows every board the caller can see, or one board", () => {
        const w = world();
        w.call(OPERATOR, "createBoard", { ...W, slug: "bugs", name: "Bugs" });
        const ana = w.person("ana@example.org");
        const ids = [
            post(w, ana, "Dark mode"),
            post(w, ana, "Crash on login", "bugs"),
            post(w, w.admin, "Acquire Initech", "internal"),
        ];
        for (const id of ids) w.call(w.admin, "updatePost", { ...W, post: id, status: "planned" });
        const planned = (who: Principal, board?: string) =>
            w
                .call(who, "getRoadmap", board ? { ...W, board } : W)
                .data.planned.map((p: { title: string }) => p.title)
                .sort();
        expect(planned(ANON)).toEqual(["Crash on login", "Dark mode"]);
        expect(planned(ANON, "bugs")).toEqual(["Crash on login"]);
        expect(planned(w.admin, "internal")).toEqual(["Acquire Initech"]);
        expect(w.call(ANON, "getRoadmap", { ...W, board: "internal" }).status).toBe(404);
        expect(w.call(ANON, "getRoadmap", { ...W, board: "nope" }).status).toBe(404);
    });
});

describe("the CSV export", () => {
    const HEADER =
        "id,board,title,status,votes,imported_votes,comments,tags,author,created_at,status_changed_at,url,description";

    it("lists the posts that match the filters, for admins only", () => {
        const w = world();
        const ana = w.person("ana@example.org");
        const id = post(w, ana, '=HYPERLINK("https://evil.example")');
        w.call(w.person("ben@example.org"), "vote", { ...W, post: id });
        w.call(w.admin, "updatePost", { ...W, post: id, tags: ["ux", "api"] });
        const done = post(w, ana, "Dark mode, please");
        w.call(w.admin, "updatePost", { ...W, post: done, status: "done" });
        post(w, w.admin, "Acquire Initech", "internal");
        const lines = (params: Record<string, string> = {}) =>
            w.call(w.admin, "exportPosts", { ...W, ...params }).data.csv.split("\r\n");
        const all = lines({ status: "all" });
        expect(all[0]).toBe(HEADER);
        // Most votes first; a title a spreadsheet would run as a formula stays text.
        expect(all[1]).toBe(
            `${id},Features,"'=HYPERLINK(""https://evil.example"")",open,2,0,0,"api, ux",ana,2026-06-01T12:00:00.000Z,2026-06-01T12:00:00.000Z,https://feedback.example.com/acme/p/${id},`,
        );
        expect(all).toHaveLength(5); // the header, three posts, and the final line break
        expect(all.join("\n")).toContain("Acquire Initech");
        expect(lines()).toHaveLength(4);
        const shipped = lines({ board: "features", status: "done" });
        expect(shipped).toHaveLength(3);
        expect(shipped[1]).toContain('"Dark mode, please",done');
        expect(lines({ q: "dark", status: "all" })).toHaveLength(3);
        expect(lines({ q: "!!" })).toEqual([HEADER, ""]);
        w.call(w.admin, "setMember", { ...W, email: "team@example.com", role: "member" });
        for (const who of [ana, w.person("team@example.com")])
            expect(w.call(who, "exportPosts", W).status).toBe(403);
        expect(w.call(ANON, "exportPosts", W).status).toBe(401);
    });
});

describe("members", () => {
    it("always keep at least one admin", () => {
        const w = world();
        const admin = w.app.db.get<{ id: number }>(
            "SELECT id FROM users WHERE email = 'admin@example.com'",
        )?.id;
        expect(w.call(w.admin, "removeMember", { ...W, user: admin }).status).toBe(409);
        expect(
            w.call(w.admin, "setMember", { ...W, email: "admin@example.com", role: "member" })
                .status,
        ).toBe(409);
        w.call(w.admin, "setMember", { ...W, email: "second@example.com", role: "admin" });
        expect(w.call(w.admin, "removeMember", { ...W, user: admin }).status).toBe(200);
    });

    it("create workspaces only from the local CLI", () => {
        const w = world();
        expect(w.call(w.admin, "createWorkspace", { slug: "mine", name: "Mine" }).status).toBe(403);
        expect(w.call(OPERATOR, "createWorkspace", { slug: "api", name: "Reserved" }).status).toBe(
            400,
        );
    });
});
