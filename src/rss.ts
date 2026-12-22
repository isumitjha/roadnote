import { renderMarkdown } from "./markdown.ts";
import { escapeHtml } from "./text.ts";

export interface FeedEntry {
    title: string;
    body: string;
    url: string;
    publishedAt: string | null;
}

/** An RSS 2.0 feed of changelog entries. Entry bodies are rendered as safe HTML, then escaped. */
export function renderRss(workspace: { name: string; url: string }, entries: FeedEntry[]): string {
    const x = escapeHtml;
    const items = entries.map(
        (e) => `  <item>
    <title>${x(e.title)}</title>
    <link>${x(e.url)}</link>
    <guid isPermaLink="true">${x(e.url)}</guid>
    <pubDate>${e.publishedAt ? new Date(e.publishedAt).toUTCString() : ""}</pubDate>
    <description>${x(renderMarkdown(e.body))}</description>
  </item>`,
    );
    return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
  <title>${x(`${workspace.name} changelog`)}</title>
  <link>${x(`${workspace.url}/changelog`)}</link>
  <description>${x(`What's new in ${workspace.name}`)}</description>
  <atom:link href="${x(`${workspace.url}/changelog.rss`)}" rel="self" type="application/rss+xml"/>
${items.join("\n")}
</channel>
</rss>
`;
}
