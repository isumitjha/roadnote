import type { PostJson } from "./core/posts.ts";
import { Html, html } from "./html.ts";
import { plainText, renderMarkdown } from "./markdown.ts";
import { STATUS_ENUM } from "./operations.ts";
import { clip } from "./text.ts";

// Server-rendered pages. Each one is drawn from the answers of JSON API calls; nothing here
// reads the database. Every value goes through the escaping `html` tag, and Markdown through
// the safe renderer.

export const STATUS_LABELS: Record<string, string> = {
    open: "Open",
    planned: "Planned",
    in_progress: "In progress",
    done: "Done",
    closed: "Closed",
};

export interface ViewerJson {
    id: number | null;
    name: string;
    email: string | null;
    emailUpdates: boolean;
    kind: string;
    role: string | null;
}

/** What every page of a workspace needs: who is looking, and the form token for this browser. */
export interface Chrome {
    workspace: { slug: string; name: string } | null;
    viewer: ViewerJson | null;
    csrf: string;
    path: string;
}

export interface CommentJson {
    id: number;
    body: string;
    internal: boolean;
    author: string;
    team: boolean;
    mine: boolean;
    createdAt: string;
}

export interface EntryJson {
    id: number;
    url: string;
    title: string;
    body: string;
    published: boolean;
    publishedAt: string | null;
    createdAt: string;
    posts: { id: number; title: string; status: string; url: string }[];
}

export interface BoardJson {
    slug: string;
    name: string;
    description: string;
    private: boolean;
    posts: number;
}

const isAdmin = (c: Chrome) => c.viewer?.role === "admin";
const isStaff = (c: Chrome) => (c.viewer?.role ?? null) !== null;
const base = (c: Chrome) => `/${c.workspace?.slug ?? ""}`;
const md = (text: string) => new Html(renderMarkdown(text));
const date = (iso: string | null) => (iso ? iso.slice(0, 10) : "");

function layout(title: string, c: Chrome, body: Html, section = ""): string {
    const ws = c.workspace;
    const nav = ws
        ? html`<nav>
              <a href="/${ws.slug}" ${section === "boards" ? new Html('aria-current="page"') : ""}>Ideas</a>
              <a href="/${ws.slug}/roadmap" ${section === "roadmap" ? new Html('aria-current="page"') : ""}>Roadmap</a>
              <a href="/${ws.slug}/changelog" ${section === "changelog" ? new Html('aria-current="page"') : ""}>Changelog</a>
              ${isAdmin(c) ? html`<a href="/${ws.slug}/admin" ${section === "admin" ? new Html('aria-current="page"') : ""}>Admin</a>` : ""}
          </nav>`
        : html`<nav></nav>`;
    const who = !ws
        ? ""
        : c.viewer
          ? html`<span><a href="/${ws.slug}/me">${c.viewer.name}</a>${c.viewer.role ? html` <span class="badge">${c.viewer.role}</span>` : ""}</span>
              <form class="inline" method="post" action="/${ws.slug}/logout">
                  <input type="hidden" name="_csrf" value="${c.csrf}">
                  <button class="quiet" type="submit">Sign out</button>
              </form>`
          : html`<a href="/${ws.slug}/login?next=${encodeURIComponent(c.path)}">Sign in</a>`;
    return `<!doctype html>
${html`<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}${ws ? ` · ${ws.name}` : ""}</title>
<link rel="stylesheet" href="/static/style.css">
${ws ? html`<link rel="alternate" type="application/rss+xml" title="${ws.name} changelog" href="/${ws.slug}/changelog.rss">` : ""}
</head>
<body>
<header class="top"><div class="bar">
  <a class="brand" href="/${ws?.slug ?? ""}">${ws?.name ?? "roadnote"}</a>
  ${nav}
  <div class="who">${who}</div>
</div></header>
<main>${body}</main>
<footer>Feedback, roadmap and changelog by roadnote, self-hosted.</footer>
</body>
</html>`}`;
}

