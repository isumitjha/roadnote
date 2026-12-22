import * as changelog from "./core/changelog.ts";
import { type Ctx, isAdmin, type P, type Viewer, type WorkspaceRow } from "./core/context.ts";
import * as posts from "./core/posts.ts";
import * as workspaces from "./core/workspaces.ts";
import { ApiError, badRequest, forbidden } from "./errors.ts";
import {
    BY_NAME,
    isChange,
    OPERATIONS,
    type Operation,
    type OpName,
    type Param,
} from "./operations.ts";
import { VERSION } from "./version.ts";

/** Who is calling, before we know which workspace they are calling about. */
export type Principal =
    | { kind: "operator" }
    | { kind: "anonymous" }
    | { kind: "user"; userId: number; workspaceId: number; via: "session" | "token" };

export interface CallResult {
    status: number;
    data: unknown;
    retryAfter?: number;
}

type Handler = (ctx: Ctx, v: Viewer, p: P) => unknown;

const HANDLERS: Record<
    Exclude<OpName, "health" | "listWorkspaces" | "createWorkspace">,
    Handler
> = {
    getWorkspace: workspaces.getWorkspace,
    updateWorkspace: workspaces.updateWorkspace,
    updateProfile: workspaces.updateProfile,
    listBoards: posts.listBoards,
    createBoard: posts.createBoard,
    updateBoard: posts.updateBoard,
    listPosts: posts.listPosts,
    createPost: posts.createPost,
    exportPosts: posts.exportPosts,
    getPost: posts.getPost,
    updatePost: posts.updatePost,
    deletePost: posts.deletePost,
    vote: posts.vote,
    unvote: posts.unvote,
    listVoters: posts.listVoters,
    voteFor: posts.voteFor,
    addComment: posts.addComment,
    deleteComment: posts.deleteComment,
    mergePost: posts.mergePost,
    listTags: posts.listTags,
    createTag: posts.createTag,
    deleteTag: posts.deleteTag,
    getRoadmap: posts.getRoadmap,
    listChangelog: changelog.listChangelog,
    createChangelogEntry: changelog.createChangelogEntry,
    getChangelogEntry: changelog.getChangelogEntry,
    updateChangelogEntry: changelog.updateChangelogEntry,
    deleteChangelogEntry: changelog.deleteChangelogEntry,
    listMembers: workspaces.listMembers,
    setMember: workspaces.setMember,
    removeMember: workspaces.removeMember,
    requestMagicLink: workspaces.requestMagicLink,
    getIdentifySecret: workspaces.getIdentifySecret,
    rotateIdentifySecret: workspaces.rotateIdentifySecret,
    listApiTokens: workspaces.listApiTokens,
    createApiToken: workspaces.createApiToken,
    revokeApiToken: workspaces.revokeApiToken,
};

const TRUE = new Set(["true", "1", "on", "yes"]);
const FALSE = new Set(["false", "0", "off", "no"]);

/**
 * Checks one value against its declared type. `loose` accepts the string forms that URLs,
 * forms and command lines carry ("12", "true", "a,b").
 */
function coerce(param: Param, value: unknown, loose: boolean): unknown {
    const fail = (what: string) => badRequest(`${param.name} must be ${what}`);
    const int = (v: unknown): number => {
        const n = loose && typeof v === "string" && /^-?\d{1,16}$/.test(v.trim()) ? Number(v) : v;
        if (typeof n !== "number" || !Number.isSafeInteger(n)) throw fail("an integer");
        if (param.min !== undefined && n < param.min) throw fail(`at least ${param.min}`);
        if (param.max !== undefined && n > param.max) throw fail(`at most ${param.max}`);
        return n;
    };
    switch (param.type) {
        case "string": {
            if (typeof value !== "string") throw fail("a string");
            // A coarse cap only: the exact limit is checked after line endings and spaces are
            // normalised (browsers send textarea line breaks as CRLF).
            if (param.max !== undefined && value.length > param.max * 2)
                throw fail(`at most ${param.max} characters`);
            if (param.enum && !param.enum.includes(value))
                throw fail(`one of ${param.enum.join(", ")}`);
            return value;
        }
        case "integer":
            return int(value);
        case "boolean": {
            if (typeof value === "boolean") return value;
            if (loose && typeof value === "string" && TRUE.has(value)) return true;
            if (loose && typeof value === "string" && FALSE.has(value)) return false;
            throw fail("true or false");
        }
        case "string[]": {
            const list =
                loose && typeof value === "string"
                    ? value
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean)
                    : value;
            if (
                !Array.isArray(list) ||
                !list.every((s) => typeof s === "string" && s.length <= 200) ||
                list.length > 100
            ) {
                throw fail("a list of strings");
            }
            return list;
        }
        case "integer[]": {
            const list =
                loose && typeof value === "string" ? value.split(/[\s,]+/).filter(Boolean) : value;
            if (!Array.isArray(list) || list.length > 100) throw fail("a list of integers");
            return list.map(int);
        }
    }
}

const DRY_RUN: Param = {
    name: "dryRun",
    in: "body",
    type: "boolean",
    required: false,
    description: "",
};

