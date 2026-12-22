import { csv } from "../csv.ts";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { enqueue } from "../mail.ts";
import { SLUG } from "../text.ts";
import {
    type Ctx,
    displayName,
    email,
    emailUser,
    isAdmin,
    iso,
    isStaff,
    limit,
    line,
    livePost,
    NOTIFY,
    type P,
    type PostRow,
    requireAdmin,
    requireUser,
    STATUS_LABELS,
    type Status,
    text,
    type Viewer,
    VOTEABLE,
    visibleBoard,
    visiblePost,
    workspaceUrl,
} from "./context.ts";

const DAY = 86_400_000;
export const TRENDING_DAYS = 7;

// --- boards ---------------------------------------------------------------------------------

function boardJson(b: {
    slug: string;
    name: string;
    description: string;
    private: number;
    posts?: number;
}) {
    return {
        slug: b.slug,
        name: b.name,
        description: b.description,
        private: b.private === 1,
        posts: b.posts ?? 0,
    };
}

export function listBoards(ctx: Ctx, v: Viewer) {
    const rows = ctx.db.all<{
        slug: string;
        name: string;
        description: string;
        private: number;
        posts: number;
    }>(
        `SELECT b.slug, b.name, b.description, b.private,
                (SELECT COUNT(*) FROM posts p WHERE p.board_id = b.id AND p.merged_into IS NULL
                   AND p.status IN ('open', 'planned', 'in_progress')) AS posts
         FROM boards b WHERE b.workspace_id = $w AND (b.private = 0 OR $staff)
         ORDER BY b.created_at, b.id`,
        { w: v.workspace.id, staff: isStaff(v) ? 1 : 0 },
    );
    return { boards: rows.map(boardJson) };
}

export function createBoard(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const slug = String(p.slug);
    if (!SLUG.test(slug))
        throw badRequest("slug must be 1 to 40 lower-case letters, digits or hyphens");
    const name = line(p.name, "name", 1, 80);
    const description = text(p.description, "description", 500);
    const exists = ctx.db.get("SELECT 1 FROM boards WHERE workspace_id = $w AND slug = $s", {
        w: v.workspace.id,
        s: slug,
    });
    if (exists) throw conflict(`a board called ${slug} already exists`);
    ctx.db.run(
        `INSERT INTO boards (workspace_id, slug, name, description, private, created_at)
         VALUES ($w, $s, $n, $d, $priv, $now)`,
        {
            w: v.workspace.id,
            s: slug,
            n: name,
            d: description,
            priv: p.private === true ? 1 : 0,
            now: ctx.now(),
        },
    );
    return { board: boardJson({ slug, name, description, private: p.private === true ? 1 : 0 }) };
}

export function updateBoard(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const b = visibleBoard(ctx, v, p.board);
    const name = p.name === undefined ? b.name : line(p.name, "name", 1, 80);
    const description =
        p.description === undefined ? b.description : text(p.description, "description", 500);
    const priv = p.private === undefined ? b.private : p.private === true ? 1 : 0;
    ctx.db.run("UPDATE boards SET name = $n, description = $d, private = $p WHERE id = $id", {
        id: b.id,
        n: name,
        d: description,
        p: priv,
    });
    return { board: boardJson({ slug: b.slug, name, description, private: priv }) };
}

// --- posts ----------------------------------------------------------------------------------

interface PostQueryRow {
    id: number;
    title: string;
    body: string;
    status: Status;
    created_at: number;
    updated_at: number;
    status_changed_at: number;
    merged_into: number | null;
    legacy_votes: number;
    author_id: number | null;
    author_name: string | null;
    board_slug: string;
    board_name: string;
    board_private: number;
    votes: number;
    recent: number;
    comments: number;
    voted: number;
    tags: string | null;
}

