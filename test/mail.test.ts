import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { deliver, type Mail, SmtpMailer } from "../src/mail.ts";
import { normalizeEmail } from "../src/text.ts";
import { world } from "./helpers.ts";

describe("email", () => {
    it("uses a nodemailer release after the SMTP and header injection fixes (10.1.3)", () => {
        const { version } = createRequire(import.meta.url)("nodemailer/package.json") as {
            version: string;
        };
        const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
        expect(major * 1e6 + minor * 1e3 + patch).toBeGreaterThan(10_001_003);
    });

    it.each([
        '"a>b"@evil.example',
        "victim@good.example (attacker@evil.example)",
        "a@evil.example(@good.example)",
        "a;b@good.example",
        "a@good.example, b@evil.example",
        "<a@good.example>",
        "a@good.example\r\nBcc: b@evil.example",
        "a b@good.example",
        "a@[127.0.0.1]",
    ])("refuses %j before it reaches nodemailer", (address) => {
        expect(normalizeEmail(address)).toBeNull();
    });

    it("sends exactly the checked address, and retries failures later", async () => {
        const w = world();
        w.call({ kind: "anonymous" }, "requestMagicLink", {
            workspace: "acme",
            email: " Ana@Example.ORG ",
        });
        const sent: Mail[] = [];
        let fail = true;
        const mailer = {
            send: async (m: Mail) => {
                if (fail) throw new Error("connection refused");
                sent.push(m);
            },
        };
        const log: string[] = [];
        expect(
            await deliver(
                w.app.db,
                mailer,
                () => w.now.ms,
                (l) => void log.push(l),
            ),
        ).toEqual({ sent: 0, failed: 1 });
        fail = false;
        expect(
            await deliver(
                w.app.db,
                mailer,
                () => w.now.ms,
                () => {},
            ),
        ).toEqual({ sent: 0, failed: 0 });
        w.now.ms += 10 * 60_000;
        expect(
            await deliver(
                w.app.db,
                mailer,
                () => w.now.ms,
                () => {},
            ),
        ).toEqual({ sent: 1, failed: 0 });
        expect(sent[0]?.to).toBe("ana@example.org");
        expect(w.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM outbox")?.n).toBe(0);
        expect(log[0]).toContain("connection refused");
        expect(() => new SmtpMailer("http://mail.example", "x@example.com")).toThrow(/smtp/);
    });
});
