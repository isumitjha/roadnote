// Every API operation, in one table. The HTTP router, openapi.json, the CLI's commands and the
// MCP server's tools are all built from it, so none of them can drift from the others.

export type Method = "GET" | "POST" | "PATCH" | "DELETE";
export type ParamType = "string" | "integer" | "boolean" | "string[]" | "integer[]";

export interface Param {
    name: string;
    in: "path" | "query" | "body";
    type: ParamType;
    required: boolean;
    description: string;
    enum?: readonly string[];
    /** Longest string, or largest integer. */
    max?: number;
    min?: number;
}

/** Who may call it: everyone, signed-in people, workspace admins, or only the local CLI. */
export type Access = "public" | "user" | "admin" | "operator";

export interface Operation<N extends string = string> {
    name: N;
    method: Method;
    path: string;
    summary: string;
    access: Access;
    params: Param[];
    /** The schema in openapi.json that describes a successful answer. */
    result: string;
    /** Left out of the MCP tools: it returns secrets, signs people in, or answers with a file. */
    secret?: true;
}

const p = (
    name: string,
    type: ParamType,
    description: string,
    extra: Partial<Param> = {},
): Param => ({
    name,
    in: "path",
    type,
    required: true,
    description,
    ...extra,
});
const q = (
    name: string,
    type: ParamType,
    description: string,
    extra: Partial<Param> = {},
): Param => ({
    name,
    in: "query",
    type,
    required: false,
    description,
    ...extra,
});
const b = (
    name: string,
    type: ParamType,
    description: string,
    extra: Partial<Param> = {},
): Param => ({
    name,
    in: "body",
    type,
    required: false,
    description,
    ...extra,
});
const req = { required: true };

function op<const N extends string>(
    name: N,
    method: Method,
    path: string,
    summary: string,
    access: Access,
    params: Param[],
    result: string,
    extra: { secret?: true } = {},
): Operation<N> {
    return { name, method, path, summary, access, params, result, ...extra };
}

export const STATUS_ENUM = ["open", "planned", "in_progress", "done", "closed"] as const;

const WS = p("workspace", "string", "Workspace slug", { max: 40 });
const POST = p("post", "integer", "Post ID", { min: 1 });
const W = "/api/workspaces/{workspace}";
const BOARD = q("board", "string", "Only this board", { max: 40 });
/** What listPosts and exportPosts filter by, besides the board. */
const POST_FILTERS = [
    q("status", "string", "A status, active (open, planned or in progress; the default) or all", {
        enum: [...STATUS_ENUM, "active", "all"],
    }),
    q("tag", "string", "Only posts with this tag", { max: 40 }),
    q("q", "string", "Words to search for in titles and descriptions", { max: 200 }),
];

