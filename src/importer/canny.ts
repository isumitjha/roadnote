import { type Ctx, emailUser, NOTIFY, type Status, type WorkspaceRow } from "../core/context.ts";
import { cleanLine, cleanText, clip, normalizeEmail, printable, slugify } from "../text.ts";
import { parseCsv } from "./csv.ts";

// Imports from Canny, through its documented API or from its CSV export. Only these fixed
// endpoints on canny.io are ever requested: nothing in the data decides where a request goes,
// redirects are refused, and image or avatar URLs in the data are never fetched. The API key is
// used for the requests and never stored, logged or written into an error.

const API = "https://canny.io/api/";

export interface CannyUser {
    id: string;
    email?: string | null;
    name?: string | null;
    /** Your app's ID for the person, when Canny's own identify (SSO) was used. */
    userID?: string | null;
}

export interface CannyExport {
    boards: { id: string; name: string; isPrivate?: boolean; privateComments?: boolean }[];
    categories: { id: string; name: string }[];
    tags: { id: string; name: string }[];
    posts: {
        id: string;
        board: { id: string };
        author?: CannyUser | null;
        title: string;
        details?: string | null;
        status?: string | null;
        created?: string | null;
        statusChangedAt?: string | null;
        score?: number | null;
        category?: { id: string; name: string } | null;
        tags?: { id: string; name: string }[] | null;
    }[];
    comments: {
        id: string;
        post: { id: string };
        board?: { id: string } | null;
        author?: CannyUser | null;
        value?: string | null;
        internal?: boolean | null;
        private?: boolean | null;
        created?: string | null;
    }[];
    votes: {
        id: string;
        post: { id: string };
        voter?: CannyUser | null;
        created?: string | null;
    }[];
    entries: {
        id: string;
        title: string;
        markdownDetails?: string | null;
        plaintextDetails?: string | null;
        status?: string | null;
        publishedAt?: string | null;
        created?: string | null;
        posts?: { id: string }[] | null;
    }[];
}

export class ImportError extends Error {}

export type FetchLike = (url: URL, init: RequestInit) => Promise<Response>;

interface FetchOptions {
    fetch?: FetchLike;
    log?: (line: string) => void;
    sleep?: (ms: number) => Promise<void>;
}

const MAX_RESPONSE = 50 * 1024 * 1024;