/** A form that runs one API operation, with this browser's CSRF token. */
function opForm(
    c: Chrome,
    op: string,
    fields: Html | Html[] | string,
    button: string,
    opts: { back?: string; trap?: boolean; cls?: string; danger?: boolean } = {},
): Html {
    return html`<form method="post" action="${base(c)}/do" class="${opts.cls ?? ""}">
        <input type="hidden" name="_op" value="${op}">
        <input type="hidden" name="_csrf" value="${c.csrf}">
        <input type="hidden" name="_back" value="${opts.back ?? c.path}">
        ${opts.trap ? html`<div class="hp" aria-hidden="true"><label>Website <input type="text" name="website" tabindex="-1" autocomplete="off"></label></div>` : ""}
        ${fields}
        <button type="submit" class="${opts.danger ? "danger" : ""}">${button}</button>
    </form>`;
}

const hidden = (name: string, value: string | number) =>
    html`<input type="hidden" name="${name}" value="${String(value)}">`;

function statusPill(status: string): Html {
    return html`<span class="status s-${status}">${STATUS_LABELS[status] ?? status}</span>`;
}

function voteBox(c: Chrome, post: PostJson): Html {
    const n = html`<span class="n">${post.votes}</span><span class="label">${post.votes === 1 ? "vote" : "votes"}</span>`;
    const open = ["open", "planned", "in_progress"].includes(post.status);
    if (!c.viewer || c.viewer.kind === "operator") {
        return html`<div class="count">${open ? html`<a class="vote" href="${base(c)}/login?next=${encodeURIComponent(c.path)}" title="Sign in to vote">${n}</a>` : html`<div class="vote">${n}</div>`}</div>`;
    }
    if (!open && !post.voted) return html`<div class="count"><div class="vote">${n}</div></div>`;
    return html`<div class="count"><form method="post" action="${base(c)}/do">
        ${hidden("_op", post.voted ? "unvote" : "vote")}${hidden("_csrf", c.csrf)}${hidden("_back", c.path)}${hidden("post", post.id)}
        <button type="submit" class="${post.voted ? "on" : ""}" title="${post.voted ? "Take your vote back" : "Vote for this"}">${n}</button>
    </form></div>`;
}

function postItem(c: Chrome, post: PostJson, showBoard = false): Html {
    return html`<li>
        ${voteBox(c, post)}
        <div class="post-main">
            <a class="title" href="${base(c)}/p/${post.id}">${post.title}</a>
            ${post.body ? html`<p class="excerpt">${clip(plainText(post.body), 180)}</p>` : ""}
            <div class="meta">
                ${statusPill(post.status)}
                ${showBoard ? html`<span>${post.board.name}</span>` : ""}
                <span>${post.comments} ${post.comments === 1 ? "comment" : "comments"}</span>
                ${post.tags.map((t) => html`<a class="tag" href="${base(c)}/b/${post.board.slug}?tag=${encodeURIComponent(t)}">${t}</a>`)}
            </div>
        </div>
    </li>`;
}

function postList(c: Chrome, posts: PostJson[], empty: string, showBoard = false): Html {
    return posts.length === 0
        ? html`<div class="card"><p class="empty">${empty}</p></div>`
        : html`<ul class="posts">${posts.map((p) => postItem(c, p, showBoard))}</ul>`;
}

