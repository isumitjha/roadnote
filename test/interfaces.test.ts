import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.ts";
import { HttpClient, LocalClient } from "../src/client.ts";
import { McpServer, serveStdio } from "../src/mcp.ts";
import { buildOpenApi } from "../src/openapi.ts";
import { OPERATIONS } from "../src/operations.ts";
import { VERSION } from "../src/version.ts";
import { ANON, BASE, Browser, OPERATOR, post, world } from "./helpers.ts";

describe("the OpenAPI contract", () => {
    it("is the committed openapi.json, generated from the operations table", () => {
        const committed = JSON.parse(
            readFileSync(new URL("../openapi.json", import.meta.url), "utf8"),
        );
        expect(committed).toEqual(buildOpenApi());
    });

    it("describes every operation the API answers, and nothing else", () => {
        const w = world();
        const doc = buildOpenApi() as {
            paths: Record<string, Record<string, { operationId: string }>>;
        };
        const documented = Object.entries(doc.paths).flatMap(([path, ops]) =>
            Object.entries(ops).map(
                ([method, o]) => `${method.toUpperCase()} ${path} ${o.operationId}`,
            ),
        );
        expect(documented.sort()).toEqual(
            OPERATIONS.map((o) => `${o.method} ${o.path} ${o.name}`).sort(),
        );
        for (const op of OPERATIONS) {
            const path = op.path.replace(/\{(\w+)\}/g, (_m, k: string) =>
                k === "workspace" ? "acme" : "1",
            );
            const found = w.app.api.match(op.method, path);
            expect(found === null || found === "method" ? null : found.op.name, path).toBe(op.name);
        }
    });

    it("reports the running version", async () => {
        const w = world();
        expect(w.call(ANON, "health").data).toEqual({
            status: "ok",
            name: "roadnote",
            version: VERSION,
        });
        const res = await new Browser(w.app).request("/api/health");
        expect(((await res.json()) as { version: string }).version).toBe(VERSION);
    });
});

describe("the MCP server", () => {
    it("lists API operations as tools, without secrets, and makes changes dry runs by default", async () => {
        const w = world();
        const id = post(w, w.person("ana@example.org"), "Dark mode");
        const mcp = new McpServer(new LocalClient(w.app.api));
        const init = await mcp.handle({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18" },
        });
        expect(init?.result).toMatchObject({
            protocolVersion: "2025-06-18",
            serverInfo: { name: "roadnote", version: VERSION },
        });
        expect(
            await mcp.handle({ jsonrpc: "2.0", method: "notifications/initialized" }),
        ).toBeNull();
        const names = mcp.tools().map((t) => t.name);
        expect(names).toContain("list_posts");
        expect(names).toContain("update_post");
        for (const secret of [
            "get_identify_secret",
            "create_api_token",
            "request_magic_link",
            "create_workspace",
            "export_posts",
        ]) {
            expect(names).not.toContain(secret);
        }
        const call = (args: Record<string, unknown>) =>
            mcp.handle({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: {
                    name: "update_post",
                    arguments: { workspace: "acme", post: id, status: "planned", ...args },
                },
            });
        const dry = (await call({}))?.result as { content: { text: string }[]; isError: boolean };
        expect(JSON.parse(dry.content[0]?.text as string).dryRun).toBe(true);
        expect(w.call(ANON, "getPost", { workspace: "acme", post: id }).data.post.status).toBe(
            "open",
        );
        await call({ dryRun: false });
        expect(w.call(ANON, "getPost", { workspace: "acme", post: id }).data.post.status).toBe(
            "planned",
        );
        const bad = (await call({ status: "shipped" }))?.result as { isError: boolean };
        expect(bad.isError).toBe(true);
        expect((await mcp.handle({ jsonrpc: "2.0", id: 3, method: "nope" }))?.error).toMatchObject({
            code: -32601,
        });
    });

    it("speaks newline-delimited JSON-RPC on stdio", async () => {
        const w = world();
        const input = new PassThrough();
        const output = new PassThrough();
        // Collect every chunk: a single read() returns only the first one on newer Node versions.
        const received: Buffer[] = [];
        output.on("data", (chunk: Buffer) => received.push(chunk));
        const done = serveStdio(new McpServer(new LocalClient(w.app.api)), input, output);
        input.end(
            '{"jsonrpc":"2.0","id":1,"method":"ping"}\nnot json\n{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_boards","arguments":{"workspace":"acme"}}}\n',
        );
        await done;
        const lines = Buffer.concat(received)
            .toString()
            .trim()
            .split("\n")
            .map((l: string) => JSON.parse(l));
        expect(lines[0]).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
        expect(lines[1].error.code).toBe(-32700);
        // The local MCP server acts as the operator, so it sees the private board too.
        expect(JSON.parse(lines[2].result.content[0].text).boards).toHaveLength(2);
    });
});

