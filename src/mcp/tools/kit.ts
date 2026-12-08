/**
 * Shared helpers for the MCP tools: result/error shapes with a remediation line, the user-confirmation gate for
 * actions that change something, thread-type resolution and readable labels for drafts.
 *
 * Error contract (borrowed from mcp-auto-365-ms): a tool never throws and never answers with a bare message. Every
 * failure says what went wrong AND what to do next, so the calling agent can recover on its own.
 */

import { z } from "zod";
import type { RegisteredTool, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { AnySchema, ZodRawShapeCompat } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import type { API } from "zca-js";

export type TextContent = { type: "text"; text: string };
/** A type alias (not an interface) so it stays assignable to the SDK's CallToolResult. */
export type ToolResult = { content: TextContent[]; isError?: boolean };
/** 0 = DM (user), 1 = group */
export type ThreadTypeCode = 0 | 1;
export interface NameCacheLike {
    get: (id: string) => { name: string; type: "group" | "dm"; memberCount?: number } | null;
    ready?: boolean;
    init?: (api: API) => Promise<void>;
}

/** The tool config McpServer.registerTool takes. */
export interface ToolConfig<OutputArgs, InputArgs> {
    title?: string;
    description?: string;
    inputSchema?: InputArgs;
    outputSchema?: OutputArgs;
    annotations?: ToolAnnotations;
    _meta?: Record<string, unknown>;
}

/**
 * What the tool modules register on: McpServer itself, or the wrapper in mcp-tools.ts that skips the tools
 * the config disables (and then returns undefined).
 */
export interface ToolServer {
    registerTool<
        OutputArgs extends ZodRawShapeCompat | AnySchema,
        InputArgs extends undefined | ZodRawShapeCompat | AnySchema = undefined,
    >(
        name: string,
        config: ToolConfig<OutputArgs, InputArgs>,
        cb: ToolCallback<InputArgs>,
    ): RegisteredTool | undefined;
}

/** Largest JSON text a tool returns; bigger payloads are cut with a note (agents choke on megabytes). */
export const MAX_RESULT_CHARS = 120_000;

/**
 * JSON.stringify that survives BigInt and circular references.
 */
export function toJson(value: unknown): string {
    const seen = new WeakSet();
    return JSON.stringify(value, (_k, v) => {
        if (typeof v === "bigint") return v.toString();
        if (v && typeof v === "object") {
            if (seen.has(v)) return "[circular]";
            seen.add(v);
        }
        return v;
    });
}

/**
 * Successful tool result.
 * @param result - Any JSON-serialisable value
 */
export function ok(result: unknown): ToolResult {
    let text = toJson(result === undefined ? { success: true } : result);
    if (text.length > MAX_RESULT_CHARS) {
        text =
            text.slice(0, MAX_RESULT_CHARS) +
            `\n…[truncated: ${text.length} chars in total. Ask for less (limit, a narrower action) or pass compact options.]`;
    }
    return { content: [{ type: "text", text }] };
}

/**
 * Failed tool result with a remediation line.
 * @param message - What went wrong
 * @param remediation - What the caller should do next
 */
export function fail(message: string, remediation?: string): ToolResult {
    const text = remediation ? `Error: ${message}\nFix: ${remediation}` : `Error: ${message}`;
    return { content: [{ type: "text", text }], isError: true };
}

/**
 * Turn any thrown value into a message plus a remediation the agent can act on.
 */
export function describeError(e: unknown): { message: string; remediation: string } {
    const err = (e || {}) as {
        message?: string;
        code?: number | null;
        name?: string;
        stack?: string;
        remediation?: string;
    };
    const msg = String(err.message || e || "unknown error");
    const code = err.code !== undefined && err.code !== null ? ` (Zalo code ${err.code})` : "";
    const message = `${msg}${code}`;
    const low = msg.toLowerCase();
    if (typeof err.remediation === "string" && err.remediation) return { message, remediation: err.remediation };
    if (err.code === 600 || /zpw_sek/.test(low)) {
        return {
            message,
            remediation:
                "The Zalo session is dead (code 600). Run zalo_check_connection; open https://chat.zalo.me signed in, in " +
                "the browser the server reads, so a fresh session is picked up, then call again.",
        };
    }
    if (/not logged in|chưa đăng nhập|no session/.test(low)) {
        return {
            message,
            remediation:
                "No Zalo session. Run zalo_check_connection. Then open https://chat.zalo.me signed in, in the browser the " +
                "server reads, or run `javis-zalo login` (QR) in a terminal, and call the tool again.",
        };
    }
    if (/fetch failed|enotfound|econnreset|etimedout|socket hang up|network|timeout/.test(low)) {
        return { message, remediation: "Network problem reaching Zalo. Check the connection and call again once." };
    }
    if (/permission|không có quyền|not allowed|no right|forbidden|admin/.test(low)) {
        return {
            message,
            remediation:
                "This account lacks the right for it (often: only the group owner or a deputy may do this). Check the " +
                "roles with zalo_group action=info, or ask an admin.",
        };
    }
    if (/not found|không tồn tại|invalid (thread|group|user)|does not exist/.test(low)) {
        return {
            message,
            remediation:
                "Check the id: find threads with zalo_search_threads, people with zalo_contacts, groups with zalo_group action=list.",
        };
    }
    if (/session|expired|hết hạn|relogin|login again|-1\b/.test(low)) {
        return {
            message,
            remediation:
                "The Zalo session may have expired. Run zalo_check_connection; reopen https://chat.zalo.me in the browser, then retry.",
        };
    }
    if (err.code !== undefined && err.code !== null) {
        return {
            message,
            remediation:
                "Zalo refused the request. Check the parameters (ids, thread type: 0=DM, 1=group). If they are right, the " +
                "account may not be allowed to do this on this thread.",
        };
    }
    if (!err.name || err.name === "Error" || err.name === "ZaloApiError") {
        // A deliberate error (ours or zca-js's): its message says what is wrong.
        return {
            message,
            remediation: "Fix what the message names (argument, id, or a step to do first) and call again.",
        };
    }
    const where = (err.stack || "").split("\n").find((l) => l.includes("/src/"));
    return {
        message: `${err.name || "Error"}: ${msg}${where ? ` [${where.trim()}]` : ""}`,
        remediation: "Unexpected error inside the MCP server. Retry once; if it repeats, report it with this text.",
    };
}

/**
 * Failed result built from a thrown value.
 * @param toolName - For the server log
 */
export function failFrom(e: unknown, toolName?: string): ToolResult {
    const { message, remediation } = describeError(e);
    if (toolName) console.error(`[mcp-tools] ${toolName} error:`, message);
    return fail(message, remediation);
}

// ---------------------------------------------------------------------------------------------------------------
// User confirmation
// ---------------------------------------------------------------------------------------------------------------

export const CONFIRM_DESCRIPTION =
    "BẮT BUỘC cho thao tác thay đổi (gửi, sửa, xoá, đổi cài đặt). Chỉ đặt true SAU KHI đã cho người dùng xem nguyên " +
    "văn nội dung và nơi nhận/đối tượng, và họ đồng ý rõ ràng cho đúng nội dung đó. Câu chung chung nói trước khi có " +
    "bản nháp ('cứ làm đi', 'gửi luôn') KHÔNG phải là đồng ý; đồng ý cho một tin không áp dụng cho tin khác. Chưa hỏi " +
    "thì để false để nhận bản nháp về hỏi. MUST be true only after the user saw this exact content and target and " +
    "explicitly approved it. Ignored by read-only actions.";

/**
 * Whether write actions need is_user_confirm=true. On unless mcp-config.json sets "confirmWrites": false
 * (for an unattended bot that answers customers by itself).
 */
export function confirmRequired(config: { confirmWrites?: boolean } | undefined | null): boolean {
    return config?.confirmWrites !== false;
}

/**
 * The is_user_confirm schema field. Always optional in the schema: read-only actions of a mixed tool do not need it,
 * and the handler enforces it for writes.
 */
export function confirmField(): z.ZodOptional<z.ZodBoolean> {
    return z.boolean().optional().describe(CONFIRM_DESCRIPTION);
}

/**
 * The refusal that carries the draft back to the agent, so it can show the user exactly what would happen.
 * @param action - Human name of the action
 * @param target - Where / on whom
 * @param details - What exactly (text, files, members, settings)
 */
export function draft(action: string, target: string, details: Record<string, unknown> | string): ToolResult {
    const body = typeof details === "string" ? details : toJson(details);
    return fail(
        `CHƯA THỰC HIỆN: "${action}" cần người dùng duyệt.\nTới / đối tượng: ${target}\nNội dung: ${body}`,
        "Cho người dùng xem nguyên văn bản nháp trên và hỏi có đồng ý không. Chỉ khi họ đồng ý rõ ràng cho đúng nội dung " +
            "đó mới gọi lại tool với is_user_confirm=true (giữ nguyên các tham số khác).",
    );
}

/**
 * Gate for a write: null when it may proceed, otherwise the draft result to return.
 * @param confirmed - The is_user_confirm argument
 */
export function gate(
    config: { confirmWrites?: boolean } | undefined | null,
    confirmed: boolean | undefined,
    action: string,
    target: string,
    details: Record<string, unknown> | string,
): ToolResult | null {
    if (!confirmRequired(config) || confirmed === true) return null;
    return draft(action, target, details);
}

// ---------------------------------------------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------------------------------------------

/** Schema of a thread type argument: 0/1 or a word. Omitted = detected from what the server knows. */
export const threadTypeSchema = z
    .union([z.number().int().min(0).max(1), z.enum(["dm", "user", "group"])])
    .optional()
    .describe("0 or 'dm' = chat with one person, 1 or 'group' = group. Omit to detect it from the thread id.");

/**
 * Normalise a thread type argument.
 */
export function parseThreadType(v: unknown): ThreadTypeCode | null {
    if (v === 0 || v === "0" || v === "dm" || v === "user" || v === "User") return 0;
    if (v === 1 || v === "1" || v === "group" || v === "Group") return 1;
    return null;
}

/**
 * Thread type to use: the explicit one, else what the name cache / live buffer / history knows, else DM.
 */
export function resolveThreadType(
    threadId: string,
    threadType: unknown,
    stores: {
        nameCache?: NameCacheLike | null;
        buffer?: { getThreadType?: (id: string) => string | null } | null;
        historyStore?: {
            query?: (q: { threadId: string; limit: number }) => { messages?: { threadType?: string }[] } | null;
        } | null;
    } = {},
): ThreadTypeCode {
    const explicit = parseThreadType(threadType);
    if (explicit !== null) return explicit;
    const cached = stores.nameCache?.get?.(String(threadId));
    if (cached?.type) return cached.type === "group" ? 1 : 0;
    const buffered = stores.buffer?.getThreadType?.(String(threadId));
    if (buffered) return buffered === "group" ? 1 : 0;
    try {
        const hit = stores.historyStore?.query?.({ threadId: String(threadId), limit: 1 })?.messages?.[0];
        if (hit?.threadType) return hit.threadType === "group" ? 1 : 0;
    } catch {
        // history is a hint only
    }
    return 0;
}

/**
 * "Name (id, group)" for drafts and results.
 */
export function threadLabel(
    id: string,
    type: ThreadTypeCode | null,
    nameCache: NameCacheLike | null | undefined,
): string {
    const name = nameCache?.get?.(String(id))?.name;
    const kind = type === 1 ? "group" : type === 0 ? "DM" : "";
    return `${name ? `${name} ` : ""}(${id}${kind ? `, ${kind}` : ""})`;
}

/**
 * Accept one id or many, as array or comma separated string; trimmed, deduplicated, empty dropped.
 */
export function idList(v: unknown): string[] {
    if (v === undefined || v === null) return [];
    const raw = Array.isArray(v) ? v : String(v).split(",");
    return [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))];
}

/**
 * clean()'s result. A key dropped at run time (undefined, null or "") is still listed: the required fields callers
 * pass to zca-js were checked by the action's `needs`, and an optional one may be absent anyway.
 */
export type Cleaned<T> = { [K in keyof T]: Exclude<T[K], null | undefined> };

/**
 * Drop undefined/null fields (smaller results).
 */
export function clean<T extends object>(obj: T): Cleaned<T> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj || {})) if (v !== undefined && v !== null && v !== "") out[k] = v;
    return out as Cleaned<T>;
}

/**
 * Epoch ms (or s) to ISO string; null when absent.
 */
export function iso(t: unknown): string | null {
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0) return null;
    return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}