/** Reads everything the importer needs from Canny's API. Only reads: nothing in Canny changes. */
export async function fetchCanny(apiKey: string, o: FetchOptions = {}): Promise<CannyExport> {
    const doFetch = o.fetch ?? fetch;
    const log = o.log ?? (() => {});
    const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

    async function post(
        endpoint: string,
        params: Record<string, unknown>,
    ): Promise<Record<string, unknown>> {
        for (let attempt = 1; ; attempt++) {
            const res = await doFetch(new URL(endpoint, API), {
                method: "POST",
                headers: { "content-type": "application/json", accept: "application/json" },
                body: JSON.stringify({ apiKey, ...params }),
                redirect: "error",
                signal: AbortSignal.timeout(60_000),
            });
            const text = await res.text();
            if (text.length > MAX_RESPONSE)
                throw new ImportError(`Canny's answer to ${endpoint} is too large`);
            if (res.status === 429 && attempt <= 5) {
                const wait = Math.min(
                    60,
                    Math.max(1, Number(res.headers.get("retry-after")) || 2 ** attempt),
                );
                log(`Canny asked us to slow down; waiting ${wait} s`);
                await sleep(wait * 1000);
                continue;
            }
            let data: unknown;
            try {
                data = JSON.parse(text);
            } catch {
                data = null;
            }
            if (!res.ok) {
                const reason =
                    typeof (data as { error?: unknown } | null)?.error === "string"
                        ? (data as { error: string }).error
                        : res.statusText;
                throw new ImportError(
                    `Canny answered HTTP ${res.status} to ${endpoint}: ${clip(printable(reason), 200)}`,
                );
            }
            if (typeof data !== "object" || data === null)
                throw new ImportError(`Canny's answer to ${endpoint} is not JSON`);
            return data as Record<string, unknown>;
        }
    }

    const array = (data: Record<string, unknown>, key: string, endpoint: string): unknown[] => {
        const v = data[key];
        if (!Array.isArray(v))
            throw new ImportError(`Canny's answer to ${endpoint} has no ${key} list`);
        return v;
    };

    /** v1 lists: limit and skip, until hasMore is false. */
    async function bySkip(
        endpoint: string,
        key: string,
        params: Record<string, unknown>,
        limit: number,
        maxSkip = Number.POSITIVE_INFINITY,
    ) {
        const items: unknown[] = [];
        for (let skip = 0; ; ) {
            const data = await post(endpoint, { ...params, limit, skip });
            const page = array(data, key, endpoint);
            items.push(...page);
            if (data.hasMore !== true || page.length === 0) break;
            skip += page.length;
            if (skip > maxSkip) {
                log(
                    `warning: Canny's ${endpoint} stops paging at ${maxSkip}; later items were not read`,
                );
                break;
            }
        }
        return items;
    }

    /** v2 lists: a cursor, until hasNextPage is false. */
    async function byCursor(endpoint: string, params: Record<string, unknown>) {
        const items: unknown[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < 100_000; page++) {
            const data = await post(endpoint, {
                ...params,
                limit: 100,
                ...(cursor ? { cursor } : {}),
            });
            items.push(...array(data, "items", endpoint));
            cursor = typeof data.cursor === "string" ? data.cursor : null;
            if (data.hasNextPage !== true || cursor === null) break;
        }
        return items;
    }

    const out: CannyExport = {
        boards: [],
        categories: [],
        tags: [],
        posts: [],
        comments: [],
        votes: [],
        entries: [],
    };
    out.boards = array(
        await post("v1/boards/list", {}),
        "boards",
        "v1/boards/list",
    ) as CannyExport["boards"];
    log(`${out.boards.length} boards`);
    for (const board of out.boards) {
        const boardID = board.id;
        out.categories.push(
            ...((await bySkip(
                "v1/categories/list",
                "categories",
                { boardID },
                1000,
            )) as CannyExport["categories"]),
        );
        out.tags.push(
            ...((await bySkip("v1/tags/list", "tags", { boardID }, 100)) as CannyExport["tags"]),
        );
        const posts = (await bySkip(
            "v1/posts/list",
            "posts",
            { boardID },
            100,
        )) as CannyExport["posts"];
        out.posts.push(...posts);
        out.comments.push(
            ...((await byCursor("v2/comments/list", { boardID })) as CannyExport["comments"]),
        );
        out.votes.push(...((await byCursor("v2/votes/list", { boardID })) as CannyExport["votes"]));
        log(`${board.name}: ${posts.length} posts`);
    }
    out.entries = (await bySkip(
        "v1/entries/list",
        "entries",
        {},
        1000,
        1000,
    )) as CannyExport["entries"];
    log(`${out.entries.length} changelog entries`);
    return out;
}

const STATUS_MAP: Record<string, Status> = {
    open: "open",
    "under review": "open",
    planned: "planned",
    "in progress": "in_progress",
    complete: "done",
    closed: "closed",
};