const POST_SELECT = `
SELECT p.id, p.title, p.body, p.status, p.created_at, p.updated_at, p.status_changed_at,
       p.merged_into, p.legacy_votes, p.author_id, u.name AS author_name,
       b.slug AS board_slug, b.name AS board_name, b.private AS board_private,
       (SELECT COUNT(*) FROM votes v WHERE v.post_id = p.id) + p.legacy_votes AS votes,
       (SELECT COUNT(*) FROM votes v WHERE v.post_id = p.id AND v.created_at > $since) AS recent,
       (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id AND (c.internal = 0 OR $staff)) AS comments,
       EXISTS (SELECT 1 FROM votes v WHERE v.post_id = p.id AND v.user_id = $me) AS voted,
       (SELECT group_concat(t.name, char(31)) FROM post_tags pt JOIN tags t ON t.id = pt.tag_id
         WHERE pt.post_id = p.id) AS tags
FROM posts p
JOIN boards b ON b.id = p.board_id
LEFT JOIN users u ON u.id = p.author_id
WHERE p.workspace_id = $w AND (b.private = 0 OR $staff)`;

function postParams(ctx: Ctx, v: Viewer) {
    return {
        w: v.workspace.id,
        staff: isStaff(v) ? 1 : 0,
        me: v.user?.id ?? -1,
        since: ctx.now() - TRENDING_DAYS * DAY,
    };
}

export type PostJson = ReturnType<typeof postJson>;

function postJson(ctx: Ctx, v: Viewer, r: PostQueryRow) {
    return {
        id: r.id,
        url: workspaceUrl(ctx, v.workspace, `/p/${r.id}`),
        board: { slug: r.board_slug, name: r.board_name, private: r.board_private === 1 },
        title: r.title,
        body: r.body,
        status: r.status,
        votes: r.votes,
        // Votes carried over from another tool without knowing who cast them.
        legacyVotes: r.legacy_votes,
        comments: r.comments,
        tags: (r.tags ?? "").split("\u001f").filter(Boolean).sort(),
        author: displayName(r.author_name),
        mine: v.user !== null && r.author_id === v.user.id,
        voted: r.voted === 1,
        mergedInto: r.merged_into,
        createdAt: iso(r.created_at),
        statusChangedAt: iso(r.status_changed_at),
    };
}

/** Words for a full-text search, each matched as a prefix: never raw FTS syntax from users. */
function ftsQuery(q: string): string | null {
    const words = q.match(/[\p{L}\p{N}]+/gu)?.slice(0, 8) ?? [];
    return words.length === 0 ? null : words.map((w) => `"${w}"*`).join(" ");
}

const ORDER: Record<string, string> = {
    top: "votes DESC, p.created_at DESC",
    new: "p.created_at DESC, p.id DESC",
    trending: "recent DESC, votes DESC, p.created_at DESC",
};

/** The SQL and parameters for listPosts' filters, or null when the search has no words. */
function postFilter(ctx: Ctx, v: Viewer, p: P) {
    const params: Record<string, string | number> = postParams(ctx, v);
    let where = " AND p.merged_into IS NULL";
    if (p.board !== undefined) {
        params.board = visibleBoard(ctx, v, p.board).id;
        where += " AND p.board_id = $board";
    }
    const status = (p.status as string | undefined) ?? "active";
    if (status === "active") where += " AND p.status IN ('open', 'planned', 'in_progress')";
    else if (status !== "all") {
        params.status = status;
        where += " AND p.status = $status";
    }
    if (p.tag !== undefined) {
        params.tag = String(p.tag);
        where += ` AND EXISTS (SELECT 1 FROM post_tags pt JOIN tags t ON t.id = pt.tag_id
                   WHERE pt.post_id = p.id AND t.name = $tag)`;
    }
    if (p.q !== undefined && String(p.q).trim() !== "") {
        const match = ftsQuery(String(p.q));
        if (match === null) return null;
        params.q = match;
        where += " AND p.id IN (SELECT rowid FROM posts_fts WHERE posts_fts MATCH $q)";
    }
    return { where, params };
}

export function listPosts(ctx: Ctx, v: Viewer, p: P) {
    const filter = postFilter(ctx, v, p);
    if (filter === null) return { posts: [], hasMore: false };
    const { where, params } = filter;
    const max = Math.min(Number(p.limit ?? 50), 100);
    params.limit = max + 1;
    params.offset = Number(p.offset ?? 0);
    const order = ORDER[(p.sort as string | undefined) ?? "top"] as string;
    const rows = ctx.db.all<PostQueryRow>(
        `${POST_SELECT}${where} ORDER BY ${order} LIMIT $limit OFFSET $offset`,
        params,
    );
    return {
        posts: rows.slice(0, max).map((r) => postJson(ctx, v, r)),
        hasMore: rows.length > max,
    };
}