export function workspacesPage(c: Chrome, empty: boolean): string {
    return layout(
        "Feedback boards",
        c,
        html`<h1>Feedback boards</h1>
        ${
            empty
                ? html`<p class="muted">No workspaces yet. Create one with <code>roadnote create-workspace</code> on the server.</p>`
                : html`<p class="muted">Open your workspace's own address, such as <code>/your-workspace</code>.</p>`
        }`,
    );
}

export function homePage(
    c: Chrome,
    boards: BoardJson[],
    recent: PostJson[],
    latest: EntryJson | null,
): string {
    return layout(
        "Ideas",
        c,
        html`<h1>Share an idea, vote on what matters</h1>
        <p class="muted">Tell us what you need. Vote for the ideas you want most, follow them on the <a href="${base(c)}/roadmap">roadmap</a>, and see what shipped in the <a href="${base(c)}/changelog">changelog</a>.</p>
        <form method="get" action="${base(c)}/search" class="row" role="search">
            <input type="search" name="q" placeholder="Search ideas" aria-label="Search ideas">
            <button type="submit">Search</button>
        </form>
        <h2>Boards</h2>
        ${
            boards.length === 0
                ? html`<div class="card"><p class="empty">No boards yet.${isAdmin(c) ? html` <a href="${base(c)}/admin">Create one</a>.` : ""}</p></div>`
                : html`<div class="grid">${boards.map(
                      (b) => html`<a class="card board-card" href="${base(c)}/b/${b.slug}">
                      <strong>${b.name}</strong> ${b.private ? html`<span class="badge">private</span>` : ""}
                      <p class="muted small">${b.description}</p>
                      <p class="small">${b.posts} open ${b.posts === 1 ? "idea" : "ideas"}</p>
                  </a>`,
                  )}</div>`
        }
        ${latest ? html`<h2>Latest update</h2><div class="card"><a href="${base(c)}/changelog/${latest.id}"><strong>${latest.title}</strong></a> <span class="muted small">${date(latest.publishedAt)}</span></div>` : ""}
        <h2>Trending</h2>
        ${postList(c, recent, "Nothing yet. Be the first to post an idea.", true)}`,
        "boards",
    );
}

export interface BoardQuery {
    sort: string;
    status: string;
    tag: string | null;
}

export function boardPage(
    c: Chrome,
    board: BoardJson,
    posts: PostJson[],
    hasMore: boolean,
    query: BoardQuery,
    tags: { name: string; posts: number }[],
    offset: number,
): string {
    const link = (change: Partial<BoardQuery & { offset: number }>) => {
        const next = { ...query, offset: 0, ...change };
        const qs = new URLSearchParams({ sort: next.sort, status: next.status });
        if (next.tag) qs.set("tag", next.tag);
        if (next.offset) qs.set("offset", String(next.offset));
        return `${base(c)}/b/${board.slug}?${qs}`;
    };
    const current = (on: boolean) => (on ? new Html('aria-current="page"') : "");
    const exportQuery = new URLSearchParams({ board: board.slug, status: query.status });
    if (query.tag) exportQuery.set("tag", query.tag);
    const form = c.viewer
        ? opForm(
              c,
              "createPost",
              html`${hidden("board", board.slug)}
              <label for="t">Your idea</label><input id="t" type="text" name="title" required minlength="3" maxlength="150" placeholder="A short title">
              <label for="d">Details</label><textarea id="d" name="body" maxlength="10000" placeholder="What would it help you do? Markdown works."></textarea>`,
              "Post idea",
              { trap: true, cls: "card" },
          )
        : html`<div class="card"><a href="${base(c)}/login?next=${encodeURIComponent(c.path)}">Sign in</a> to post an idea or vote.</div>`;
    return layout(
        board.name,
        c,
        html`<h1>${board.name} ${board.private ? html`<span class="badge">private</span>` : ""}</h1>
        ${board.description ? html`<p class="muted">${board.description}</p>` : ""}
        <details ${c.viewer ? "" : new Html("open")}><summary>Post an idea</summary>${form}</details>
        <div class="tabs">
            <a href="${link({ sort: "top" })}" ${current(query.sort === "top")}>Top</a>
            <a href="${link({ sort: "new" })}" ${current(query.sort === "new")}>New</a>
            <a href="${link({ sort: "trending" })}" ${current(query.sort === "trending")}>Trending</a>
            <span class="muted small">·</span>
            ${[
                ["active", "Active"],
                ...STATUS_ENUM.map((s) => [s, STATUS_LABELS[s] as string]),
                ["all", "All"],
            ].map(
                ([value, label]) =>
                    html`<a href="${link({ status: value as string })}" ${current(query.status === value)}>${label}</a>`,
            )}
        </div>
        ${isAdmin(c) ? html`<p class="small"><a href="/api/workspaces/${c.workspace?.slug ?? ""}/posts/export?${exportQuery}">Export these posts as CSV</a></p>` : ""}
        ${tags.length > 0 ? html`<div class="tabs">${query.tag ? html`<a href="${link({ tag: null })}">All tags</a>` : ""}${tags.filter((t) => t.posts > 0).map((t) => html`<a class="tag" href="${link({ tag: t.name })}" ${current(query.tag === t.name)}>${t.name}</a>`)}</div>` : ""}
        ${postList(c, posts, "No ideas here yet.")}
        <p>${offset > 0 ? html`<a href="${link({ offset: Math.max(0, offset - 50) })}">Previous</a> ` : ""}${hasMore ? html`<a href="${link({ offset: offset + 50 })}">More</a>` : ""}</p>`,
        "boards",
    );
}

export interface PostPageData {
    post: PostJson;
    comments: CommentJson[];
    voters:
        | { name: string; email: string | null; votedAt: string; loggedBy: string | null }[]
        | null;
    boards: BoardJson[];
}

export function postPage(c: Chrome, d: PostPageData): string {
    const { post } = d;
    const admin = isAdmin(c);
    const canEdit = admin || post.mine;
    const comments = d.comments.map(
        (m) => html`<div class="comment ${m.internal ? "internal" : ""}" id="c${m.id}">
            <div class="meta"><strong>${m.author}</strong>${m.team ? html`<span class="badge">team</span>` : ""}${m.internal ? html`<span class="badge">internal note</span>` : ""}<span>${date(m.createdAt)}</span>
            ${m.mine || admin ? opForm(c, "deleteComment", hidden("comment", m.id), "Delete", { cls: "inline" }) : ""}</div>
            <div class="prose">${md(m.body)}</div>
        </div>`,
    );
    const commentForm = c.viewer
        ? opForm(
              c,
              "addComment",
              html`${hidden("post", post.id)}<label for="cb">Add a comment</label><textarea id="cb" name="body" required maxlength="5000"></textarea>
              ${isStaff(c) ? html`<label class="check"><input type="checkbox" name="internal" value="true"> Internal note (only the team sees it)</label>` : ""}
              ${admin ? html`<label class="check"><input type="checkbox" name="emailVoters" value="true"> Email this reply to the voters</label>` : ""}`,
              "Comment",
              { trap: true },
          )
        : html`<p><a href="${base(c)}/login?next=${encodeURIComponent(c.path)}">Sign in</a> to comment.</p>`;
    const adminPanel = admin
        ? html`<h2>Manage</h2><div class="card stack">
            ${opForm(
                c,
                "updatePost",
                html`${hidden("post", post.id)}<div class="row"><div><label for="st">Status</label><select id="st" name="status">${STATUS_ENUM.map((s) => html`<option value="${s}" ${s === post.status ? new Html("selected") : ""}>${STATUS_LABELS[s]}</option>`)}</select></div>
                <div><label for="bd">Board</label><select id="bd" name="board">${d.boards.map((b) => html`<option value="${b.slug}" ${b.slug === post.board.slug ? new Html("selected") : ""}>${b.name}</option>`)}</select></div>
                <div><label for="tg">Tags, comma separated</label><input id="tg" type="text" name="tags" value="${post.tags.join(", ")}"></div></div>
                <p class="muted small">Voters get one email when a post becomes planned, in progress or done.</p>`,
                "Save",
            )}
            ${opForm(c, "voteFor", html`${hidden("post", post.id)}<div class="row"><div><label for="ve">Log a vote for a customer</label><input id="ve" type="email" name="email" required placeholder="customer@example.com"></div><div><label for="vn">Name</label><input id="vn" type="text" name="name"></div></div>`, "Add vote")}
            ${opForm(c, "mergePost", html`${hidden("post", post.id)}<label for="mi">Merge this post into post number</label><input id="mi" type="number" name="into" min="1" required>`, "Merge", { back: base(c) })}
            ${opForm(c, "deletePost", hidden("post", post.id), "Delete post", { back: `${base(c)}/b/${post.board.slug}`, danger: true })}
            ${
                d.voters
                    ? html`<details><summary>${d.voters.length} ${d.voters.length === 1 ? "voter" : "voters"}${post.legacyVotes ? `, plus ${post.legacyVotes} imported without names` : ""}</summary>
                <table><tr><th>Name</th><th>Email</th><th>Voted</th><th>Logged by</th></tr>
                ${d.voters.map((v) => html`<tr><td>${v.name}</td><td>${v.email ?? ""}</td><td>${date(v.votedAt)}</td><td>${v.loggedBy ?? ""}</td></tr>`)}</table></details>`
                    : ""
            }
        </div>`
        : "";
    const edit = canEdit
        ? html`<details><summary>Edit</summary>${opForm(c, "updatePost", html`${hidden("post", post.id)}<label for="et">Title</label><input id="et" type="text" name="title" value="${post.title}" required maxlength="150"><label for="eb">Details</label><textarea id="eb" name="body" maxlength="10000">${post.body}</textarea>`, "Save")}</details>`
        : "";
    return layout(
        post.title,
        c,
        html`<p class="small"><a href="${base(c)}/b/${post.board.slug}">${post.board.name}</a></p>
        <div class="post-head">
            ${voteBox(c, post)}
            <div class="post-main">
                <h1>${post.title}</h1>
                <div class="meta">${statusPill(post.status)}<span>by ${post.author}</span><span>${date(post.createdAt)}</span>
                ${post.tags.map((t) => html`<a class="tag" href="${base(c)}/b/${post.board.slug}?tag=${encodeURIComponent(t)}">${t}</a>`)}</div>
                <div class="prose">${md(post.body)}</div>
                ${edit}
            </div>
        </div>
        <h2>${d.comments.length} ${d.comments.length === 1 ? "comment" : "comments"}</h2>
        ${comments}
        ${commentForm}
        ${adminPanel}`,
        "boards",
    );
}

export function roadmapPage(
    c: Chrome,
    r: { planned: PostJson[]; inProgress: PostJson[]; done: PostJson[] },
    boards: BoardJson[],
    board: string | null,
): string {
    const current = (on: boolean) => (on ? new Html('aria-current="page"') : "");
    const tabs =
        boards.length > 1
            ? html`<div class="tabs"><a href="${base(c)}/roadmap" ${current(board === null)}>All boards</a>${boards.map((b) => html`<a href="${base(c)}/roadmap?board=${encodeURIComponent(b.slug)}" ${current(board === b.slug)}>${b.name}</a>`)}</div>`
            : "";
    const column = (title: string, posts: PostJson[]) =>
        html`<section><h2>${title} <span class="muted small">${posts.length}</span></h2>
        ${posts.length === 0 ? html`<p class="muted small">Nothing here yet.</p>` : html`<ul>${posts.map((p) => html`<li><a href="${base(c)}/p/${p.id}">${p.title}</a><div class="meta"><span>${p.votes} ${p.votes === 1 ? "vote" : "votes"}</span><span>${p.board.name}</span></div></li>`)}</ul>`}</section>`;
    return layout(
        "Roadmap",
        c,
        html`<h1>Roadmap</h1><p class="muted">What we're planning, building and have shipped.</p>
        ${tabs}
        <div class="columns">${column("Planned", r.planned)}${column("In progress", r.inProgress)}${column("Done", r.done)}</div>`,
        "roadmap",
    );
}

function entryBlock(c: Chrome, e: EntryJson, full: boolean): Html {
    return html`<article class="card stack">
        <div class="meta">${e.published ? html`<span>${date(e.publishedAt)}</span>` : html`<span class="badge">draft</span>`}</div>
        <h2 class="entry-title"><a href="${base(c)}/changelog/${e.id}">${e.title}</a></h2>
        <div class="prose">${full ? md(e.body) : md(e.body.length > 1200 ? `${e.body.slice(0, 1200)}…` : e.body)}</div>
        ${e.posts.length > 0 ? html`<p class="small muted">Delivers: ${e.posts.map((p, i) => html`${i > 0 ? ", " : ""}<a href="${base(c)}/p/${p.id}">${p.title}</a>`)}</p>` : ""}
    </article>`;
}

function entryForm(c: Chrome, e: EntryJson | null): Html {
    return opForm(
        c,
        e ? "updateChangelogEntry" : "createChangelogEntry",
        html`${e ? hidden("entry", e.id) : ""}
        <label for="ct">Title</label><input id="ct" type="text" name="title" required maxlength="150" value="${e?.title ?? ""}">
        <label for="cb">What changed (Markdown)</label><textarea id="cb" name="body" maxlength="20000">${e?.body ?? ""}</textarea>
        <label for="cp">Post numbers it delivers, comma separated</label><input id="cp" type="text" name="posts" value="${e ? e.posts.map((p) => p.id).join(", ") : ""}">
        <input type="hidden" name="publish" value="false">
        <label class="check"><input type="checkbox" name="publish" value="true" ${e?.published ? new Html("checked") : ""}> Published</label>
        <label class="check"><input type="checkbox" name="markDone" value="true"> Mark the linked posts done (emails their voters once)</label>`,
        e ? "Save entry" : "Create entry",
        { cls: "card" },
    );
}

export function changelogPage(
    c: Chrome,
    entries: EntryJson[],
    hasMore: boolean,
    offset: number,
): string {
    return layout(
        "Changelog",
        c,
        html`<h1>Changelog</h1>
        <p class="muted">What's new. <a href="${base(c)}/changelog.rss">RSS feed</a></p>
        ${isAdmin(c) ? html`<details><summary>Write an entry</summary>${entryForm(c, null)}</details>` : ""}
        <div class="stack">${entries.length === 0 ? html`<p class="muted">No updates yet.</p>` : entries.map((e) => entryBlock(c, e, false))}</div>
        <p>${offset > 0 ? html`<a href="${base(c)}/changelog?offset=${Math.max(0, offset - 20)}">Newer</a> ` : ""}${hasMore ? html`<a href="${base(c)}/changelog?offset=${offset + 20}">Older</a>` : ""}</p>`,
        "changelog",
    );
}

export function entryPage(c: Chrome, e: EntryJson): string {
    return layout(
        e.title,
        c,
        html`<p class="small"><a href="${base(c)}/changelog">Changelog</a></p>
        ${entryBlock(c, e, true)}
        ${isAdmin(c) ? html`<h2>Manage</h2><div class="stack">${entryForm(c, e)}${opForm(c, "deleteChangelogEntry", hidden("entry", e.id), "Delete entry", { back: `${base(c)}/changelog`, danger: true })}</div>` : ""}`,
        "changelog",
    );
}

export function searchPage(c: Chrome, q: string, posts: PostJson[]): string {
    return layout(
        "Search",
        c,
        html`<h1>Search</h1>
        <form method="get" action="${base(c)}/search" class="row" role="search">
            <input type="search" name="q" value="${q}" aria-label="Search ideas"><button type="submit">Search</button>
        </form>
        <p></p>
        ${q ? postList(c, posts, "Nothing matches.", true) : ""}`,
        "boards",
    );
}

export interface AdminData {
    boards: BoardJson[];
    tags: { name: string; posts: number }[];
    members: {
        userId: number;
        email: string | null;
        name: string;
        role: string | null;
        signedIn: boolean;
    }[];
    drafts: EntryJson[];
    secret: string;
    tokens: {
        id: number;
        label: string;
        owner: string | null;
        createdAt: string;
        lastUsedAt: string | null;
    }[];
    baseUrl: string;
}

export function adminPage(c: Chrome, d: AdminData): string {
    const ws = c.workspace as { slug: string; name: string };
    return layout(
        "Admin",
        c,
        html`<h1>Admin</h1>
        <h2>Boards</h2>
        <div class="card stack">
            <table><tr><th>Board</th><th>Visibility</th><th></th></tr>
            ${d.boards.map(
                (
                    b,
                ) => html`<tr><td><a href="/${ws.slug}/b/${b.slug}">${b.name}</a> <span class="muted small">/${b.slug}</span></td><td>${b.private ? "private" : "public"}</td>
                <td>${opForm(c, "updateBoard", html`${hidden("board", b.slug)}${hidden("private", b.private ? "false" : "true")}`, b.private ? "Make public" : "Make private", { cls: "inline" })}</td></tr>`,
            )}</table>
            ${opForm(
                c,
                "createBoard",
                html`<div class="row"><div><label for="bn">New board name</label><input id="bn" type="text" name="name" required maxlength="80"></div>
                <div><label for="bs">Address (lower-case, hyphens)</label><input id="bs" type="text" name="slug" required pattern="[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?"></div></div>
                <label for="bdesc">Description</label><input id="bdesc" type="text" name="description" maxlength="500">
                <label class="check"><input type="checkbox" name="private" value="true"> Private: only admins and members see it</label>`,
                "Create board",
            )}
        </div>
        <h2>Tags</h2>
        <div class="card stack">
            <p>${d.tags.length === 0 ? html`<span class="muted">No tags yet.</span>` : d.tags.map((t) => html`<span class="tag">${t.name} (${t.posts})</span> ${opForm(c, "deleteTag", hidden("tag", t.name), "remove", { cls: "inline" })} `)}</p>
            ${opForm(c, "createTag", html`<div class="row"><div><label for="tn">New tag</label><input id="tn" type="text" name="name" required maxlength="40"></div></div>`, "Add tag")}
        </div>
        <h2>Changelog drafts</h2>
        <div class="card stack">
            ${d.drafts.length === 0 ? html`<p class="muted">No drafts.</p>` : html`<ul>${d.drafts.map((e) => html`<li><a href="/${ws.slug}/changelog/${e.id}">${e.title}</a></li>`)}</ul>`}
            <p><a href="/${ws.slug}/changelog">Write an entry</a></p>
        </div>
        <h2>Team</h2>
        <div class="card stack">
            <table><tr><th>Email</th><th>Role</th><th>Signed in</th><th></th></tr>
            ${d.members.map((m) => html`<tr><td>${m.email ?? ""}</td><td>${m.role ?? ""}</td><td>${m.signedIn ? "yes" : "not yet"}</td><td>${opForm(c, "removeMember", hidden("user", m.userId), "Remove", { cls: "inline" })}</td></tr>`)}</table>
            ${opForm(
                c,
                "setMember",
                html`<div class="row"><div><label for="me">Email</label><input id="me" type="email" name="email" required></div>
                <div><label for="mr">Role</label><select id="mr" name="role"><option value="member">Member: sees private boards</option><option value="admin">Admin: manages everything</option></select></div></div>`,
                "Add to team",
            )}
        </div>
        <h2>Identify: sign people in from your app</h2>
        <div class="card stack">
            <p>Your app signs a short-lived token with this secret and links people to <code>${d.baseUrl}/${ws.slug}/identify?token=…</code>. The README explains the token.</p>
            <p class="secret">${d.secret}</p>
            ${opForm(c, "rotateIdentifySecret", "", "Replace the secret (old tokens stop working)", { danger: true })}
        </div>
        <h2>API tokens</h2>
        <div class="card stack">
            ${
                d.tokens.length === 0
                    ? html`<p class="muted">No tokens.</p>`
                    : html`<table><tr><th>Label</th><th>Owner</th><th>Created</th><th>Last used</th><th></th></tr>
                ${d.tokens.map((t) => html`<tr><td>${t.label}</td><td>${t.owner ?? ""}</td><td>${date(t.createdAt)}</td><td>${date(t.lastUsedAt)}</td><td>${opForm(c, "revokeApiToken", hidden("token", t.id), "Revoke", { cls: "inline" })}</td></tr>`)}</table>`
            }
            ${c.viewer?.kind === "email" ? opForm(c, "createApiToken", html`<div class="row"><div><label for="tl">Label</label><input id="tl" type="text" name="label" required maxlength="80" placeholder="laptop CLI"></div></div>`, "Create token") : ""}
        </div>`,
        "admin",
    );
}

export function tokenPage(c: Chrome, token: string): string {
    return layout(
        "New API token",
        c,
        html`<h1>New API token</h1><p>Copy it now: it is shown only once.</p><p class="secret">${token}</p>
        <p><a href="${base(c)}/admin">Back to admin</a></p>`,
        "admin",
    );
}

export function loginPage(c: Chrome, next: string, sent: boolean): string {
    return layout(
        "Sign in",
        c,
        sent
            ? html`<h1>Check your email</h1><p>If the address is right, a sign-in link is on its way. It works once, for 15 minutes.</p>`
            : html`<h1>Sign in</h1><p class="muted">We'll email you a link. No password needed.</p>
            ${opForm(c, "requestMagicLink", html`${hidden("next", next)}<label for="em">Email</label><input id="em" type="email" name="email" required autocomplete="email">`, "Email me a link", { trap: true, cls: "card", back: `${base(c)}/login?sent=1` })}`,
    );
}

export function verifyPage(c: Chrome, token: string, valid: boolean): string {
    return layout(
        "Sign in",
        c,
        valid
            ? html`<h1>Sign in to ${c.workspace?.name ?? ""}</h1>
            <form method="post" action="${base(c)}/auth/verify" class="card">
                ${hidden("_csrf", c.csrf)}${hidden("token", token)}
                <p>Press the button to finish signing in on this device.</p>
                <button type="submit">Sign in</button>
            </form>`
            : html`<h1>This link no longer works</h1><p>Sign-in links work once, for 15 minutes. <a href="${base(c)}/login">Get a new one</a>.</p>`,
    );
}

export function unsubscribePage(c: Chrome, action: string | null, done: boolean): string {
    return layout(
        "Email settings",
        c,
        done
            ? html`<h1>You're unsubscribed</h1><p>You won't get emails about the ideas you voted for.</p>`
            : action
              ? html`<h1>Stop emails about ideas you voted for?</h1><form method="post" action="${action}" class="card"><button type="submit">Unsubscribe</button></form>`
              : html`<h1>This link doesn't work</h1>`,
    );
}

export function messagePage(
    c: Chrome,
    title: string,
    message: string,
    back: string | null = null,
): string {
    return layout(
        title,
        c,
        html`<h1>${title}</h1><p>${message}</p>${back ? html`<p><a href="${back}">Go back</a></p>` : ""}`,
    );
}

export function profilePage(c: Chrome): string {
    const me = c.viewer as ViewerJson;
    return layout(
        "Your profile",
        c,
        html`<h1>Your profile</h1>
        <p class="muted">${me.kind === "identified" ? "You are signed in from your account in our app." : `Signed in as ${me.email ?? ""}.`}</p>
        ${opForm(
            c,
            "updateProfile",
            html`<label for="pn">Name shown with your ideas and comments</label>
            <input id="pn" type="text" name="name" required maxlength="100" value="${me.name === "Anonymous" ? "" : me.name}">
            <input type="hidden" name="emailUpdates" value="false">
            <label class="check"><input type="checkbox" name="emailUpdates" value="true" ${me.emailUpdates ? new Html("checked") : ""}> Email me when ideas I voted for are planned, started or shipped, or get a reply from the team</label>`,
            "Save",
            { cls: "card" },
        )}`,
    );
}