export interface ImportReport {
    boards: number;
    tags: number;
    users: number;
    posts: number;
    comments: number;
    votes: number;
    entries: number;
    /** Records already imported by an earlier run. */
    existing: number;
    skipped: string[];
    customStatuses: string[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const idOf = (v: unknown): string | null =>
    isObject(v) && (typeof v.id === "string" || typeof v.id === "number") ? String(v.id) : null;

function time(value: unknown, fallback: number): number {
    const t = typeof value === "string" ? Date.parse(value) : Number.NaN;
    return Number.isFinite(t) ? t : fallback;
}

/**
 * Writes an export into a workspace. Records imported before (by Canny ID) are left alone, so
 * running it again only adds what is new. Nobody is emailed and nobody gets a role. Run it
 * inside `db.tx` to keep the result, or `db.rollback` for a dry run.
 */
export function importExport(
    ctx: Ctx,
    ws: WorkspaceRow,
    data: CannyExport,
    source = "canny",
): ImportReport {
    const r: ImportReport = {
        boards: 0,
        tags: 0,
        users: 0,
        posts: 0,
        comments: 0,
        votes: 0,
        entries: 0,
        existing: 0,
        skipped: [],
        customStatuses: [],
    };
    const now = ctx.now();
    const db = ctx.db;
    const mapped = (kind: string, id: string) =>
        db.get<{ local_id: number }>(
            "SELECT local_id FROM import_map WHERE workspace_id = $w AND source = $s AND kind = $k AND external_id = $x",
            { w: ws.id, s: source, k: kind, x: id },
        )?.local_id ?? null;
    const remember = (kind: string, id: string, local: number) =>
        db.run(
            "INSERT INTO import_map (workspace_id, source, kind, external_id, local_id) VALUES ($w, $s, $k, $x, $l)",
            {
                w: ws.id,
                s: source,
                k: kind,
                x: id,
                l: local,
            },
        );
    const skip = (what: string) => {
        if (r.skipped.length < 200) r.skipped.push(what);
    };

    const privateComments = new Set<string>();
    for (const b of data.boards) {
        const id = idOf(b);
        if (id === null || typeof b.name !== "string") {
            skip("a board without an ID or name");
            continue;
        }
        if (b.privateComments === true) privateComments.add(id);
        if (mapped("board", id) !== null) {
            r.existing++;
            continue;
        }
        const name = clip(cleanLine(b.name), 80) || "Imported";
        let slug = slugify(name);
        for (
            let n = 2;
            db.get("SELECT 1 FROM boards WHERE workspace_id = $w AND slug = $s", {
                w: ws.id,
                s: slug,
            });
            n++
        ) {
            slug = `${slugify(name).slice(0, 36)}-${n}`;
        }
        const { id: local } = db.run(
            "INSERT INTO boards (workspace_id, slug, name, private, created_at) VALUES ($w, $s, $n, $p, $now)",
            { w: ws.id, s: slug, n: name, p: b.isPrivate === true ? 1 : 0, now },
        );
        remember("board", id, local);
        r.boards++;
    }

    const tagId = (t: unknown): number | null => {
        if (!isObject(t) || typeof t.name !== "string") return null;
        const name = clip(cleanLine(t.name), 40);
        if (name === "") return null;
        const created = db.run("INSERT OR IGNORE INTO tags (workspace_id, name) VALUES ($w, $n)", {
            w: ws.id,
            n: name,
        });
        r.tags += created.changes;
        return (
            db.get<{ id: number }>("SELECT id FROM tags WHERE workspace_id = $w AND name = $n", {
                w: ws.id,
                n: name,
            })?.id ?? null
        );
    };
    for (const t of [...data.categories, ...data.tags]) tagId(t);

    const userId = (u: unknown): number | null => {
        const id = idOf(u);
        if (id === null || !isObject(u)) return null;
        const known = mapped("user", id);
        if (known !== null) return known;
        const name = typeof u.name === "string" ? clip(cleanLine(u.name), 100) || null : null;
        const email = typeof u.email === "string" ? normalizeEmail(u.email) : null;
        let local: number;
        if (typeof u.userID === "string" && u.userID !== "") {
            // Canny's identify ID is your app's user ID: the same people sign in through
            // roadnote's identify and find their votes.
            const sub = u.userID.slice(0, 200);
            const found = db.get<{ id: number }>(
                "SELECT id FROM users WHERE workspace_id = $w AND kind = 'identified' AND external_id = $x",
                { w: ws.id, x: sub },
            );
            local =
                found?.id ??
                db.run(
                    "INSERT INTO users (workspace_id, kind, external_id, email, name, created_at) VALUES ($w, 'identified', $x, $e, $n, $now)",
                    {
                        w: ws.id,
                        x: sub,
                        e: email,
                        n: name,
                        now,
                    },
                ).id;
        } else if (email !== null) {
            local = emailUser(ctx, ws.id, email, name).id;
        } else {
            local = db.run(
                "INSERT INTO users (workspace_id, kind, name, created_at) VALUES ($w, 'email', $n, $now)",
                {
                    w: ws.id,
                    n: name,
                    now,
                },
            ).id;
        }
        remember("user", id, local);
        r.users++;
        return local;
    };

    const imported: { local: number; score: number; status: Status }[] = [];
    for (const p of data.posts) {
        const id = idOf(p);
        const board = id === null ? null : mapped("board", idOf(p.board) ?? "");
        if (id === null || board === null || typeof p.title !== "string") {
            skip(`post ${id ?? "?"}: no board, ID or title`);
            continue;
        }
        if (mapped("post", id) !== null) {
            r.existing++;
            continue;
        }
        const raw = String(p.status ?? "open").toLowerCase();
        const status = STATUS_MAP[raw] ?? "open";
        if (!(raw in STATUS_MAP) && !r.customStatuses.includes(raw))
            r.customStatuses.push(clip(printable(raw), 40));
        const created = time(p.created, now);
        const cleaned = clip(cleanLine(p.title), 150);
        const title = cleaned.length >= 3 ? cleaned : `${cleaned} (imported)`.trim();
        const { id: local } = db.run(
            `INSERT INTO posts (workspace_id, board_id, author_id, title, body, status, created_at, updated_at, status_changed_at)
             VALUES ($w, $b, $a, $t, $body, $s, $c, $c, $sc)`,
            {
                w: ws.id,
                b: board,
                a: userId(p.author),
                t: title,
                body: clip(cleanText(String(p.details ?? "")), 10_000),
                s: status,
                c: created,
                sc: time(p.statusChangedAt, created),
            },
        );
        remember("post", id, local);
        for (const t of [p.category, ...(Array.isArray(p.tags) ? p.tags : [])]) {
            const tag = tagId(t);
            if (tag !== null)
                db.run("INSERT OR IGNORE INTO post_tags (post_id, tag_id) VALUES ($p, $t)", {
                    p: local,
                    t: tag,
                });
        }
        imported.push({
            local,
            score: Number.isSafeInteger(p.score) ? (p.score as number) : 0,
            status,
        });
        r.posts++;
    }

    for (const c of data.comments) {
        const id = idOf(c);
        const post = id === null ? null : mapped("post", idOf(c.post) ?? "");
        const body = clip(cleanText(String(c.value ?? "")), 5_000);
        if (id === null || post === null || body === "") {
            skip(`comment ${id ?? "?"}: no post or text`);
            continue;
        }
        if (mapped("comment", id) !== null) {
            r.existing++;
            continue;
        }
        // Anything Canny kept from the public stays internal here.
        const internal =
            c.internal === true || c.private === true || privateComments.has(idOf(c.board) ?? "");
        const { id: local } = db.run(
            "INSERT INTO comments (post_id, author_id, body, internal, created_at) VALUES ($p, $a, $b, $i, $c)",
            { p: post, a: userId(c.author), b: body, i: internal ? 1 : 0, c: time(c.created, now) },
        );
        remember("comment", id, local);
        r.comments++;
    }

    for (const v of data.votes) {
        const id = idOf(v);
        const post = id === null ? null : mapped("post", idOf(v.post) ?? "");
        const voter = post === null ? null : userId(v.voter);
        if (id === null || post === null || voter === null) {
            skip(`vote ${id ?? "?"}: no post or voter`);
            continue;
        }
        if (mapped("vote", id) !== null) {
            r.existing++;
            continue;
        }
        const added = db.run(
            "INSERT OR IGNORE INTO votes (post_id, user_id, created_at) VALUES ($p, $u, $c)",
            {
                p: post,
                u: voter,
                c: time(v.created, now),
            },
        );
        remember("vote", id, post);
        r.votes += added.changes;
    }

    for (const p of imported) {
        // Votes Canny counted but whose voters we couldn't read stay in the total, unnamed.
        db.run(
            "UPDATE posts SET legacy_votes = MAX(0, $score - (SELECT COUNT(*) FROM votes WHERE post_id = $p)) WHERE id = $p",
            { p: p.local, score: p.score },
        );
        // Voters already heard about the status the post has in Canny.
        if (NOTIFY.has(p.status)) {
            db.run(
                "INSERT OR IGNORE INTO notifications (post_id, user_id, status, created_at) SELECT post_id, user_id, $s, $now FROM votes WHERE post_id = $p",
                { p: p.local, s: p.status, now },
            );
        }
    }

    for (const e of data.entries) {
        const id = idOf(e);
        if (id === null || typeof e.title !== "string") {
            skip("a changelog entry without an ID or title");
            continue;
        }
        if (mapped("entry", id) !== null) {
            r.existing++;
            continue;
        }
        const created = time(e.created, now);
        const published = e.status === "published" ? time(e.publishedAt, created) : null;
        const { id: local } = db.run(
            `INSERT INTO changelog (workspace_id, title, body, published_at, created_at, updated_at)
             VALUES ($w, $t, $b, $p, $c, $c)`,
            {
                w: ws.id,
                t: clip(cleanLine(e.title), 150) || "Update",
                b: clip(cleanText(String(e.markdownDetails ?? e.plaintextDetails ?? "")), 20_000),
                p: published,
                c: created,
            },
        );
        for (const linked of Array.isArray(e.posts) ? e.posts : []) {
            const post = mapped("post", idOf(linked) ?? "");
            if (post !== null)
                db.run(
                    "INSERT OR IGNORE INTO changelog_posts (entry_id, post_id) VALUES ($e, $p)",
                    { e: local, p: post },
                );
        }
        remember("entry", id, local);
        r.entries++;
    }
    return r;
}

const COLUMNS: Record<string, string> = {
    posttitle: "title",
    title: "title",
    postdetail: "details",
    postdetails: "details",
    details: "details",
    description: "details",
    scoretotalvotes: "score",
    score: "score",
    votes: "score",
    datecreated: "created",
    createdat: "created",
    created: "created",
    poststatus: "status",
    status: "status",
    posturl: "url",
    url: "url",
    tags: "tags",
    category: "category",
    postauthor: "author",
    author: "author",
    board: "board",
};

/**
 * Canny's CSV export of posts, as an export the importer understands. The file names votes only
 * as a count, so they are kept as unnamed votes; comments and changelog entries need the API.
 */
export function parseCannyCsv(text: string, defaultBoard: string): CannyExport {
    const rows = parseCsv(text);
    const header = rows.shift();
    if (header === undefined) throw new ImportError("the CSV file is empty");
    const columns = header.map((h) => COLUMNS[h.toLowerCase().replace(/[^a-z0-9]/g, "")] ?? null);
    if (!columns.includes("title"))
        throw new ImportError('the CSV file has no "Post Title" column');
    const out: CannyExport = {
        boards: [],
        categories: [],
        tags: [],
        posts: [],
        comments: [],
        votes: [],
        entries: [],
    };
    const boards = new Map<string, string>();
    for (const [n, row] of rows.entries()) {
        const f: Record<string, string> = {};
        columns.forEach((name, i) => {
            if (name !== null) f[name] = (row[i] ?? "").trim();
        });
        const boardName = f.board || defaultBoard;
        if (!boards.has(boardName)) {
            boards.set(boardName, `csv-board:${boardName}`);
            out.boards.push({ id: `csv-board:${boardName}`, name: boardName });
        }
        const tags = (f.tags ?? "")
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean);
        out.posts.push({
            id: f.url || `csv-row:${f.title}:${f.created ?? n}`,
            board: { id: boards.get(boardName) as string },
            author: f.author ? { id: `csv-author:${f.author}`, name: f.author } : null,
            title: f.title ?? "",
            details: f.details ?? "",
            status: f.status ?? "open",
            created: f.created ?? null,
            score: Number.parseInt(f.score ?? "0", 10) || 0,
            category: f.category ? { id: `csv-tag:${f.category}`, name: f.category } : null,
            tags: tags.map((t) => ({ id: `csv-tag:${t}`, name: t })),
        });
    }
    return out;
}

/** The key, from the environment only: never a command-line argument, which others can see. */
export function cannyKey(env: Record<string, string | undefined>): string {
    const key = env.CANNY_API_KEY?.trim();
    if (!key)
        throw new ImportError(
            "set CANNY_API_KEY to your Canny API key (Settings, API) and run again",
        );
    return key;
}