/** Posts that match listPosts' filters, most votes first, as CSV (at most 50,000 rows). */
export function exportPosts(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const filter = postFilter(ctx, v, p);
    const rows =
        filter === null
            ? []
            : ctx.db.all<PostQueryRow>(
                  `${POST_SELECT}${filter.where} ORDER BY ${ORDER.top} LIMIT 50000`,
                  filter.params,
              );
    return {
        csv: csv(
            [
                "id",
                "board",
                "title",
                "status",
                "votes",
                "imported_votes",
                "comments",
                "tags",
                "author",
                "created_at",
                "status_changed_at",
                "url",
                "description",
            ],
            rows.map((r) => {
                const j = postJson(ctx, v, r);
                return [
                    j.id,
                    j.board.name,
                    j.title,
                    j.status,
                    j.votes,
                    j.legacyVotes,
                    j.comments,
                    j.tags.join(", "),
                    j.author,
                    j.createdAt,
                    j.statusChangedAt,
                    j.url,
                    j.body,
                ];
            }),
        ),
    };
}

function loadPost(ctx: Ctx, v: Viewer, id: number) {
    const row = ctx.db.get<PostQueryRow>(`${POST_SELECT} AND p.id = $id`, {
        ...postParams(ctx, v),
        id,
    });
    if (row === undefined) throw notFound("no such post");
    return postJson(ctx, v, row);
}

function canSeePost(ctx: Ctx, v: Viewer, id: number): boolean {
    try {
        visiblePost(ctx, v, id);
        return true;
    } catch (err) {
        if (err instanceof ApiError) return false;
        throw err;
    }
}

export function createPost(ctx: Ctx, v: Viewer, p: P) {
    const user = requireUser(v);
    const board = visibleBoard(ctx, v, p.board);
    const title = line(p.title, "title", 3, 150);
    const body = text(p.body, "body", 10_000);
    limit(ctx, v, "postUser", "postIp");
    const now = ctx.now();
    const { id } = ctx.db.run(
        `INSERT INTO posts (workspace_id, board_id, author_id, title, body, created_at, updated_at, status_changed_at)
         VALUES ($w, $b, $u, $t, $body, $now, $now, $now)`,
        { w: v.workspace.id, b: board.id, u: user.id, t: title, body, now },
    );
    // Whoever asks for something wants it: their vote comes with the post.
    ctx.db.run("INSERT INTO votes (post_id, user_id, created_at) VALUES ($p, $u, $now)", {
        p: id,
        u: user.id,
        now,
    });
    return { post: loadPost(ctx, v, id) };
}

interface CommentRow {
    id: number;
    body: string;
    internal: number;
    created_at: number;
    author_id: number | null;
    author_name: string | null;
    author_role: string | null;
}

export function getPost(ctx: Ctx, v: Viewer, p: P) {
    const row = visiblePost(ctx, v, p.post);
    const post = loadPost(ctx, v, row.id);
    // Merged into a post on a private board: say nothing about where it went.
    if (post.mergedInto !== null && !canSeePost(ctx, v, post.mergedInto)) post.mergedInto = null;
    const comments = ctx.db.all<CommentRow>(
        `SELECT c.id, c.body, c.internal, c.created_at, c.author_id, u.name AS author_name, u.role AS author_role
         FROM comments c LEFT JOIN users u ON u.id = c.author_id
         WHERE c.post_id = $p AND (c.internal = 0 OR $staff)
         ORDER BY c.created_at, c.id`,
        { p: row.id, staff: isStaff(v) ? 1 : 0 },
    );
    return {
        post,
        comments: comments.map((c) => ({
            id: c.id,
            body: c.body,
            internal: c.internal === 1,
            author: displayName(c.author_name),
            team: c.author_role !== null,
            mine: v.user !== null && c.author_id === v.user.id,
            createdAt: iso(c.created_at),
        })),
    };
}

