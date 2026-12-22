import { describe, expect, it } from "vitest";
import { plainText, renderMarkdown } from "../src/markdown.ts";

describe("renderMarkdown", () => {
    it("renders the subset people use in feedback", () => {
        const out = renderMarkdown(
            "# Why\n\nIt is **really** _needed_ and `fast`.\nSecond line.\n\n- one\n- two\n\n1. first\n\n> quoted\n\n```\n<b>code</b>\n```\n\nSee https://example.com/a?b=1&c=2. Or [docs](https://example.com/docs).",
        );
        expect(out).toContain("<h3>Why</h3>");
        expect(out).toContain("<strong>really</strong> <em>needed</em> and <code>fast</code>.<br>");
        expect(out).toContain("<ul><li>one</li><li>two</li></ul>");
        expect(out).toContain("<ol><li>first</li></ol>");
        expect(out).toContain("<blockquote><p>quoted</p></blockquote>");
        expect(out).toContain("<pre><code>&lt;b&gt;code&lt;/b&gt;</code></pre>");
        expect(out).toContain(
            '<a href="https://example.com/a?b=1&amp;c=2" rel="nofollow ugc noopener noreferrer">',
        );
        expect(out).toContain(
            '<a href="https://example.com/docs" rel="nofollow ugc noopener noreferrer">docs</a>',
        );
    });

    it.each([
        "<script>alert(1)</script>",
        "<img src=x onerror=alert(1)>",
        '<a href="javascript:alert(1)">x</a>',
        "[x](javascript:alert(1))",
        "[x](JaVaScRiPt:alert)",
        "[x](data:text/html;base64,PHNjcmlwdD4=)",
        "[x](vbscript:msgbox)",
        '[x](https://ok.example/"onmouseover="alert(1))',
        "https://ok.example/<script>",
        "**<svg onload=alert(1)>**",
        "`</code><script>alert(1)</script>`",
        "```\n</code></pre><script>alert(1)</script>\n```",
        "> <iframe src=//evil.example>",
        "- <style>body{display:none}</style>",
        "<!-- comment --><x onclick=1>",
        "\u0000<scr\u0000ipt>",
    ])("never lets %j become markup", (input) => {
        const out = renderMarkdown(input);
        // The only tags are the ones the renderer writes itself.
        const tags = [...out.matchAll(/<\/?([a-zA-Z0-9]+)/g)].map((m) => m[1]);
        for (const tag of tags) {
            expect([
                "p",
                "br",
                "strong",
                "em",
                "code",
                "pre",
                "a",
                "ul",
                "ol",
                "li",
                "blockquote",
                "h3",
                "h4",
                "h5",
                "h6",
                "hr",
            ]).toContain(tag);
        }
        expect(out).not.toMatch(/<[^>]*\son\w+=/i);
        expect(out).not.toMatch(/href="(?!https?:|mailto:)/i);
        // Every link has exactly an escaped href and the fixed rel, nothing else.
        for (const a of out.match(/<a [^>]*>/g) ?? []) {
            expect(a).toMatch(
                /^<a href="https?:\/\/[^"<>]*" rel="nofollow ugc noopener noreferrer">$/,
            );
        }
    });

    it("gives plain text for summaries", () => {
        expect(plainText("# Title\n\n**Bold** [link](https://x.example) `code`")).toBe(
            "Title Bold link code",
        );
    });
});
