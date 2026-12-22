# roadnote

**A feedback board, public roadmap and changelog in one, hosted by you, priced by nothing.**

People post ideas and vote on them, you move them through planned, in progress and done, voters get an email when their idea ships, and the changelog says what shipped. roadnote runs as one process with one SQLite file, imports your data from Canny, and lets the people already signed in to your app vote without making a second account.

> **Early development.** Everything below is built and covered by tests, but roadnote has not yet run with real users, a real SMTP server or a real Canny account. The Canny importer is tested against response shapes taken from Canny's public API reference, not against a live account. Try it on a copy of your data first, and keep the dry runs on.

## Why

Hosted feedback boards price by "tracked users": everyone who votes or comments counts, so the bill grows with your audience, not your team. Canny moved to that model in 2025, retired its old free plan in December 2025 and dropped its cheaper plan for new sign-ups in 2026. The open-source boards cover voting but have no importer, and none of them also does the changelog. roadnote does the whole loop (collect, prioritise, ship, announce) on your own server, and brings your history with you.

## What works today

- **Boards and posts.** Public and private boards per workspace. Posts with Markdown, tags, search, and sorting by top, new or trending (votes in the last seven days). One vote per person per post; the author's vote comes with the post. Admins can download the posts of any board view as CSV.
- **Votes for customers.** An admin can log a vote for a customer by email address (from a call or a ticket); the vote shows who logged it. If that customer signs in later with that address, it is their vote.
- **Statuses and email.** Open, planned, in progress, done and closed. When a post becomes planned, in progress or done, each voter gets one email for that status, never two, through your own SMTP server, with a one-click unsubscribe. An admin can also email a reply to the post's voters when writing it.
- **Merging duplicates.** Votes (one per person), comments and tags move to the post you keep; the duplicate redirects to it.
- **Comments and internal notes.** Notes marked internal are seen only by admins and members.
- **Roadmap and changelog.** A public roadmap by status, of every board or of one (`/acme/roadmap?board=ideas`, or `getRoadmap` with `board`), so a workspace with a board per product shows a roadmap per product. Changelog entries in Markdown that link the posts they deliver, with an RSS feed. Publishing an entry can mark its posts done, which emails their voters.
- **Sign-in.** A one-time link by email, or *identify* from your own app with a signed token, so your users vote as themselves. Admin and member roles per workspace.
- **API first.** Every page is drawn from the JSON API described in [`openapi.json`](openapi.json). The `roadnote` CLI and an MCP server for agents use the same operations, generated from the same table. Every change can run as a dry run.
- **Import from Canny,** from its API or its CSV export, as a dry run first.
- **Operations.** One process, one SQLite file, `roadnote backup` and `roadnote restore`, `/healthz`, a Dockerfile and a compose example. No JavaScript in the pages, no third-party scripts, styles or fonts, no telemetry. Light and dark, works on a phone.

## Quick start

With Docker:

```sh
echo 'smtps://user:password@smtp.example.com:465' > smtp-url.txt   # or leave SMTP out for now
# edit ROADNOTE_BASE_URL in compose.yaml, then:
docker compose up -d
docker compose exec roadnote node dist/bin.js create-workspace \
  --slug acme --name "Acme" --admin you@example.com --yes
docker compose exec roadnote node dist/bin.js create-board \
  --workspace acme --slug ideas --name "Ideas" --yes
```

Put a reverse proxy that serves HTTPS in front of port 8080, open `https://feedback.example.com/acme`, and sign in with your admin address.

From source, with Node.js 24.15 or newer:

```sh
npm ci && npm run build
export ROADNOTE_BASE_URL=http://localhost:8080 ROADNOTE_DATA_DIR=./data
node dist/bin.js create-workspace --slug acme --name "Acme" --admin you@example.com --yes
node dist/bin.js serve
```

Without `ROADNOTE_SMTP_URL`, emails (including sign-in links) are printed to the server's log, which is handy on your own machine and wrong anywhere else.

### Settings

All from the environment. `ROADNOTE_SMTP_URL` can also be read from a file named in `ROADNOTE_SMTP_URL_FILE`.