export function updatePost(ctx: Ctx, v: Viewer, p: P) {
    const user = v.operator ? null : requireUser(v);
    const post = livePost(ctx, v, p.post);
    const admin = isAdmin(v);
    if (!admin && (p.status !== undefined || p.board !== undefined || p.tags !== undefined)) {
        throw forbidden("only admins can change the status, board or tags");
    }
    if ((p.title !== undefined || p.body !== undefined) && !admin && post.author_id !== user?.id) {
        throw forbidden("only the author or an admin can edit a post");
    }
    const now = ctx.now();
    if (p.title !== undefined || p.body !== undefined) {
        ctx.db.run("UPDATE posts SET title = $t, body = $b, updated_at = $now WHERE id = $id", {
            id: post.id,
            t: p.title === undefined ? post.title : line(p.title, "title", 3, 150),
            b: p.body === undefined ? post.body : text(p.body, "body", 10_000),
            now,
        });
    }
    if (p.board !== undefined) {
        const board = visibleBoard(ctx, v, p.board);
        ctx.db.run("UPDATE posts SET board_id = $b, updated_at = $now WHERE id = $id", {
            id: post.id,
            b: board.id,
            now,
        });
    }
    if (p.tags !== undefined) setTags(ctx, v, post.id, p.tags as string[]);
    if (p.status !== undefined && p.status !== post.status)
        setStatus(ctx, v, post.id, p.status as Status);
    return { post: loadPost(ctx, v, post.id) };
}

/** A post's voters. Those who can no longer see it (it moved to a private board) are left out. */
function voters(ctx: Ctx, postId: number) {
    return ctx.db.all<{ id: number; email: string | null; email_opt_out: number }>(
        `SELECT u.id, u.email, u.email_opt_out FROM votes v JOIN users u ON u.id = v.user_id
         JOIN posts p ON p.id = v.post_id JOIN boards b ON b.id = p.board_id
         WHERE v.post_id = $p AND (b.private = 0 OR u.role IS NOT NULL) ORDER BY u.id`,
        { p: postId },
    );
}

function unsubscribeUrl(ctx: Ctx, v: Viewer, userId: number): string {
    return workspaceUrl(
        ctx,
        v.workspace,
        `/unsubscribe?u=${userId}&t=${ctx.auth.sign("unsubscribe", String(userId))}`,
    );
}

/**
 * Changes a post's status. Voters with an email address hear about it once per status, for
 * planned, in progress and done; moving a post back and forth never emails them twice.
 */
export function setStatus(ctx: Ctx, v: Viewer, postId: number, status: Status): number {
    const now = ctx.now();
    ctx.db.run(
        "UPDATE posts SET status = $s, status_changed_at = $now, updated_at = $now WHERE id = $id",
        {
            id: postId,
            s: status,
            now,
        },
    );
    if (!NOTIFY.has(status)) return 0;
    const post = ctx.db.get<{ title: string }>("SELECT title FROM posts WHERE id = $id", {
        id: postId,
    }) as {
        title: string;
    };
    let queued = 0;
    for (const voter of voters(ctx, postId)) {
        const fresh = ctx.db.run(
            "INSERT OR IGNORE INTO notifications (post_id, user_id, status, created_at) VALUES ($p, $u, $s, $now)",
            { p: postId, u: voter.id, s: status, now },
        );
        if (fresh.changes === 0 || voter.email === null || voter.email_opt_out === 1) continue;
        const unsubscribe = unsubscribeUrl(ctx, v, voter.id);
        const verb =
            status === "done"
                ? "has shipped"
                : status === "planned"
                  ? "is planned"
                  : "is in progress";
        enqueue(ctx, {
            to: voter.email,
            subject: `${STATUS_LABELS[status]}: ${post.title}`,
            text: [
                `"${post.title}" ${verb}.`,
                "",
                workspaceUrl(ctx, v.workspace, `/p/${postId}`),
                "",
                `You are getting this because you voted for this idea on ${v.workspace.name}.`,
                `Stop these emails: ${unsubscribe}`,
                "",
            ].join("\n"),
            unsubscribe,
        });
        queued++;
    }
    return queued;
}

