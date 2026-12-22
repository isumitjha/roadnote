import { isChange, OPERATIONS, type Param, STATUS_ENUM } from "./operations.ts";

// openapi.json is generated from the operations table (`roadnote openapi`), and a test checks
// that the committed file matches.

type Schema = Record<string, unknown>;

const str = { type: "string" };
const int = { type: "integer" };
const bool = { type: "boolean" };
const nullable = (s: Schema) => ({ ...s, nullable: true });
const time = { type: "string", format: "date-time" };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const obj = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
    type: "object",
    properties,
    required,
});
const list = (key: string, item: Schema, extra: Record<string, Schema> = {}) =>
    obj({ [key]: { type: "array", items: item }, ...extra });

const SCHEMAS: Record<string, Schema> = {
    Error: obj({ error: str }),
    Health: obj({ status: str, name: str, version: str }),
    Workspace: obj({ slug: str, name: str, url: str }),
    WorkspaceList: list("workspaces", ref("Workspace")),
    WorkspaceResult: obj({ workspace: ref("Workspace") }),
    WorkspaceView: obj({
        workspace: ref("Workspace"),
        viewer: nullable(
            obj({
                id: nullable(int),
                name: str,
                email: nullable(str),
                emailUpdates: bool,
                kind: { type: "string", enum: ["email", "identified", "operator"] },
                role: nullable({ type: "string", enum: ["admin", "member"] }),
            }),
        ),
    }),
    Profile: obj({ name: str, emailUpdates: bool }),
    Board: obj({ slug: str, name: str, description: str, private: bool, posts: int }),
    BoardList: list("boards", ref("Board")),
    BoardResult: obj({ board: ref("Board") }),
    Post: obj({
        id: int,
        url: str,
        board: obj({ slug: str, name: str, private: bool }),
        title: str,
        body: { type: "string", description: "Markdown" },
        status: { type: "string", enum: [...STATUS_ENUM] },
        votes: { type: "integer", description: "Votes, including legacyVotes" },
        legacyVotes: {
            type: "integer",
            description: "Votes imported without knowing who cast them",
        },
        comments: int,
        tags: { type: "array", items: str },
        author: str,
        mine: bool,
        voted: { type: "boolean", description: "Whether the caller voted for it" },
        mergedInto: nullable(int),
        createdAt: time,
        statusChangedAt: time,
    }),
    PostList: list("posts", ref("Post"), { hasMore: bool }),
    PostResult: obj({ post: ref("Post") }),
    Comment: obj({
        id: int,
        body: str,
        internal: bool,
        author: str,
        team: bool,
        mine: bool,
        createdAt: time,
    }),
    PostDetail: obj({ post: ref("Post"), comments: { type: "array", items: ref("Comment") } }),
    CommentResult: obj({
        comment: obj({ id: int, body: str, internal: bool, author: str, createdAt: time }),
        emailed: { type: "integer", description: "How many voters the reply was emailed to" },
    }),
    VoteResult: obj({ voted: bool, votes: int }),
    VoteForResult: obj({ added: bool, votes: int }),
    VoterList: list(
        "voters",
        obj({
            userId: int,
            name: str,
            email: nullable(str),
            kind: str,
            votedAt: time,
            loggedBy: nullable(str),
        }),
        { legacyVotes: int },
    ),
    MergeResult: obj({ post: ref("Post"), moved: obj({ votes: int, comments: int }) }),
    Tag: obj({ name: str, posts: int }),
    TagList: list("tags", ref("Tag")),
    TagResult: obj({ tag: ref("Tag") }),
    Roadmap: obj({
        planned: { type: "array", items: ref("Post") },
        inProgress: { type: "array", items: ref("Post") },
        done: { type: "array", items: ref("Post") },
    }),
    ChangelogEntry: obj({
        id: int,
        url: str,
        title: str,
        body: { type: "string", description: "Markdown" },
        published: bool,
        publishedAt: nullable(time),
        createdAt: time,
        updatedAt: time,
        posts: { type: "array", items: obj({ id: int, title: str, status: str, url: str }) },
    }),
    ChangelogList: list("entries", ref("ChangelogEntry"), { hasMore: bool }),
    ChangelogResult: obj({ entry: ref("ChangelogEntry") }),
    Member: obj({ userId: int, email: nullable(str), name: str, role: str, signedIn: bool }),
    MemberList: list("members", ref("Member")),
    MemberResult: obj({ member: ref("Member") }),
    Sent: obj({ sent: bool }),
    Secret: obj({ secret: str }),
    TokenList: list(
        "tokens",
        obj({
            id: int,
            label: str,
            owner: nullable(str),
            createdAt: time,
            lastUsedAt: nullable(time),
        }),
    ),
    TokenResult: obj({ id: int, label: str, token: str }),
    Deleted: obj({ deleted: { oneOf: [int, str] } }),
    Removed: obj({ removed: int }),
};

