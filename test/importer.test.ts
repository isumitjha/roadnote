import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import {
    type CannyExport,
    fetchCanny,
    ImportError,
    importExport,
    parseCannyCsv,
} from "../src/importer/canny.ts";
import { parseCsv } from "../src/importer/csv.ts";
import { ANON, Browser, signIn, world } from "./helpers.ts";

const FIXTURES = new URL("./fixtures/canny/", import.meta.url);
const API = JSON.parse(readFileSync(new URL("api.json", FIXTURES), "utf8")) as Record<
    string,
    { when?: Record<string, unknown>; response: unknown }[]
>;
const KEY = "canny-test-key-0000000000000000";

/** Answers like Canny's API, from recorded-shape responses. Records every request. */
function fakeCanny() {
    const requests: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
    const fetchFn = async (url: URL, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        requests.push({ url: url.href, init, body });
        if (body.apiKey !== KEY)
            return Response.json({ error: "invalid api key" }, { status: 401 });
        const endpoint = url.href.replace("https://canny.io/api/", "");
        const match = (API[endpoint] ?? []).find((e) =>
            Object.entries(e.when ?? {}).every(([k, v]) => body[k] === v),
        );
        if (!match) return Response.json({ error: `no fixture for ${endpoint}` }, { status: 404 });
        return Response.json(match.response);
    };
    return { fetchFn, requests };
}

const tables = [
    "boards",
    "posts",
    "votes",
    "comments",
    "tags",
    "post_tags",
    "changelog",
    "changelog_posts",
    "users",
    "import_map",
    "notifications",
    "outbox",
];
const snapshot = (w: ReturnType<typeof world>) =>
    Object.fromEntries(tables.map((t) => [t, w.app.db.all(`SELECT * FROM ${t} ORDER BY rowid`)]));