function setTags(ctx: Ctx, v: Viewer, postId: number, names: string[]) {
    const clean = [...new Set(names.map((n) => line(n, "tag", 1, 40)))];
    if (clean.length > 20) throw badRequest("a post can have at most 20 tags");
    ctx.db.run("DELETE FROM post_tags WHERE post_id = $p", { p: postId });
    for (const name of clean) {
        ctx.db.run("INSERT OR IGNORE INTO tags (workspace_id, name) VALUES ($w, $n)", {
            w: v.workspace.id,
            n: name,
        });
        ctx.db.run(
            `INSERT OR IGNORE INTO post_tags (post_id, tag_id)
             SELECT $p, id FROM tags WHERE workspace_id = $w AND name = $n`,
            { p: postId, w: v.workspace.id, n: name },
        );
    }
}

export function deletePost(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const post = visiblePost(ctx, v, p.post);
    // Posts merged into this one have nothing left of their own; they go with it.
    ctx.db.run("DELETE FROM posts WHERE merged_into = $id", { id: post.id });
    ctx.db.run("DELETE FROM posts WHERE id = $id", { id: post.id });
    return { deleted: post.id };
}

// --- votes ----------------------------------------------------------------------------------

function voteCount(ctx: Ctx, postId: number): number {
    return (
        ctx.db.get<{ n: number }>(
            "SELECT (SELECT COUNT(*) FROM votes WHERE post_id = $p) + legacy_votes AS n FROM posts WHERE id = $p",
            { p: postId },
        )?.n ?? 0
    );
}

function voteable(ctx: Ctx, v: Viewer, id: unknown) {
    const post = livePost(ctx, v, id);
    if (!VOTEABLE.has(post.status))
        throw conflict(`posts that are ${STATUS_LABELS[post.status].toLowerCase()} take no votes`);
    return post;
}

/** One vote per person per post: voting again changes nothing. */
export function vote(ctx: Ctx, v: Viewer, p: P) {
    const user = requireUser(v);
    const post = voteable(ctx, v, p.post);
    limit(ctx, v, "voteUser", "voteIp");
    ctx.db.run("INSERT OR IGNORE INTO votes (post_id, user_id, created_at) VALUES ($p, $u, $now)", {
        p: post.id,
        u: user.id,
        now: ctx.now(),
    });
    return { voted: true, votes: voteCount(ctx, post.id) };
}

export function unvote(ctx: Ctx, v: Viewer, p: P) {
    const user = requireUser(v);
    const post = livePost(ctx, v, p.post);
    limit(ctx, v, "voteUser", "voteIp");
    ctx.db.run("DELETE FROM votes WHERE post_id = $p AND user_id = $u", { p: post.id, u: user.id });
    return { voted: false, votes: voteCount(ctx, post.id) };
}

export function listVoters(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const post = visiblePost(ctx, v, p.post);
    const rows = ctx.db.all<{
        id: number;
        name: string | null;
        email: string | null;
        kind: string;
        created_at: number;
        logged_by: string | null;
        logged: number;
    }>(
        `SELECT u.id, u.name, u.email, u.kind, v.created_at, COALESCE(l.name, l.email) AS logged_by,
                v.logged_by IS NOT NULL AS logged
         FROM votes v JOIN users u ON u.id = v.user_id LEFT JOIN users l ON l.id = v.logged_by
         WHERE v.post_id = $p ORDER BY v.created_at`,
        { p: post.id },
    );
    return {
        voters: rows.map((r) => ({
            userId: r.id,
            name: displayName(r.name),
            email: r.email,
            kind: r.kind,
            votedAt: iso(r.created_at),
            loggedBy: r.logged === 1 ? displayName(r.logged_by) : null,
        })),
        legacyVotes:
            ctx.db.get<{ n: number }>("SELECT legacy_votes AS n FROM posts WHERE id = $p", {
                p: post.id,
            })?.n ?? 0,
    };
}