| Variable | Meaning |
|---|---|
| `ROADNOTE_BASE_URL` | The address people use, such as `https://feedback.example.com`. Links in emails and feeds use it, never the Host header; `https://` turns on secure cookies. Default `http://localhost:8080` |
| `ROADNOTE_DATA_DIR` | Where `roadnote.db` lives (default `./data`; `/data` in the container) |
| `ROADNOTE_HOST`, `ROADNOTE_PORT` | Where to listen (default `127.0.0.1:8080`; `0.0.0.0:8080` in the container) |
| `ROADNOTE_SMTP_URL` | `smtp://user:pass@host:587` (STARTTLS required) or `smtps://user:pass@host:465`. Unset: emails go to the log |
| `ROADNOTE_MAIL_FROM` | The From address of every email |
| `ROADNOTE_TRUST_PROXY` | Set to `1` behind a reverse proxy, so rate limits see each visitor's address (the last entry of X-Forwarded-For) instead of the proxy's |
| `ROADNOTE_URL`, `ROADNOTE_TOKEN` | For the CLI and the MCP server: talk to a server instead of the local database |

## Identify: your users vote without a second account

Your app signs a short-lived token for the person who is signed in, and links them to roadnote with it. roadnote checks the token and signs them in as that person.

1. As an admin, open **Admin** and copy the identify secret (or `roadnote get-identify-secret --workspace acme`). Keep it on your server only.
2. When someone in your app clicks "Feedback", send them to:

   ```
   https://feedback.example.com/acme/identify?token=TOKEN&next=/acme/b/ideas
   ```

   `next` is optional and must be a path on the roadnote server. The token can also be sent as a `token` field in a form POST to the same address.

The token is a JWT signed with **HS256** and the identify secret:

| Claim | Required | Meaning |
|---|---|---|
| `sub` | yes | The person's ID in your app, 1 to 200 characters. This is how roadnote recognises them next time |
| `exp` | yes | Expiry, in seconds since 1970. At most 15 minutes ahead; make tokens when people click, not in advance |
| `jti` | yes | A unique ID for this token, 8 to 200 characters. Each token works once |
| `email` | no | Where status emails go. Never used to find an account |
| `name` | no | The name shown with their posts and comments |
| `iat` | no | Issued at; refused if it is in the future |

Any other algorithm, including `none`, is refused. Node.js, with nothing to install:

```js
import { createHmac, randomUUID } from "node:crypto";

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function feedbackLink(user) {
    const head = b64({ alg: "HS256", typ: "JWT" });
    const body = b64({
        sub: String(user.id),
        email: user.email,
        name: user.name,
        exp: Math.floor(Date.now() / 1000) + 300,
        jti: randomUUID(),
    });
    const sig = createHmac("sha256", process.env.ROADNOTE_IDENTIFY_SECRET)
        .update(`${head}.${body}`)
        .digest("base64url");
    return `https://feedback.example.com/acme/identify?token=${head}.${body}.${sig}`;
}
```

Python, with PyJWT:

```python
import time, uuid, jwt

def feedback_link(user):
    token = jwt.encode(
        {"sub": str(user.id), "email": user.email, "name": user.name,
         "exp": int(time.time()) + 300, "jti": str(uuid.uuid4())},
        IDENTIFY_SECRET, algorithm="HS256")
    return f"https://feedback.example.com/acme/identify?token={token}"
