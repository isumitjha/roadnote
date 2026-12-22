// The only stylesheet, served by this server: no third-party scripts, styles or fonts.

export const STYLE = `:root {
  color-scheme: light dark;
  --bg: #f6f4ef; --fg: #1f1d19; --muted: #6a655b; --line: #e3ded3; --card: #fffdf8;
  --accent: #0e6b5b; --accent-fg: #fff; --soft: #ebe6da;
  --open: #6a655b; --planned: #a5630c; --progress: #0e6b5b; --done: #2f7d32; --closed: #8d5a55;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #161512; --fg: #ece8df; --muted: #a39d90; --line: #2e2b25; --card: #1d1b17;
    --accent: #5cc4ad; --accent-fg: #0d1a17; --soft: #29261f;
    --open: #a39d90; --planned: #e3a64a; --progress: #5cc4ad; --done: #7cc97f; --closed: #d29690;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); line-height: 1.55; font-size: 15px; }
a { color: var(--accent); }
header.top { border-bottom: 1px solid var(--line); background: var(--card); }
header.top .bar {
  max-width: 62rem; margin: 0 auto; padding: .6rem 1rem; display: flex; flex-wrap: wrap;
  align-items: center; gap: .4rem 1.2rem;
}
header.top .brand { font-weight: 700; color: var(--fg); text-decoration: none; font-size: 1.05rem; }
header.top nav { display: flex; gap: 1rem; flex: 1; flex-wrap: wrap; }
header.top nav a { color: var(--muted); text-decoration: none; }
header.top nav a[aria-current] { color: var(--fg); font-weight: 600; }
header.top .who { display: flex; gap: .6rem; align-items: center; font-size: .9rem; color: var(--muted); }
main { max-width: 62rem; margin: 0 auto; padding: 1.2rem 1rem 3rem; }
footer { max-width: 62rem; margin: 0 auto; padding: 1rem; color: var(--muted); font-size: .8rem; }
h1 { font-size: 1.45rem; margin: .2rem 0 .4rem; overflow-wrap: anywhere; }
h2 { font-size: 1.05rem; margin: 1.6rem 0 .6rem; }
p { margin: .4rem 0; }
.muted { color: var(--muted); }
.small { font-size: .85rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: .9rem 1rem; }
.stack > * + * { margin-top: .8rem; }
.grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr)); }
ul.posts { list-style: none; margin: 0; padding: 0; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
ul.posts > li { display: flex; gap: 1rem; align-items: flex-start; padding: .8rem 1rem; border-bottom: 1px solid var(--line); }
ul.posts > li:last-child { border-bottom: 0; }
.post-main { flex: 1; min-width: 0; }
.post-main a.title { color: var(--fg); font-weight: 600; text-decoration: none; overflow-wrap: anywhere; }
.post-main a.title:hover { text-decoration: underline; }
.excerpt { color: var(--muted); font-size: .9rem; margin: .15rem 0 .3rem; overflow-wrap: anywhere; }
.meta { display: flex; flex-wrap: wrap; gap: .3rem .7rem; align-items: center; font-size: .8rem; color: var(--muted); }
.count { min-width: 4.2rem; text-align: center; }
.count form { margin: 0; }
.count button, .count a.vote {
  display: block; width: 100%; border: 1px solid var(--line); border-radius: 8px; background: var(--bg);
  color: var(--fg); padding: .3rem .4rem; font: inherit; cursor: pointer; text-decoration: none; line-height: 1.2;
}
.count .n { display: block; font-weight: 700; font-size: 1.05rem; }
.count .label { font-size: .7rem; color: var(--muted); }
.count button.on { border-color: var(--accent); background: var(--accent); color: var(--accent-fg); }
.count button.on .label { color: var(--accent-fg); }
.status { display: inline-block; border-radius: 999px; padding: 0 .55rem; font-size: .74rem; font-weight: 600;
  border: 1px solid currentColor; white-space: nowrap; line-height: 1.6; }
.s-open { color: var(--open); } .s-planned { color: var(--planned); } .s-in_progress { color: var(--progress); }
.s-done { color: var(--done); } .s-closed { color: var(--closed); }
.tag { background: var(--soft); border-radius: 4px; padding: 0 .4rem; font-size: .75rem; color: var(--fg); text-decoration: none; }
.tabs { display: flex; gap: .4rem; flex-wrap: wrap; align-items: center; margin: .8rem 0; }
.tabs a { padding: .2rem .7rem; border-radius: 999px; text-decoration: none; color: var(--muted); border: 1px solid var(--line); font-size: .85rem; }
.tabs a[aria-current] { background: var(--fg); color: var(--bg); border-color: var(--fg); }
.columns { display: grid; gap: 1rem; grid-template-columns: repeat(3, minmax(0, 1fr)); }
.columns h2 { margin-top: 0; }
.columns ul { list-style: none; padding: 0; margin: 0; }
.columns li { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: .55rem .7rem; margin-bottom: .5rem; }
.columns li a { color: var(--fg); text-decoration: none; font-weight: 600; overflow-wrap: anywhere; }
.prose { overflow-wrap: anywhere; }
.prose pre { overflow-x: auto; background: var(--soft); padding: .7rem; border-radius: 6px; }
.prose code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .88em; }
.prose blockquote { margin: .5rem 0; padding-left: .8rem; border-left: 3px solid var(--line); color: var(--muted); }
.comment { border-top: 1px solid var(--line); padding: .7rem 0; }
.comment.internal { background: var(--soft); padding: .7rem; border-radius: 6px; border-top: 0; margin: .4rem 0; }
.badge { font-size: .7rem; border: 1px solid var(--line); border-radius: 4px; padding: 0 .3rem; color: var(--muted); }
form.inline { display: inline; }
label { display: block; font-size: .85rem; font-weight: 600; margin: .5rem 0 .2rem; }
label.check { display: flex; gap: .4rem; align-items: center; font-weight: 400; }
input[type=text], input[type=email], input[type=search], input[type=number], select, textarea {
  width: 100%; font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line);
  border-radius: 6px; padding: .45rem .6rem;
}
textarea { min-height: 6rem; resize: vertical; }
button, .button {
  font: inherit; background: var(--accent); color: var(--accent-fg); border: 0; border-radius: 6px;
  padding: .45rem .9rem; cursor: pointer; text-decoration: none; display: inline-block;
}
button.quiet { background: none; color: var(--accent); padding: 0; text-decoration: underline; }
button.danger { background: var(--closed); }
.row { display: flex; gap: .6rem; align-items: end; flex-wrap: wrap; }
.row > * { flex: 1; min-width: 10rem; }
.row > button { flex: 0; }
.hp { position: absolute; left: -10000px; width: 1px; height: 1px; overflow: hidden; }
.secret { font-family: ui-monospace, Menlo, Consolas, monospace; overflow-wrap: anywhere; background: var(--soft); padding: .4rem .6rem; border-radius: 6px; }
table { border-collapse: collapse; width: 100%; font-size: .9rem; }
th, td { text-align: left; padding: .4rem .5rem; border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: anywhere; }
details > summary { cursor: pointer; color: var(--accent); }
.empty { color: var(--muted); padding: .8rem 1rem; margin: 0; }
a.board-card { display: block; text-decoration: none; color: inherit; }
.post-head { display: flex; gap: 1rem; align-items: flex-start; }
h2.entry-title { margin: 0; }
h2.entry-title a { color: inherit; }
@media (max-width: 44rem) {
  .columns { grid-template-columns: 1fr; }
  ul.posts > li { gap: .7rem; padding: .7rem; }
  .count { min-width: 3.4rem; }
}
`;