/** An admin logs a vote for a customer, by email address: from a call, a ticket or a chat. */
export function voteFor(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const post = voteable(ctx, v, p.post);
    const name = p.name === undefined ? null : line(p.name, "name", 1, 100);
    const customer = emailUser(ctx, v.workspace.id, email(p.email), name);
    const r = ctx.db.run(
        "INSERT OR IGNORE INTO votes (post_id, user_id, created_at, logged_by) VALUES ($p, $u, $now, $by)",
        { p: post.id, u: customer.id, now: ctx.now(), by: v.user?.id ?? null },
    );
    return { added: r.changes === 1, votes: voteCount(ctx, post.id) };
}

// --- comments -------------------------------------------------------------------------------

export function addComment(ctx: Ctx, v: Viewer, p: P) {
    const user = v.operator ? null : requireUser(v);
    const post = livePost(ctx, v, p.post);
    const internal = p.internal === true;
    if (internal && !isStaff(v)) throw forbidden("only the team can write internal notes");
    const notify = p.emailVoters === true;
    if (notify && !isAdmin(v)) throw forbidden("only admins can email voters");
    if (notify && internal) throw badRequest("internal notes are never emailed");
    const body = text(p.body, "body", 5_000, 1);
    limit(ctx, v, "commentUser", "commentIp");
    const { id } = ctx.db.run(
        "INSERT INTO comments (post_id, author_id, body, internal, created_at) VALUES ($p, $u, $b, $i, $now)",
        { p: post.id, u: user?.id ?? null, b: body, i: internal ? 1 : 0, now: ctx.now() },
    );
    return {
        comment: { id, body, internal, author: displayName(user?.name), createdAt: iso(ctx.now()) },
        emailed: notify ? emailReply(ctx, v, post, id, body, user?.id ?? null) : 0,
    };
}

/** Emails a reply to the post's voters, except the person who wrote it. Returns how many. */
function emailReply(
    ctx: Ctx,
    v: Viewer,
    post: PostRow,
    commentId: number,
    body: string,
    writer: number | null,
): number {
    let queued = 0;
    for (const voter of voters(ctx, post.id)) {
        if (voter.id === writer || voter.email === null || voter.email_opt_out === 1) continue;
        const unsubscribe = unsubscribeUrl(ctx, v, voter.id);
        enqueue(ctx, {
            to: voter.email,
            subject: `Reply: ${post.title}`,
            text: [
                `${v.workspace.name} replied to "${post.title}":`,
                "",
                body,
                "",
                workspaceUrl(ctx, v.workspace, `/p/${post.id}#c${commentId}`),
                "",
                `You are getting this because you voted for this idea on ${v.workspace.name}.`,
                `Stop these emails: ${unsubscribe}`,
                "",
            ].join("\n"),
            unsubscribe,
        });
        queued++;
    }
    return queued;
}

export function deleteComment(ctx: Ctx, v: Viewer, p: P) {
    const c = ctx.db.get<{
        id: number;
        post_id: number;
        author_id: number | null;
        internal: number;
    }>(
        `SELECT c.id, c.post_id, c.author_id, c.internal FROM comments c JOIN posts p ON p.id = c.post_id
         WHERE c.id = $id AND p.workspace_id = $w`,
        { id: Number(p.comment), w: v.workspace.id },
    );
    if (c === undefined || (c.internal === 1 && !isStaff(v))) throw notFound("no such comment");
    visiblePost(ctx, v, c.post_id);
    if (!isAdmin(v) && (v.user === null || c.author_id !== v.user.id)) {
        throw forbidden("only the author or an admin can delete a comment");
    }
    ctx.db.run("DELETE FROM comments WHERE id = $id", { id: c.id });
    return { deleted: c.id };
}

// --- merging --------------------------------------------------------------------------------

/**
 * Merges a duplicate into another post: its votes (one per person), comments and tags move to
 * the target, and the duplicate becomes a pointer to it. Comments from a private board stay
 * internal when they move to a post on a public board.
 */