function schemaOf(p: Param): Schema {
    const base: Schema =
        p.type === "string[]"
            ? { type: "array", items: str }
            : p.type === "integer[]"
              ? { type: "array", items: int }
              : { type: p.type };
    if (p.enum) base.enum = [...p.enum];
    if (p.type === "string" && p.max !== undefined) base.maxLength = p.max;
    if (p.type === "integer" && p.max !== undefined) base.maximum = p.max;
    if (p.type === "integer" && p.min !== undefined) base.minimum = p.min;
    return base;
}

const ERRORS = {
    "400": "Invalid parameters",
    "401": "Sign in first, or send an API token",
    "403": "Not allowed",
    "404": "Not found (private boards look missing to people who can't see them)",
    "409": "Conflicts with the current state",
    "429": "Rate limited; see Retry-After",
};

export function buildOpenApi(serverUrl = "http://localhost:8080"): Record<string, unknown> {
    const paths: Record<string, Record<string, unknown>> = {};
    for (const op of OPERATIONS) {
        const body = op.params.filter((p) => p.in === "body");
        const change = isChange(op);
        const parameters: Schema[] = op.params
            .filter((p) => p.in !== "body")
            .map((p) => ({
                name: p.name,
                in: p.in,
                required: p.required,
                description: p.description,
                schema: schemaOf(p),
            }));
        if (change) {
            parameters.push({
                name: "dryRun",
                in: "query",
                required: false,
                description:
                    "Validate and run the change, then undo it; the answer is { dryRun: true, result }",
                schema: bool,
            });
        }
        const responses: Record<string, unknown> = {
            [change && /^(create|add)/.test(op.name) ? "201" : "200"]:
                op.result === "Csv"
                    ? { description: "CSV", content: { "text/csv": { schema: str } } }
                    : {
                          description: "OK",
                          content: { "application/json": { schema: ref(op.result) } },
                      },
        };
        for (const [code, description] of Object.entries(ERRORS)) {
            responses[code] = {
                description,
                content: { "application/json": { schema: ref("Error") } },
            };
        }
        const entry: Record<string, unknown> = {
            operationId: op.name,
            summary: op.summary,
            description: `Access: ${op.access}.`,
            parameters,
            responses,
        };
        if (body.length > 0) {
            entry.requestBody = {
                required: body.some((p) => p.required),
                content: {
                    "application/json": {
                        schema: {
                            type: "object",
                            additionalProperties: false,
                            properties: Object.fromEntries(
                                [
                                    ...body,
                                    ...(change
                                        ? [{ name: "dryRun", type: "boolean" } as Param]
                                        : []),
                                ].map((p) => [
                                    p.name,
                                    {
                                        ...schemaOf(p),
                                        ...(p.description ? { description: p.description } : {}),
                                    },
                                ]),
                            ),
                            required: body.filter((p) => p.required).map((p) => p.name),
                        },
                    },
                },
            };
        }
        if (op.access !== "public") entry.security = [{ bearer: [] }, { session: [] }];
        paths[op.path] = { ...paths[op.path], [op.method.toLowerCase()]: entry };
    }
    return {
        openapi: "3.0.3",
        info: {
            title: "roadnote API",
            // The API contract's own version, separate from the package's.
            version: "1",
            description:
                "The API behind every roadnote page, the CLI and the MCP server. Send an API token as `Authorization: Bearer rn_…`. Every change accepts `dryRun`.",
            license: { name: "AGPL-3.0-only" },
        },
        servers: [{ url: serverUrl }],
        paths,
        components: {
            schemas: SCHEMAS,
            securitySchemes: {
                bearer: { type: "http", scheme: "bearer", description: "An API token (rn_…)" },
                session: {
                    type: "apiKey",
                    in: "header",
                    name: "x-csrf-token",
                    description: "A browser session cookie plus the page's CSRF token",
                },
            },
        },
    };
}
