import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface Config {
    dataDir: string;
    dbPath: string;
    baseUrl: string;
    host: string;
    port: number;
    /** smtp:// or smtps:// URL; null logs emails instead of sending them (development). */
    smtpUrl: string | null;
    mailFrom: string;
    trustProxy: boolean;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

/** A setting, or its value read from the file named by NAME_FILE (for container secrets). */
function secret(env: Env, name: string): string | undefined {
    const file = env[`${name}_FILE`];
    if (file) return readFileSync(file, "utf8").trim();
    return env[name] || undefined;
}

export function dataDir(env: Env): string {
    return resolve(env.ROADNOTE_DATA_DIR || "./data");
}

export function dbPath(env: Env): string {
    return join(dataDir(env), "roadnote.db");
}

export function loadConfig(env: Env): Config {
    const raw = (env.ROADNOTE_BASE_URL || "http://localhost:8080").replace(/\/+$/, "");
    let base: URL;
    try {
        base = new URL(raw);
    } catch {
        throw new ConfigError(`ROADNOTE_BASE_URL is not a URL: ${raw}`);
    }
    if (
        (base.protocol !== "https:" && base.protocol !== "http:") ||
        base.pathname !== "/" ||
        base.search ||
        base.hash
    ) {
        throw new ConfigError(
            "ROADNOTE_BASE_URL must be an origin such as https://feedback.example.com, without a path",
        );
    }
    const port = Number(env.ROADNOTE_PORT || 8080);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new ConfigError("ROADNOTE_PORT must be a port number");
    const smtpUrl = secret(env, "ROADNOTE_SMTP_URL") ?? null;
    if (smtpUrl !== null && !/^smtps?:\/\//.test(smtpUrl)) {
        throw new ConfigError("ROADNOTE_SMTP_URL must start with smtp:// or smtps://");
    }
    return {
        dataDir: dataDir(env),
        dbPath: dbPath(env),
        baseUrl: base.origin,
        host: env.ROADNOTE_HOST || "127.0.0.1",
        port,
        smtpUrl,
        mailFrom: env.ROADNOTE_MAIL_FROM || `roadnote <noreply@${base.hostname}>`,
        trustProxy: ["1", "true", "yes"].includes((env.ROADNOTE_TRUST_PROXY ?? "").toLowerCase()),
    };
}