export function mergePost(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const source = livePost(ctx, v, p.post);
    const target = livePost(ctx, v, p.into);
    if (source.id === target.id) throw badRequest("a post can't be merged into itself");
    const votes = ctx.db.run(
        `INSERT OR IGNORE INTO votes (post_id, user_id, created_at, logged_by)
         SELECT $t, user_id, created_at, logged_by FROM votes WHERE post_id = $s`,
        { s: source.id, t: target.id },
    ).changes;
    ctx.db.run("DELETE FROM votes WHERE post_id = $s", { s: source.id });
    const hide = source.board_private === 1 && target.board_private === 0 ? 1 : 0;
    const comments = ctx.db.run(
        "UPDATE comments SET post_id = $t, internal = MAX(internal, $hide) WHERE post_id = $s",
        { s: source.id, t: target.id, hide },
    ).changes;
    ctx.db.run(
        "INSERT OR IGNORE INTO post_tags (post_id, tag_id) SELECT $t, tag_id FROM post_tags WHERE post_id = $s",
        {
            s: source.id,
            t: target.id,
        },
    );
    ctx.db.run(
        `INSERT OR IGNORE INTO changelog_posts (entry_id, post_id)
         SELECT entry_id, $t FROM changelog_posts WHERE post_id = $s`,
        { s: source.id, t: target.id },
    );
    ctx.db.run("DELETE FROM changelog_posts WHERE post_id = $s", { s: source.id });
    const now = ctx.now();
    ctx.db.run(
        "UPDATE posts SET legacy_votes = legacy_votes + (SELECT legacy_votes FROM posts WHERE id = $s) WHERE id = $t",
        {
            s: source.id,
            t: target.id,
        },
    );
    ctx.db.run("UPDATE posts SET merged_into = $t, updated_at = $now WHERE merged_into = $s", {
        s: source.id,
        t: target.id,
        now,
    });
    ctx.db.run(
        "UPDATE posts SET merged_into = $t, legacy_votes = 0, updated_at = $now WHERE id = $s",
        {
            s: source.id,
            t: target.id,
            now,
        },
    );
    return { post: loadPost(ctx, v, target.id), moved: { votes, comments } };
}

// --- tags and the roadmap -------------------------------------------------------------------

export function listTags(ctx: Ctx, v: Viewer) {
    const rows = ctx.db.all<{ name: string; posts: number }>(
        `SELECT t.name,
                (SELECT COUNT(*) FROM post_tags pt JOIN posts p ON p.id = pt.post_id
                   JOIN boards b ON b.id = p.board_id
                 WHERE pt.tag_id = t.id AND p.merged_into IS NULL AND (b.private = 0 OR $staff)) AS posts
         FROM tags t WHERE t.workspace_id = $w ORDER BY t.name`,
        { w: v.workspace.id, staff: isStaff(v) ? 1 : 0 },
    );
    // A tag used only on private posts would name something private.
    return { tags: isStaff(v) ? rows : rows.filter((t) => t.posts > 0) };
}

export function createTag(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const name = line(p.name, "name", 1, 40);
    const r = ctx.db.run("INSERT OR IGNORE INTO tags (workspace_id, name) VALUES ($w, $n)", {
        w: v.workspace.id,
        n: name,
    });
    if (r.changes === 0) throw conflict(`the tag ${name} already exists`);
    return { tag: { name, posts: 0 } };
}

export function deleteTag(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const r = ctx.db.run("DELETE FROM tags WHERE workspace_id = $w AND name = $n", {
        w: v.workspace.id,
        n: String(p.tag),
    });
    if (r.changes === 0) throw notFound("no such tag");
    return { deleted: String(p.tag) };
}

export function getRoadmap(ctx: Ctx, v: Viewer, p: P) {
    const board = p.board === undefined ? null : visibleBoard(ctx, v, p.board).id;
    const column = (status: Status, order: string) =>
        ctx.db
            .all<PostQueryRow>(
                `${POST_SELECT} AND p.merged_into IS NULL AND p.status = $status
                 AND ($board IS NULL OR p.board_id = $board) ORDER BY ${order} LIMIT 50`,
                { ...postParams(ctx, v), status, board },
            )
            .map((r) => postJson(ctx, v, r));
    return {
        planned: column("planned", "votes DESC, p.created_at DESC"),
        inProgress: column("in_progress", "votes DESC, p.created_at DESC"),
        done: column("done", "p.status_changed_at DESC"),
    };
}