```

People signed in this way are matched by `sub` only, can vote, post and comment, and can never hold a role. Replacing the secret (**Admin**, or `roadnote rotate-identify-secret --workspace acme --yes`) stops every token signed with the old one.

## Importing from Canny

roadnote reads Canny's documented API: boards, posts with their statuses, categories and tags, the people who posted, voted and commented, comments (internal and private ones stay internal), votes, and changelog entries with the posts they link.

```sh
roadnote create-workspace --slug acme --name "Acme" --admin you@example.com --yes
export CANNY_API_KEY=...          # Canny: Settings, API. Only ever read from the environment.
roadnote import canny --workspace acme          # a dry run: reads everything, changes nothing, prints counts
roadnote import canny --workspace acme --yes    # the import
```

- **Read-only on Canny's side**, and the key is needed only while the command runs: it is never stored, logged or printed. Afterwards your data is in roadnote and you can drop the key.
- **Run it again** to pick up what changed in Canny since: anything already imported (by its Canny ID) is left alone.
- **Nobody is emailed and nobody gets a role.** Canny admins come over as ordinary people; add your team with `roadnote set-member`.
- **People Canny knew through its own identify** (its `userID`) become identify users here with the same ID, so once your app sends roadnote tokens with the same `sub`, they find their votes.
- **Statuses:** open and under review become open, complete becomes done, planned, in progress and closed stay. Custom statuses become open and are listed in the report.
- **Vote counts stay right:** if Canny counts votes whose voters the API doesn't return, the difference is kept as unnamed votes in the total.

If your plan has no API key, use the CSV export of posts (the classic Feedback view's export):

```sh
roadnote import canny --workspace acme --csv posts.csv --board "Feature requests" --yes
```

The CSV has posts, statuses, tags, categories, authors' names and vote counts, but not who voted or any comments; votes come over as unnamed votes. The CSV columns are matched by name ("Post Title", "Post Detail", "Score (Total Votes)", "Post Status", "Tags", "Category", "Post Author", "Date created", "Post URL").

## The API, the CLI and agents

Every page is drawn from the JSON API, and the same table of operations produces [`openapi.json`](openapi.json) (also served at `/openapi.json`), the router, the CLI commands and the MCP tools, so they can't drift apart.

```sh
roadnote ops                                                 # every operation
roadnote list-posts --workspace acme --sort trending
roadnote get-roadmap --workspace acme --board ideas
roadnote export-posts --workspace acme --status all > posts.csv
roadnote update-post --workspace acme --post 12 --status planned        # dry run
roadnote update-post --workspace acme --post 12 --status planned --yes  # emails voters once
roadnote vote-for --workspace acme --post 12 --email cto@customer.example --yes
roadnote merge-post --workspace acme --post 14 --into 12 --yes
roadnote add-comment --workspace acme --post 12 --body "Starting next week." --emailVoters --yes
```

`--emailVoters` (`emailVoters` in the API, a checkbox under the comment form for admins) sends the reply to everyone who voted for the post and wants status emails, except its writer, with the same one-click unsubscribe. Voters who can no longer see the post get nothing, internal notes are never emailed, and comments without it email nobody. The answer says how many voters it reached; a dry run counts them without sending.

On the server, commands use the database directly as the operator. Elsewhere, create a token (**Admin**, API tokens) and set `ROADNOTE_URL` and `ROADNOTE_TOKEN`; the token acts as the admin who created it, in that workspace only. Over HTTP, send `Authorization: Bearer rn_…` and add `?dryRun=true` to any change.

`exportPosts` (admins only) answers with CSV instead of JSON: one row per post that matches the same filters as `listPosts` (board, status, tag and search; merged duplicates are left out), most votes first, at most 50,000 rows, with its board, title, status, votes (and how many of them were imported without names), comments, tags, author, dates, link and description. Cells that a spreadsheet would run as a formula (starting with `=`, `+`, `-` or `@`) get an apostrophe in front. On a board page, admins find an "Export these posts as CSV" link for the status and tag they are looking at.

`roadnote mcp` is an MCP server on stdin and stdout. Its tools are the API operations, except the ones that hand out secrets, sign people in or answer with a file, and every tool that changes something is a dry run unless it is called with `dryRun: false`. Run locally, it acts as the operator; with `ROADNOTE_URL` and `ROADNOTE_TOKEN`, as that token's admin.

## Security model

**Who can do what.** Anyone can read public boards, the roadmap and the changelog. Voting, posting and commenting need sign-in. *Members* also see private boards and internal notes; *admins* also change statuses, merge, tag, log votes for customers, write the changelog and manage the workspace. Workspaces are created and listed only with the CLI on the server; visitors are never shown which other workspaces a server hosts. Each workspace is separate: people, sessions, tokens and roles never carry from one to another.

**Sign-in.**

- **Magic links** are random, work once, expire after 15 minutes and only in the workspace that sent them. Using one cancels the others for that address, and afterwards it only ever leads to a page of that workspace, never into another sign-in. Opening the link only shows a button, so mail scanners that fetch links can't use them up. Requests are limited per address and per IP, and the answer is the same whether or not the address is known.
- **Identify tokens** are checked as described above: HS256 only, at most 15 minutes, each `jti` once. They find people by `sub`, never by email, so a token with an admin's address reaches nobody's account but the token's own.
- **Sessions** are random, 30 days, in `__Host-` cookies that are Secure, HttpOnly and SameSite=Lax. Signing in replaces the previous session.
- Magic links, sessions and API tokens are stored only as SHA-256 hashes. The identify secret is stored as it is, because checking signatures needs it.

**Requests.** Every form carries a CSRF token tied to the browser and its session; requests from other sites are refused. API changes with a browser session need that token in `x-csrf-token`; API tokens are not sent by browsers and need none. JSON is required for API changes. Pages carry a Content-Security-Policy that allows no scripts at all, and every value people write (titles, Markdown, comments, names, tags, imported text) is escaped; links in Markdown are kept only for http, https and mailto. In CSV exports, text that a spreadsheet would run as a formula is kept as text. Links and redirects are built from `ROADNOTE_BASE_URL`, never the Host header, and redirects only go to paths on this server.

**Private things stay private.** Private boards, internal notes and changelog drafts look exactly like missing ones to everyone outside the team, in every page, API answer, search, tag count, roadmap and feed. When a post from a private board is merged into a public one, its comments stay internal. Voters who can no longer see a post (it moved to a private board) get no emails about it.

**Spam and vote stuffing.** Each person votes once per post. Votes, posts, comments, sign-in links and identify sign-ins are rate limited per person and per IP (a whole /64 for IPv6); admins are not limited. Forms have a hidden field that bots fill in and people don't, and those posts are dropped.

**What it does not stop yet.**

- One person with many email addresses can vote many times; the per-IP limits only slow this down.
- Rate limits live in memory and start again when the server restarts.
- Someone who holds a valid identify token for their own account can send you a link that signs you in as them (identify links are plain GET links by design).
- Backups contain everything: email addresses, the identify secret and hashed tokens. roadnote writes them readable by their owner only; keep them as private as the server.

**The importer** only ever requests fixed endpoints on `canny.io`, refuses redirects, never fetches a URL found in the data (images and avatars stay links), and reads the key from the environment only.

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md).

## Compared with Canny

roadnote aims at the part of Canny that small teams use every day. This is what exists today, and what doesn't.

| Canny feature | roadnote |
|---|---|
| Boards, public and private | Yes |
| Posts, votes, comments | Yes |
| Votes logged for a customer | Yes, by email address |
| Internal comments | Yes |
| Statuses | Yes: five fixed ones. No custom statuses |
| Merging duplicates | Yes |
| Categories and tags | Yes, as tags (categories become tags on import) |
| Search, sorting by top, new and trending | Yes |
| Public roadmap | Yes, by status, of every board or of one. No other custom roadmap views, no prioritisation scores |
| Changelog with linked posts | Yes, with RSS. No labels, types, scheduled publishing or reactions |
| Emails to voters on status changes | Yes, and replies an admin chooses to send. No emails for other comments, no digests |
| Sign-in for your app's users (SSO / identify) | Yes, with an HS256 token |
| Admin roles | Admin and member. No finer roles |
| API | Yes, all of it, with dry runs; plus a CLI and an MCP server |
| Import from Canny | Yes, from the API or the CSV export |
| Webhooks | No |
| Widget or JavaScript SDK to embed the board | No |
| Integrations (Slack, Jira, Linear, Intercom, Zendesk, HubSpot) | No |
| Companies, revenue and segments | No |
| Custom fields, ETA, owners | No |
| Threaded replies, image uploads, reactions | No (imported replies become ordinary comments) |
| Automatic duplicate detection | No |
| Translations | No (English only) |
| Pricing | Free, self-hosted, AGPL-3.0 |

## How it is built

TypeScript on Node.js 24.15 or newer, with `node:sqlite` and one runtime dependency (`nodemailer`, for SMTP). `src/operations.ts` lists every API operation once; the router, `openapi.json`, the CLI and the MCP tools come from it. `src/core/` holds the rules and every SQL query; `src/web.ts` serves the pages, forms, sign-in and the API; `src/importer/` reads Canny.

## Tests

```sh
npm ci
npm run check   # lint, typecheck, tests and build
```

The tests drive the server's request handler directly (no ports): the core rules (one vote per person, merges move votes and comments, status emails go out once, replies reach only voters who can see the post), identify tokens (bad signatures, other algorithms, expired, too long-lived, replayed), magic links (expiry, one-time use, other workspaces), CSRF, rate limits, private boards across every page and operation, escaping of user and imported content, the Canny importer on recorded-shape fixtures (a dry run changes nothing), the CLI, the MCP server, and backup and restore.

## Roadmap

Next: run it with a real SMTP server and a real Canny export, webhooks, an embeddable widget, encrypted backups to object storage, and a site with screenshots.

## License

[AGPL-3.0-only](LICENSE).