export const OPERATIONS = [
    op("health", "GET", "/api/health", "Server health and version", "public", [], "Health"),
    op(
        "listWorkspaces",
        "GET",
        "/api/workspaces",
        "List workspaces (local CLI only: one server may host several clients)",
        "operator",
        [],
        "WorkspaceList",
    ),
    op(
        "createWorkspace",
        "POST",
        "/api/workspaces",
        "Create a workspace (local CLI only)",
        "operator",
        [
            b("slug", "string", "Lower-case letters, digits and hyphens", { ...req, max: 40 }),
            b("name", "string", "Display name", { ...req, max: 80 }),
            b("admin", "string", "Email address of its first admin", { max: 254 }),
        ],
        "WorkspaceResult",
    ),
    op("getWorkspace", "GET", W, "A workspace and who is asking", "public", [WS], "WorkspaceView"),
    op(
        "updateWorkspace",
        "PATCH",
        W,
        "Rename a workspace",
        "admin",
        [WS, b("name", "string", "Display name", { ...req, max: 80 })],
        "WorkspaceResult",
    ),
    op(
        "updateProfile",
        "PATCH",
        `${W}/me`,
        "Change your name, or whether status emails reach you",
        "user",
        [
            WS,
            b("name", "string", "The name shown with your posts and comments", { max: 100 }),
            b(
                "emailUpdates",
                "boolean",
                "Email me when ideas I voted for change status or the team replies",
            ),
        ],
        "Profile",
    ),
    op(
        "listBoards",
        "GET",
        `${W}/boards`,
        "Boards the caller can see",
        "public",
        [WS],
        "BoardList",
    ),
    op(
        "createBoard",
        "POST",
        `${W}/boards`,
        "Create a board",
        "admin",
        [
            WS,
            b("slug", "string", "Lower-case letters, digits and hyphens", { ...req, max: 40 }),
            b("name", "string", "Display name", { ...req, max: 80 }),
            b("description", "string", "Shown at the top of the board", { max: 500 }),
            b("private", "boolean", "Only admins and members can see a private board"),
        ],
        "BoardResult",
    ),
    op(
        "updateBoard",
        "PATCH",
        `${W}/boards/{board}`,
        "Change a board",
        "admin",
        [
            WS,
            p("board", "string", "Board slug", { max: 40 }),
            b("name", "string", "Display name", { max: 80 }),
            b("description", "string", "Shown at the top of the board", { max: 500 }),
            b("private", "boolean", "Only admins and members can see a private board"),
        ],
        "BoardResult",
    ),
    op(
        "listPosts",
        "GET",
        `${W}/posts`,
        "List and search posts",
        "public",
        [
            WS,
            BOARD,
            q(
                "sort",
                "string",
                "top (most votes), new, or trending (most votes in the last 7 days)",
                {
                    enum: ["top", "new", "trending"],
                },
            ),
            ...POST_FILTERS,
            q("limit", "integer", "At most this many (default 50, at most 100)", {
                min: 1,
                max: 100,
            }),
            q("offset", "integer", "Skip this many", { min: 0, max: 1_000_000 }),
        ],
        "PostList",
    ),
    op(
        "createPost",
        "POST",
        `${W}/posts`,
        "Post an idea (the author's vote comes with it)",
        "user",
        [
            WS,
            b("board", "string", "Board slug", { ...req, max: 40 }),
            b("title", "string", "3 to 150 characters", { ...req, max: 150 }),
            b("body", "string", "Description in Markdown", { max: 10_000 }),
        ],
        "PostResult",
    ),
    op(
        "exportPosts",
        "GET",
        `${W}/posts/export`,
        "Posts that match the filters, most votes first, as CSV (at most 50,000)",
        "admin",
        [WS, BOARD, ...POST_FILTERS],
        "Csv",
        { secret: true },
    ),
    op(
        "getPost",
        "GET",
        `${W}/posts/{post}`,
        "A post with its comments",
        "public",
        [WS, POST],
        "PostDetail",
    ),
    op(
        "updatePost",
        "PATCH",
        `${W}/posts/{post}`,
        "Edit a post (title and body: its author or an admin; status, board and tags: admins)",
        "user",
        [
            WS,
            POST,
            b("title", "string", "3 to 150 characters", { max: 150 }),
            b("body", "string", "Description in Markdown", { max: 10_000 }),
            b(
                "status",
                "string",
                "New status; voters hear about planned, in progress and done once",
                {
                    enum: STATUS_ENUM,
                },
            ),
            b("board", "string", "Move to this board", { max: 40 }),
            b("tags", "string[]", "Replace the tags (created if new)"),
        ],
        "PostResult",
    ),
    op(
        "deletePost",
        "DELETE",
        `${W}/posts/{post}`,
        "Delete a post",
        "admin",
        [WS, POST],
        "Deleted",
    ),
    op(
        "vote",
        "POST",
        `${W}/posts/{post}/vote`,
        "Vote for a post (once)",
        "user",
        [WS, POST],
        "VoteResult",
    ),
    op(
        "unvote",
        "DELETE",
        `${W}/posts/{post}/vote`,
        "Take your vote back",
        "user",
        [WS, POST],
        "VoteResult",
    ),
    op(
        "listVoters",
        "GET",
        `${W}/posts/{post}/votes`,
        "Who voted, and who logged it",
        "admin",
        [WS, POST],
        "VoterList",
    ),
    op(
        "voteFor",
        "POST",
        `${W}/posts/{post}/votes`,
        "Log a vote for a customer by email address",
        "admin",
        [
            WS,
            POST,
            b("email", "string", "The customer's email address", { ...req, max: 254 }),
            b("name", "string", "The customer's name", { max: 100 }),
        ],
        "VoteForResult",
    ),
    op(
        "addComment",
        "POST",
        `${W}/posts/{post}/comments`,
        "Comment on a post",
        "user",
        [
            WS,
            POST,
            b("body", "string", "Markdown", { ...req, max: 5_000 }),
            b("internal", "boolean", "An internal note, seen only by admins and members"),
            b("emailVoters", "boolean", "Admins: email this reply to the post's voters"),
        ],
        "CommentResult",
    ),
    op(
        "deleteComment",
        "DELETE",
        `${W}/comments/{comment}`,
        "Delete a comment (its author or an admin)",
        "user",
        [WS, p("comment", "integer", "Comment ID", { min: 1 })],
        "Deleted",
    ),
    op(
        "mergePost",
        "POST",
        `${W}/posts/{post}/merge`,
        "Merge a duplicate into another post: votes, comments and tags move",
        "admin",
        [WS, POST, b("into", "integer", "The post to keep", { ...req, min: 1 })],
        "MergeResult",
    ),
    op(
        "listTags",
        "GET",
        `${W}/tags`,
        "Tags and how many visible posts have each",
        "public",
        [WS],
        "TagList",
    ),
    op(
        "createTag",
        "POST",
        `${W}/tags`,
        "Create a tag",
        "admin",
        [WS, b("name", "string", "1 to 40 characters", { ...req, max: 40 })],
        "TagResult",
    ),
    op(
        "deleteTag",
        "DELETE",
        `${W}/tags/{tag}`,
        "Delete a tag",
        "admin",
        [WS, p("tag", "string", "Tag name", { max: 40 })],
        "Deleted",
    ),
    op(
        "getRoadmap",
        "GET",
        `${W}/roadmap`,
        "Planned, in progress and recently done",
        "public",
        [WS, q("board", "string", "Only this board", { max: 40 })],
        "Roadmap",
    ),
    op(
        "listChangelog",
        "GET",
        `${W}/changelog`,
        "Published changelog entries, newest first",
        "public",
        [
            WS,
            q("drafts", "boolean", "Admins: include drafts"),
            q("limit", "integer", "At most this many (default 20, at most 100)", {
                min: 1,
                max: 100,
            }),
            q("offset", "integer", "Skip this many", { min: 0, max: 1_000_000 }),
        ],
        "ChangelogList",
    ),
    op(
        "createChangelogEntry",
        "POST",
        `${W}/changelog`,
        "Write a changelog entry",
        "admin",
        [
            WS,
            b("title", "string", "1 to 150 characters", { ...req, max: 150 }),
            b("body", "string", "Markdown", { max: 20_000 }),
            b("posts", "integer[]", "IDs of the posts it delivers"),
            b("publish", "boolean", "Publish now (default: a draft)"),
            b(
                "markDone",
                "boolean",
                "When published, move the linked posts to done (emails their voters)",
            ),
        ],
        "ChangelogResult",
    ),
    op(
        "getChangelogEntry",
        "GET",
        `${W}/changelog/{entry}`,
        "A changelog entry",
        "public",
        [WS, p("entry", "integer", "Entry ID", { min: 1 })],
        "ChangelogResult",
    ),
    op(
        "updateChangelogEntry",
        "PATCH",
        `${W}/changelog/{entry}`,
        "Change, publish or unpublish a changelog entry",
        "admin",
        [
            WS,
            p("entry", "integer", "Entry ID", { min: 1 }),
            b("title", "string", "1 to 150 characters", { max: 150 }),
            b("body", "string", "Markdown", { max: 20_000 }),
            b("posts", "integer[]", "Replace the linked posts"),
            b("publish", "boolean", "true publishes, false makes it a draft again"),
            b(
                "markDone",
                "boolean",
                "When published, move the linked posts to done (emails their voters)",
            ),
        ],
        "ChangelogResult",
    ),
    op(
        "deleteChangelogEntry",
        "DELETE",
        `${W}/changelog/{entry}`,
        "Delete a changelog entry",
        "admin",
        [WS, p("entry", "integer", "Entry ID", { min: 1 })],
        "Deleted",
    ),
    op("listMembers", "GET", `${W}/members`, "Admins and members", "admin", [WS], "MemberList"),
    op(
        "setMember",
        "POST",
        `${W}/members`,
        "Make someone an admin or member, by email address",
        "admin",
        [
            WS,
            b("email", "string", "Their email address; they sign in with a link sent there", {
                ...req,
                max: 254,
            }),
            b("role", "string", "admin manages everything; member sees private boards", {
                ...req,
                enum: ["admin", "member"],
            }),
            b("name", "string", "Their name", { max: 100 }),
        ],
        "MemberResult",
    ),
    op(
        "removeMember",
        "DELETE",
        `${W}/members/{user}`,
        "Take someone's role away (and their API tokens)",
        "admin",
        [WS, p("user", "integer", "User ID", { min: 1 })],
        "Removed",
    ),
    op(
        "requestMagicLink",
        "POST",
        `${W}/auth/magic-link`,
        "Email a one-time sign-in link",
        "public",
        [
            WS,
            b("email", "string", "Where to send the link", { ...req, max: 254 }),
            b("next", "string", "A path on this server to open after signing in", { max: 500 }),
        ],
        "Sent",
        { secret: true },
    ),
    op(
        "getIdentifySecret",
        "GET",
        `${W}/identify-secret`,
        "The secret your app signs identify tokens with",
        "admin",
        [WS],
        "Secret",
        { secret: true },
    ),
    op(
        "rotateIdentifySecret",
        "POST",
        `${W}/identify-secret`,
        "Replace the identify secret (old tokens stop working)",
        "admin",
        [WS],
        "Secret",
        { secret: true },
    ),
    op(
        "listApiTokens",
        "GET",
        `${W}/tokens`,
        "API tokens of this workspace",
        "admin",
        [WS],
        "TokenList",
        {
            secret: true,
        },
    ),
    op(
        "createApiToken",
        "POST",
        `${W}/tokens`,
        "Create an API token; it is shown once",
        "admin",
        [
            WS,
            b("label", "string", "What it is for", { ...req, max: 80 }),
            b("email", "string", "Local CLI only: the admin who owns it", { max: 254 }),
        ],
        "TokenResult",
        { secret: true },
    ),
    op(
        "revokeApiToken",
        "DELETE",
        `${W}/tokens/{token}`,
        "Revoke an API token",
        "admin",
        [WS, p("token", "integer", "Token ID", { min: 1 })],
        "Removed",
        { secret: true },
    ),
];

export type OpName = (typeof OPERATIONS)[number]["name"];

export const BY_NAME = new Map<string, Operation>(OPERATIONS.map((o) => [o.name, o]));

/** Operations that change something run as dry runs on request (`dryRun`). */
export const isChange = (o: Operation) => o.method !== "GET";