describe("the CLI", () => {
    it("runs any operation, as a dry run unless --yes is given", async () => {
        const dir = `${process.env.TMPDIR ?? "/tmp"}/roadnote-ops-${process.pid}-${Date.now()}`;
        const out: string[] = [];
        const err: string[] = [];
        const io = {
            env: { ROADNOTE_DATA_DIR: dir },
            out: (t: string) => void out.push(t),
            err: (t: string) => void err.push(t),
        };
        expect(await main(["create-workspace", "--slug", "acme", "--name", "Acme"], io)).toBe(0);
        expect(err.join("")).toContain("Dry run");
        expect(await main(["list-workspaces"], io)).toBe(0);
        expect(JSON.parse(out.pop() as string)).toEqual({ workspaces: [] });
        await main(
            [
                "create-workspace",
                "--slug",
                "acme",
                "--name",
                "Acme",
                "--admin",
                "a@example.com",
                "--yes",
            ],
            io,
        );
        expect(
            await main(
                [
                    "create-board",
                    "--workspace",
                    "acme",
                    "--slug",
                    "ideas",
                    "--name",
                    "Ideas",
                    "--private",
                    "--yes",
                ],
                io,
            ),
        ).toBe(0);
        expect(JSON.parse(out.pop() as string).board.private).toBe(true);
        err.length = 0;
        expect(
            await main(
                [
                    "create-board",
                    "--workspace",
                    "acme",
                    "--slug",
                    "Bad Slug",
                    "--name",
                    "x",
                    "--yes",
                ],
                io,
            ),
        ).toBe(1);
        expect(err.join("")).toContain("error 400");
        expect(await main(["export-posts", "--workspace", "acme", "--status", "all"], io)).toBe(0);
        expect(out.pop()).toBe(
            "id,board,title,status,votes,imported_votes,comments,tags,author,created_at,status_changed_at,url,description\r\n",
        );
        expect(await main(["no-such-command"], io)).toBe(2);
        out.length = 0;
        expect(await main(["--version"], io)).toBe(0);
        expect(out.join("").trim()).toBe(VERSION);
    });

    it("talks to a server over HTTP with a token, sending typed JSON", async () => {
        const w = world();
        const id = post(w, w.person("ana@example.org"), "Dark mode");
        const token = w.call(OPERATOR, "createApiToken", {
            workspace: "acme",
            label: "cli",
            email: "admin@example.com",
        }).data.token;
        const sent: string[] = [];
        const viaWeb = async (url: URL, init: RequestInit) => {
            sent.push(`${init.method} ${url.pathname}${url.search} ${init.body ?? ""}`);
            return w.app.web.handle(new Request(url, init), "198.51.100.3");
        };
        const client = new HttpClient("https://feedback.example.com", token, viaWeb);
        expect(
            (
                await client.call(
                    "updatePost",
                    { workspace: "acme", post: String(id), status: "planned", dryRun: "true" },
                    true,
                )
            ).data,
        ).toMatchObject({ dryRun: true });
        expect(
            (
                await client.call(
                    "updatePost",
                    { workspace: "acme", post: String(id), tags: "a,b" },
                    true,
                )
            ).status,
        ).toBe(200);
        expect(sent[1]).toBe(`PATCH /api/workspaces/acme/posts/${id} {"tags":["a","b"]}`);
        expect(
            (
                (await client.call("listPosts", { workspace: "acme", tag: "a" }, true)).data as {
                    posts: unknown[];
                }
            ).posts,
        ).toHaveLength(1);
        expect(
            (await client.call("listPosts", { workspace: "acme", bogus: "1" }, true)).status,
        ).toBe(400);
        const exported = await client.call("exportPosts", { workspace: "acme", tag: "a" }, true);
        expect(exported.status).toBe(200);
        expect((exported.data as { csv: string }).csv).toMatch(
            /^id,board,.*\r\n\d+,Features,Dark mode,/,
        );
        const wrong = new HttpClient("https://feedback.example.com", "rn_wrong", viaWeb);
        expect((await wrong.call("listMembers", { workspace: "acme" })).status).toBe(401);
    });
});

describe("arguments that would change a request's path", () => {
    // new URL() resolves dot segments away; the others could split a segment or decode into one.
    const UNSAFE = ["..", ".", "a/b", "a\\b", "%2e%2e", "%2f"];
    /** HTTP clients that record what they would send. */
    function recording() {
        const sent: string[] = [];
        const client = (base = BASE) =>
            new HttpClient(base, "rn_token", async (url, init) => {
                sent.push(`${init.method} ${url.pathname}`);
                return new Response("{}");
            });
        return { sent, client };
    }
    const callTool = async (mcp: McpServer, name: string, args: Record<string, unknown>) =>
        (
            (await mcp.handle({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: args },
            })) as { result: { isError: boolean } }
        ).result.isError;

    it("are refused by the HTTP client before anything is sent", async () => {
        const { sent, client } = recording();
        const http = client();
        for (const value of UNSAFE) {
            expect((await http.call("listBoards", { workspace: value })).status, value).toBe(400);
            const tag = await http.call("deleteTag", { workspace: "acme", tag: value });
            expect(tag.status, value).toBe(400);
        }
        expect(sent).toEqual([]);
        await http.call("listBoards", { workspace: "acme" });
        await client(`${BASE}/feedback/`).call("listBoards", { workspace: "acme" });
        expect(sent).toEqual([
            "GET /api/workspaces/acme/boards",
            "GET /feedback/api/workspaces/acme/boards",
        ]);
    });

    it("are checked by the MCP server, with unknown names, types and enums", async () => {
        // list_posts for workspace "." would otherwise ask for get_workspace's path.
        expect(world().app.api.match("GET", "/api/workspaces/posts")).toMatchObject({
            op: { name: "getWorkspace" },
        });
        const { sent, client } = recording();
        expect(await callTool(new McpServer(client()), "list_posts", { workspace: "." })).toBe(
            true,
        );
        expect(sent).toEqual([]);
        const called: string[] = [];
        const mcp = new McpServer({
            call: async (op: string) => {
                called.push(op);
                return { status: 200, data: {} };
            },
        });
        expect(await callTool(mcp, "list_posts", { workspace: "acme", bogus: "1" })).toBe(true);
        expect(await callTool(mcp, "get_post", { workspace: "acme", post: "first" })).toBe(true);
        const shipped = { workspace: "acme", post: 1, status: "shipped" };
        expect(await callTool(mcp, "update_post", shipped)).toBe(true);
        expect(called).toEqual([]);
        expect(await callTool(mcp, "list_posts", { workspace: "acme" })).toBe(false);
        expect(called).toEqual(["listPosts"]);
    });
});
