import { badRequest, notFound } from "../errors.ts";
import {
    type Ctx,
    isAdmin,
    iso,
    isStaff,
    line,
    type P,
    requireAdmin,
    type Status,
    text,
    type Viewer,
    workspaceUrl,
} from "./context.ts";
import { setStatus } from "./posts.ts";

interface EntryRow {
    id: number;
    title: string;
    body: string;
    published_at: number | null;
    created_at: number;
    updated_at: number;
}

function entryJson(ctx: Ctx, v: Viewer, e: EntryRow) {
    // Linked posts on private boards are only listed for the team.
    const posts = ctx.db.all<{ id: number; title: string; status: Status }>(
        `SELECT p.id, p.title, p.status FROM changelog_posts cp
         JOIN posts p ON p.id = cp.post_id JOIN boards b ON b.id = p.board_id
         WHERE cp.entry_id = $e AND (b.private = 0 OR $staff) ORDER BY p.id`,
        { e: e.id, staff: isStaff(v) ? 1 : 0 },
    );
    return {
        id: e.id,
        url: workspaceUrl(ctx, v.workspace, `/changelog/${e.id}`),
        title: e.title,
        body: e.body,
        published: e.published_at !== null,
        publishedAt: iso(e.published_at),
        createdAt: iso(e.created_at),
        updatedAt: iso(e.updated_at),
        posts: posts.map((p) => ({
            id: p.id,
            title: p.title,
            status: p.status,
            url: workspaceUrl(ctx, v.workspace, `/p/${p.id}`),
        })),
    };
}

function entry(ctx: Ctx, v: Viewer, id: unknown): EntryRow {
    const e = ctx.db.get<EntryRow>("SELECT * FROM changelog WHERE id = $id AND workspace_id = $w", {
        id: Number(id),
        w: v.workspace.id,
    });
    if (e === undefined || (e.published_at === null && !isAdmin(v))) {
        throw notFound("no such changelog entry");
    }
    return e;
}

export function listChangelog(ctx: Ctx, v: Viewer, p: P) {
    const drafts = p.drafts === true && isAdmin(v);
    const max = Math.min(Number(p.limit ?? 20), 100);
    const rows = ctx.db.all<EntryRow>(
        `SELECT * FROM changelog WHERE workspace_id = $w AND (published_at IS NOT NULL OR $drafts)
         ORDER BY published_at IS NOT NULL, published_at DESC, created_at DESC
         LIMIT $limit OFFSET $offset`,
        {
            w: v.workspace.id,
            drafts: drafts ? 1 : 0,
            limit: max + 1,
            offset: Number(p.offset ?? 0),
        },
    );
    return {
        entries: rows.slice(0, max).map((e) => entryJson(ctx, v, e)),
        hasMore: rows.length > max,
    };
}

export function getChangelogEntry(ctx: Ctx, v: Viewer, p: P) {
    return { entry: entryJson(ctx, v, entry(ctx, v, p.entry)) };
}

/** Links posts to an entry. The posts must be in this workspace and not merged away. */
function linkPosts(ctx: Ctx, v: Viewer, entryId: number, ids: number[]) {
    if (ids.length > 50) throw badRequest("an entry can link at most 50 posts");
    ctx.db.run("DELETE FROM changelog_posts WHERE entry_id = $e", { e: entryId });
    for (const id of new Set(ids)) {
        const post = ctx.db.get<{ merged_into: number | null }>(
            "SELECT merged_into FROM posts WHERE id = $id AND workspace_id = $w",
            { id, w: v.workspace.id },
        );
        if (post === undefined) throw badRequest(`post ${id} does not exist`);
        if (post.merged_into !== null) {
            throw badRequest(`post ${id} was merged into post ${post.merged_into}`);
        }
        ctx.db.run("INSERT INTO changelog_posts (entry_id, post_id) VALUES ($e, $p)", {
            e: entryId,
            p: id,
        });
    }
}

/** With markDone, publishing moves every linked post to done, which emails its voters once. */
function markLinkedDone(ctx: Ctx, v: Viewer, entryId: number) {
    const open = ctx.db.all<{ id: number }>(
        `SELECT p.id FROM changelog_posts cp JOIN posts p ON p.id = cp.post_id
         WHERE cp.entry_id = $e AND p.status != 'done'`,
        { e: entryId },
    );
    for (const p of open) setStatus(ctx, v, p.id, "done");
}

export function createChangelogEntry(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const title = line(p.title, "title", 1, 150);
    const body = text(p.body, "body", 20_000);
    const now = ctx.now();
    const publish = p.publish === true;
    const { id } = ctx.db.run(
        `INSERT INTO changelog (workspace_id, title, body, published_at, created_at, updated_at)
         VALUES ($w, $t, $b, $pub, $now, $now)`,
        { w: v.workspace.id, t: title, b: body, pub: publish ? now : null, now },
    );
    if (p.posts !== undefined) linkPosts(ctx, v, id, p.posts as number[]);
    if (publish && p.markDone === true) markLinkedDone(ctx, v, id);
    return { entry: entryJson(ctx, v, entry(ctx, v, id)) };
}

export function updateChangelogEntry(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const e = entry(ctx, v, p.entry);
    const now = ctx.now();
    const published =
        p.publish === undefined
            ? e.published_at
            : p.publish === true
              ? (e.published_at ?? now)
              : null;
    ctx.db.run(
        "UPDATE changelog SET title = $t, body = $b, published_at = $pub, updated_at = $now WHERE id = $id",
        {
            id: e.id,
            t: p.title === undefined ? e.title : line(p.title, "title", 1, 150),
            b: p.body === undefined ? e.body : text(p.body, "body", 20_000),
            pub: published,
            now,
        },
    );
    if (p.posts !== undefined) linkPosts(ctx, v, e.id, p.posts as number[]);
    if (published !== null && p.markDone === true) markLinkedDone(ctx, v, e.id);
    return { entry: entryJson(ctx, v, entry(ctx, v, e.id)) };
}

export function deleteChangelogEntry(ctx: Ctx, v: Viewer, p: P) {
    requireAdmin(v);
    const e = entry(ctx, v, p.entry);
    ctx.db.run("DELETE FROM changelog WHERE id = $id", { id: e.id });
    return { deleted: e.id };
}
