# Changelog

Notable changes to this project. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.2.0]

### Added

- Admins can email a reply to a post's voters when they write it (`emailVoters`). Voters who turned status emails off or can no longer see the post get nothing, and internal notes are never emailed.
- The roadmap can show one board: `/acme/roadmap?board=SLUG`, with a link to each board on the page, and `board` in `getRoadmap`.
- Admins can export posts as CSV, with the same filters as the post list: `exportPosts` in the API, `roadnote export-posts`, and a link on each board page. Cells that a spreadsheet would run as a formula are kept as text.

## [0.1.0]

### Added

- Workspaces, each with public and private boards, posts, one vote per person per post, comments, internal notes for the team, tags, and the statuses open, planned, in progress, done and closed.
- Admins can log a vote for a customer by email address; the vote records who logged it.
- Merging a duplicate moves its votes (one per person), comments and tags to the post that is kept.
- Voters get one email per post and status when a post becomes planned, in progress or done, through your own SMTP server, with a one-click unsubscribe. Without SMTP settings, emails are written to the log.
- Public pages: boards sorted by top, new or trending (votes in the last seven days), a post page, a roadmap by status, a changelog whose entries link the posts they deliver, an RSS feed, search and a profile page. Light and dark, no JavaScript, works on a phone.
- Sign-in with a one-time email link, or from your own app with a signed identify token (HS256, valid for at most 15 minutes, each token used once). Admin and member roles per workspace.
- A JSON API described in `openapi.json`, generated from the same table of operations that the pages, the `roadnote` CLI and the MCP server use. Every change can run as a dry run.
- `roadnote import canny`: imports boards, posts, statuses, categories and tags, people, comments, votes and changelog entries from Canny's API, or posts and vote counts from its CSV export. A dry run unless `--yes` is given; running it again adds only what is new.
- `roadnote backup` and `roadnote restore`, a health endpoint, a Dockerfile and a compose example.

### Security

- Rate limits on votes, posts, comments, sign-in links and identify sign-ins, per person and per IP (per /64 for IPv6), and a hidden form field that drops posts from bots.
- CSRF tokens on every form, `__Host-` cookies that are Secure, HttpOnly and SameSite=Lax, a Content-Security-Policy that allows no scripts, and links built from the configured address, never the Host header.
- Private boards, internal notes and drafts look missing to everyone outside the team, in every page, API answer, search, tag list, roadmap, feed and email. A server hosting several workspaces never lists them to visitors.
- Identify tokens find people by their ID in your app, never by email, so a token can't reach an admin's account. Magic links, sessions and API tokens are stored only as hashes.
- After signing in, people are only ever sent to a page of their workspace (checked the way the router reads paths), never into another sign-in, and signing in replaces the previous session. A merged post names the post it went to only for people who can see that post.
- Backups and the copy kept before a restore are readable by their owner only.
- The importer only requests fixed Canny API endpoints, refuses redirects, never fetches URLs found in the data, and never stores or prints the API key.
