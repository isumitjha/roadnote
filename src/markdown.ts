import { escapeHtml } from "./text.ts";

// A small Markdown subset for posts, comments and changelog entries. Raw HTML is never passed
// through: every piece of text is escaped first, and only the tags written below are produced.
// Links are kept only for http, https and mailto addresses.

const INLINE =
    /`([^`\n]+)`|\[([^\]\n]{1,500})\]\(([^()\s]{1,2000})\)|(https?:\/\/[^\s<>"'`]+[^\s<>"'`.,:;!?)\]])/g;
const SAFE_URL = /^(?:https?:\/\/|mailto:)/i;

function emphasis(escaped: string): string {
    return escaped
        .replace(/\*\*(?=\S)([^*]*?\S)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?![*\w])/g, "$1<em>$2</em>")
        .replace(/(^|[^_\w])_(?=\S)([^_]*?\S)_(?![_\w])/g, "$1<em>$2</em>");
}

function link(url: string, label: string, original: string): string {
    if (!SAFE_URL.test(url)) return emphasis(escapeHtml(original));
    return `<a href="${escapeHtml(url)}" rel="nofollow ugc noopener noreferrer">${label}</a>`;
}

/** One line of text with code spans, links, bare URLs, bold and italics. */
export function renderInline(raw: string): string {
    let out = "";
    let last = 0;
    for (const m of raw.matchAll(INLINE)) {
        out += emphasis(escapeHtml(raw.slice(last, m.index)));
        const [whole, code, label, url, bare] = m;
        if (code !== undefined) out += `<code>${escapeHtml(code)}</code>`;
        else if (label !== undefined && url !== undefined) {
            out += link(url, emphasis(escapeHtml(label)), whole);
        } else if (bare !== undefined) out += link(bare, escapeHtml(bare), whole);
        last = m.index + whole.length;
    }
    return out + emphasis(escapeHtml(raw.slice(last)));
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
const NUMBERED = /^\s{0,3}\d{1,9}[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const RULE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;

function startsBlock(line: string): boolean {
    return [FENCE, HEADING, BULLET, NUMBERED, QUOTE, RULE].some((re) => re.test(line));
}

function blocks(lines: string[], depth: number): string {
    const out: string[] = [];
    let i = 0;
    while (i < lines.length) {
        const line = lines[i] as string;
        if (line.trim() === "") {
            i++;
            continue;
        }
        const fence = FENCE.exec(line);
        if (fence) {
            const marker = fence[1] as string;
            const code: string[] = [];
            i++;
            while (i < lines.length && !(lines[i] as string).trimStart().startsWith(marker)) {
                code.push(lines[i] as string);
                i++;
            }
            i++;
            out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
            continue;
        }
        const heading = HEADING.exec(line);
        if (heading) {
            // Headings start at h3 so a post can't outrank the page's own title.
            const level = Math.min(6, (heading[1] as string).length + 2);
            out.push(`<h${level}>${renderInline(heading[2] as string)}</h${level}>`);
            i++;
            continue;
        }
        if (RULE.test(line)) {
            out.push("<hr>");
            i++;
            continue;
        }
        if (QUOTE.test(line)) {
            const inner: string[] = [];
            for (let m = QUOTE.exec(line); m !== null; m = QUOTE.exec(lines[i] ?? "")) {
                inner.push(m[1] as string);
                i++;
            }
            const body =
                depth < 3 ? blocks(inner, depth + 1) : `<p>${renderInline(inner.join(" "))}</p>`;
            out.push(`<blockquote>${body}</blockquote>`);
            continue;
        }
        const list = BULLET.test(line) ? BULLET : NUMBERED.test(line) ? NUMBERED : null;
        if (list) {
            const items: string[] = [];
            for (let m = list.exec(line); m !== null; m = list.exec(lines[i] ?? "")) {
                items.push(`<li>${renderInline(m[1] as string)}</li>`);
                i++;
            }
            out.push(list === BULLET ? `<ul>${items.join("")}</ul>` : `<ol>${items.join("")}</ol>`);
            continue;
        }
        const para: string[] = [];
        while (i < lines.length) {
            const next = lines[i] as string;
            if (next.trim() === "" || (para.length > 0 && startsBlock(next))) break;
            para.push(renderInline(next.trim()));
            i++;
        }
        out.push(`<p>${para.join("<br>\n")}</p>`);
    }
    return out.join("\n");
}

/** Markdown to HTML that is safe to put in a page as-is. */
export function renderMarkdown(source: string): string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
    const text = source.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f]/g, "");
    return blocks(text.split("\n"), 0);
}

/** Plain text for summaries and feeds: Markdown punctuation dropped, nothing rendered. */
export function plainText(source: string): string {
    return source
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/\[([^\]\n]*)\]\([^()\s]*\)/g, "$1")
        .replace(/[#>*_`~]+/g, "")
        .replace(/\s+/g, " ")
        .trim();
}
