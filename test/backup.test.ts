import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openApp } from "../src/app.ts";
import { backup, inspect, restore, takeLease } from "../src/backup.ts";
import { Db } from "../src/db.ts";
import { ANON, BASE, OPERATOR } from "./helpers.ts";

function seeded(dir: string) {
    const path = join(dir, "roadnote.db");
    const app = openApp({ dbPath: path, baseUrl: BASE });
    app.api.call(OPERATOR, "local", "createWorkspace", {
        slug: "acme",
        name: "Acme",
        admin: "a@example.com",
    });
    app.api.call(OPERATOR, "local", "createBoard", {
        workspace: "acme",
        slug: "ideas",
        name: "Ideas",
    });
    return { app, path };
}

const posts = (db: Db) => db.all("SELECT id, title, status FROM posts ORDER BY id");

describe("backup and restore", () => {
    it("round-trips everything, keeping the replaced database aside", () => {
        const dir = mkdtempSync(join(tmpdir(), "roadnote-backup-"));
        const { app, path } = seeded(dir);
        const userId = app.db.get<{ id: number }>("SELECT id FROM users")?.id as number;
        const as = { kind: "user", userId, workspaceId: 1, via: "token" } as const;
        app.api.call(as, "local", "createPost", {
            workspace: "acme",
            board: "ideas",
            title: "Keep me",
        });
        const file = join(dir, "backup.db");
        expect(backup(app.db, file).bytes).toBeGreaterThan(0);
        // Backups hold emails, identify secrets and the signing key: owner only.
        expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(() => backup(app.db, file)).toThrow(/already exists/);
        expect(inspect(file)).toMatchObject({ workspaces: 1, boards: 1, posts: 1, votes: 1 });
        const kept = posts(app.db);
        app.api.call(as, "local", "createPost", {
            workspace: "acme",
            board: "ideas",
            title: "Lost after restore",
        });
        app.db.close();
        const r = restore(path, file, Date.now(), (p) => new Db(p));
        expect(r.saved).not.toBeNull();
        expect(existsSync(r.saved as string)).toBe(true);
        expect(statSync(r.saved as string).mode & 0o777).toBe(0o600);
        const back = openApp({ dbPath: path, baseUrl: BASE });
        expect(posts(back.db)).toEqual(kept);
        expect(back.api.call(ANON, "local", "listPosts", { workspace: "acme" }).data).toMatchObject(
            { posts: [{ title: "Keep me", votes: 1 }] },
        );
        expect(posts(new Db(r.saved as string))).toHaveLength(2);
        back.db.close();
    });

    it("refuses files that are not roadnote databases, and a database a server is using", () => {
        const dir = mkdtempSync(join(tmpdir(), "roadnote-backup-"));
        const { app, path } = seeded(dir);
        const junk = join(dir, "junk.db");
        writeFileSync(junk, "not a database at all");
        expect(() => inspect(junk)).toThrow(/not a SQLite database|could not be read|damaged/);
        const other = join(dir, "other.db");
        const plain = new Db(other);
        plain.run("UPDATE meta SET value = 'something-else' WHERE key = 'app'");
        plain.close();
        expect(() => inspect(other)).toThrow(/not a roadnote database/);
        expect(() => new Db(other)).toThrow(/another application/);
        const file = join(dir, "good.db");
        backup(app.db, file);
        expect(takeLease(app.db, "server-1", Date.now())).toBe(true);
        expect(takeLease(app.db, "server-2", Date.now())).toBe(false);
        app.db.close();
        expect(() => restore(path, file, Date.now(), (p) => new Db(p))).toThrow(/server is using/);
    });
});