describe("fetching from Canny's API", () => {
    it("reads every list, following skip and cursor pages, only from canny.io", async () => {
        const { fetchFn, requests } = fakeCanny();
        const data = await fetchCanny(KEY, { fetch: fetchFn });
        expect(data.boards).toHaveLength(2);
        expect(data.posts.map((p) => p.title)).toEqual([
            "Dark mode",
            "Export to CSV <b>now</b>",
            "Slack alerts",
            "Rewrite billing",
        ]);
        expect(data.comments).toHaveLength(4);
        expect(data.votes).toHaveLength(5);
        expect(data.entries).toHaveLength(2);
        for (const r of requests) {
            expect(new URL(r.url).origin).toBe("https://canny.io");
            expect(r.init.method).toBe("POST");
            expect(r.init.redirect).toBe("error");
            expect(r.init.signal).toBeDefined();
        }
        const pages = requests
            .filter((r) => r.url.endsWith("v2/comments/list"))
            .map((r) => r.body.cursor);
        expect(pages).toEqual([undefined, "c-page-2", undefined]);
    });

    it("waits when Canny says slow down, and never puts the key in an error", async () => {
        const { fetchFn } = fakeCanny();
        let first = true;
        const waits: number[] = [];
        const slow = async (url: URL, init: RequestInit) => {
            if (first) {
                first = false;
                return Response.json(
                    { error: "slow down" },
                    { status: 429, headers: { "retry-after": "3" } },
                );
            }
            return fetchFn(url, init);
        };
        await fetchCanny(KEY, { fetch: slow, sleep: async (ms) => void waits.push(ms) });
        expect(waits).toEqual([3000]);
        const err = await fetchCanny("wrong-key-1234567890", { fetch: fetchFn }).catch(
            (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(ImportError);
        expect((err as Error).message).toContain("HTTP 401");
        expect((err as Error).message).not.toContain("wrong-key");
    });
});

describe("importing", () => {
    let fixture: CannyExport;
    beforeAll(async () => {
        fixture = await fetchCanny(KEY, { fetch: fakeCanny().fetchFn });
    });

    it("changes nothing in a dry run", () => {
        const w = world();
        const before = snapshot(w);
        const report = w.app.db.rollback(() => importExport(w.app.ctx, w.ws, fixture));
        expect(report.posts).toBe(4);
        expect(snapshot(w)).toEqual(before);
    });

    it("brings in boards, posts, statuses, tags, people, comments, votes and the changelog", () => {
        const w = world();
        const report = w.app.db.tx(() => importExport(w.app.ctx, w.ws, fixture));
        expect(report).toMatchObject({
            boards: 2,
            posts: 4,
            comments: 4,
            votes: 5,
            entries: 2,
            existing: 0,
        });
        expect(report.customStatuses).toEqual(["needs triage"]);
        const posts = w.app.db.all<{ title: string; status: string; legacy_votes: number }>(
            "SELECT title, status, legacy_votes FROM posts ORDER BY id",
        );
        expect(posts).toEqual([
            { title: "Dark mode", status: "planned", legacy_votes: 1 },
            { title: "Export to CSV <b>now</b>", status: "open", legacy_votes: 0 },
            { title: "Slack alerts", status: "done", legacy_votes: 0 },
            { title: "Rewrite billing", status: "open", legacy_votes: 0 },
        ]);
        const dark = w.call(ANON, "listPosts", { workspace: "acme", q: "dark" }).data.posts[0];
        expect(dark).toMatchObject({
            votes: 3,
            tags: ["Integrations", "enterprise"],
            author: "Ana Ruiz",
        });
        // Canny's private board and its comments stay private; internal and private notes stay internal.
        const boards = w
            .call(ANON, "listBoards", { workspace: "acme" })
            .data.boards.map((b: { name: string }) => b.name);
        expect(boards).toEqual(["Features", "Feature Requests"]);
        const internal = w.app.db.all<{ body: string }>(
            "SELECT body FROM comments WHERE internal = 1 ORDER BY id",
        );
        expect(internal.map((c) => c.body)).toEqual([
            "Internal: check with design first",
            "Private reply to the team",
            "Budget is approved",
        ]);
        // Nobody is emailed and nobody gets a role; Canny's admin is an ordinary person here.
        expect(w.outbox()).toEqual([]);
        expect(w.app.db.all("SELECT email FROM users WHERE role IS NOT NULL")).toEqual([
            { email: "admin@example.com" },
        ]);
        // Canny's identify IDs become identify users, so people keep their votes after switching.
        expect(
            w.app.db.get("SELECT kind, external_id, email FROM users WHERE name = 'Ana Ruiz'"),
        ).toEqual({
            kind: "identified",
            external_id: "app-user-17",
            email: "ana@example.org",
        });
        // Voters already heard about the status a post had in Canny.
        const darkId = w.app.db.get<{ id: number }>(
            "SELECT id FROM posts WHERE title = 'Dark mode'",
        )?.id;
        w.call(w.admin, "updatePost", { workspace: "acme", post: darkId, status: "planned" });
        expect(w.outbox()).toEqual([]);
        const entries = w.call(ANON, "listChangelog", { workspace: "acme" }).data.entries;
        expect(entries.map((e: { title: string }) => e.title)).toEqual(["Slack alerts"]);
        expect(entries[0].posts.map((p: { title: string }) => p.title)).toEqual(["Slack alerts"]);
        // The key is never stored.
        expect(JSON.stringify(snapshot(w))).not.toContain(KEY);
    });

    it("adds only what is new when run again", async () => {
        const w = world();
        w.app.db.tx(() => importExport(w.app.ctx, w.ws, fixture));
        const before = snapshot(w);
        const again = w.app.db.tx(() => importExport(w.app.ctx, w.ws, fixture));
        expect(again).toMatchObject({
            boards: 0,
            posts: 0,
            comments: 0,
            votes: 0,
            entries: 0,
            existing: 17,
        });
        expect(snapshot(w)).toEqual(before);
    });

    it("escapes imported text on every page", async () => {
        const w = world();
        w.app.db.tx(() => importExport(w.app.ctx, w.ws, fixture));
        const b = new Browser(w.app);
        await signIn(b, w, "admin@example.com");
        for (const path of [
            "/acme/b/feature-requests?status=all",
            "/acme/p/1",
            "/acme/p/2",
            "/acme/p/4",
            "/acme/changelog/1",
            "/acme/changelog/2",
        ]) {
            const res = await b.get(path);
            expect(res.status, path).toBe(200);
            expect(b.lastHtml, path).not.toMatch(
                /<script>|<img[^>]*onerror|<iframe|href="javascript:/,
            );
        }
    });
});

describe("the CSV fallback", () => {
    it("parses quoted fields, doubled quotes and line breaks", () => {
        expect(parseCsv('a,"b ""c""",d\r\n"line\nbreak",,\n')).toEqual([
            ["a", 'b "c"', "d"],
            ["line\nbreak", "", ""],
        ]);
        expect(parseCsv("﻿x\n\n")).toEqual([["x"]]);
    });

    it("imports Canny's post export, keeping vote counts as unnamed votes", () => {
        const w = world();
        const csv = readFileSync(new URL("posts.csv", FIXTURES), "utf8");
        const data = parseCannyCsv(csv, "Feature requests");
        const report = w.app.db.tx(() => importExport(w.app.ctx, w.ws, data));
        expect(report).toMatchObject({ boards: 1, posts: 3, votes: 0 });
        const posts = w.call(ANON, "listPosts", {
            workspace: "acme",
            status: "all",
            board: "feature-requests",
        }).data.posts;
        expect(
            posts.map((p: { title: string; votes: number; status: string }) => [
                p.title,
                p.votes,
                p.status,
            ]),
        ).toEqual([
            ["Dark mode", 12, "planned"],
            ["Slack alerts", 4, "done"],
            ["<script>alert(1)</script>", 0, "open"],
        ]);
        expect(posts[0].body).toBe('Please add a dark theme.\nIt hurts at night, "really".');
        expect(posts[0].tags).toEqual(["Look and feel", "design", "ux"]);
        expect(() => parseCannyCsv("Name,Email\nx,y\n", "B")).toThrow(/Post Title/);
    });

    it("runs from the CLI as a dry run unless --yes is given", async () => {
        const dir = `${process.env.TMPDIR ?? "/tmp"}/roadnote-cli-${process.pid}-${Date.now()}`;
        const out: string[] = [];
        const err: string[] = [];
        const io = {
            env: { ROADNOTE_DATA_DIR: dir },
            out: (t: string) => void out.push(t),
            err: (t: string) => void err.push(t),
        };
        await main(["create-workspace", "--slug", "acme", "--name", "Acme", "--yes"], io);
        const csv = new URL("posts.csv", FIXTURES).pathname;
        expect(await main(["import", "canny", "--workspace", "acme", "--csv", csv], io)).toBe(0);
        expect(err.join("")).toContain("Dry run");
        out.length = 0;
        await main(["list-posts", "--workspace", "acme", "--status", "all"], io);
        expect(JSON.parse(out.join("")).posts).toEqual([]);
        expect(
            await main(["import", "canny", "--workspace", "acme", "--csv", csv, "--yes"], io),
        ).toBe(0);
        out.length = 0;
        await main(["list-posts", "--workspace", "acme", "--status", "all"], io);
        expect(JSON.parse(out.join("")).posts).toHaveLength(3);
        err.length = 0;
        expect(await main(["import", "canny", "--workspace", "acme"], io)).toBe(1);
        expect(err.join("")).toContain("CANNY_API_KEY");
        const { fetchFn } = fakeCanny();
        const withKey = {
            ...io,
            env: { ...io.env, CANNY_API_KEY: KEY },
            fetch: fetchFn as unknown as typeof fetch,
        };
        expect(await main(["import", "canny", "--workspace", "acme", "--yes"], withKey)).toBe(0);
        out.length = 0;
        await main(["list-posts", "--workspace", "acme", "--status", "all"], io);
        expect(JSON.parse(out.join("")).posts).toHaveLength(7);
    });
});