/** Validates a call's parameters against the operation's table entry. Unknown names are errors. */
export function validate(
    op: Operation,
    raw: P,
    fromStrings: boolean,
): { params: P; dryRun: boolean } {
    const known = new Map(op.params.map((p) => [p.name, p]));
    if (isChange(op)) known.set("dryRun", DRY_RUN);
    for (const key of Object.keys(raw)) {
        if (!known.has(key)) throw badRequest(`unknown parameter ${key}`);
    }
    const params: P = {};
    for (const param of known.values()) {
        let value = Object.hasOwn(raw, param.name) ? raw[param.name] : undefined;
        const loose = fromStrings || param.in !== "body";
        // An empty list field in a form or on the command line clears the list.
        if (loose && value === "" && param.type.endsWith("[]")) value = [];
        if (value === null || (loose && value === "")) value = undefined;
        if (value === undefined) {
            if (param.required) throw badRequest(`${param.name} is required`);
            continue;
        }
        params[param.name] = coerce(param, value, loose);
    }
    const dryRun = params.dryRun === true;
    delete params.dryRun;
    return { params, dryRun };
}

interface Route {
    op: Operation;
    pattern: RegExp;
    names: string[];
}

/** The JSON API: every operation in OPERATIONS, with its access rules and dry runs. */
export class Api {
    readonly ctx: Ctx;
    private readonly afterCommit: () => void;
    private readonly routes: Route[];

    constructor(ctx: Ctx, afterCommit: () => void = () => {}) {
        this.ctx = ctx;
        this.afterCommit = afterCommit;
        this.routes = OPERATIONS.map((op) => {
            const names: string[] = [];
            const source = op.path.replace(/\{(\w+)\}/g, (_m, name: string) => {
                names.push(name);
                return "([^/]+)";
            });
            return { op, pattern: new RegExp(`^${source}$`), names };
        });
    }

    /** The operation for a request path, its path parameters, or "method" if only the method is wrong. */
    match(
        method: string,
        path: string,
    ): { op: Operation; params: Record<string, string> } | "method" | null {
        let wrongMethod = false;
        for (const route of this.routes) {
            const m = route.pattern.exec(path);
            if (!m) continue;
            if (route.op.method !== method) {
                wrongMethod = true;
                continue;
            }
            const params: Record<string, string> = {};
            route.names.forEach((name, i) => {
                params[name] = decodeURIComponent(m[i + 1] as string);
            });
            return { op: route.op, params };
        }
        return wrongMethod ? "method" : null;
    }

    private viewer(principal: Principal, ws: WorkspaceRow, ip: string): Viewer {
        if (principal.kind === "operator") return { workspace: ws, user: null, operator: true, ip };
        if (principal.kind === "user") {
            if (principal.workspaceId !== ws.id) {
                if (principal.via === "token")
                    throw forbidden("this API token belongs to another workspace");
            } else {
                const user = workspaces.userById(this.ctx, principal.userId);
                if (user !== null && user.workspace_id === ws.id) {
                    return { workspace: ws, user, operator: false, ip };
                }
                if (principal.via === "token")
                    throw forbidden("this API token belongs to another workspace");
            }
        }
        return { workspace: ws, user: null, operator: false, ip };
    }

    /** Calls one operation. Errors the caller can act on become a status and a message. */
    call(principal: Principal, ip: string, name: string, raw: P, fromStrings = false): CallResult {
        try {
            const op = BY_NAME.get(name);
            if (op === undefined) throw new ApiError(404, `no operation called ${name}`);
            const { params, dryRun } = validate(op, raw, fromStrings);
            return this.run(op, principal, ip, params, dryRun);
        } catch (err) {
            if (err instanceof ApiError) {
                return {
                    status: err.status,
                    data: { error: err.message },
                    ...(err.retryAfter === null ? {} : { retryAfter: err.retryAfter }),
                };
            }
            if (err instanceof URIError) return { status: 400, data: { error: "malformed URL" } };
            throw err;
        }
    }

    private run(
        op: Operation,
        principal: Principal,
        ip: string,
        params: P,
        dryRun: boolean,
    ): CallResult {
        const ctx = this.ctx;
        let work: () => unknown;
        if (op.name === "health") {
            ctx.db.get("SELECT 1");
            work = () => ({ status: "ok", name: "roadnote", version: VERSION });
        } else if (op.name === "listWorkspaces") {
            if (principal.kind !== "operator") {
                throw forbidden("workspaces are listed with the roadnote CLI on the server");
            }
            work = () => workspaces.listWorkspaces(ctx);
        } else if (op.name === "createWorkspace") {
            if (principal.kind !== "operator")
                throw forbidden("workspaces are created with the roadnote CLI on the server");
            work = () => workspaces.createWorkspace(ctx, params);
        } else {
            const ws = workspaces.workspaceBySlug(ctx, String(params.workspace));
            if (ws === null) throw new ApiError(404, "no such workspace");
            const v = this.viewer(principal, ws, ip);
            if (op.access === "operator" && !v.operator) throw forbidden();
            if (op.access === "admin" && !isAdmin(v)) {
                throw v.user
                    ? forbidden("only admins can do this")
                    : new ApiError(401, "sign in first");
            }
            if (op.access === "user" && v.user === null && !v.operator)
                throw new ApiError(401, "sign in first");
            const handler = HANDLERS[op.name as keyof typeof HANDLERS];
            work = () => handler(ctx, v, params);
        }
        if (!isChange(op)) return { status: 200, data: work() };
        if (dryRun) return { status: 200, data: { dryRun: true, result: ctx.db.rollback(work) } };
        const data = ctx.db.tx(work);
        this.afterCommit();
        return { status: /^(create|add)/.test(op.name) ? 201 : 200, data };
    }
}
