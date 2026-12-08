/**
 * Table-driven "domain" tools: one MCP tool per area of Zalo (groups, contacts, conversations...), with an `action`
 * argument. Few tools that cover everything are easier for an agent than 170 tiny ones, and one table per area keeps
 * the description, the required arguments, the confirmation rule and the zca-js call side by side.
 */

import { z } from "zod";
import {
    confirmField,
    confirmRequired,
    draft,
    fail,
    failFrom,
    ok,
    resolveThreadType,
    threadLabel,
    toJson,
} from "./kit.ts";
import { isSelfAlias, knownCloudId, resolveSelf } from "./self-chat.ts";

import type { API } from "zca-js";
import type { ThreadTypeCode, ToolResult, ToolServer } from "./kit.ts";
import type { McpConfig } from "../mcp-config.ts";
import type { MessageBuffer } from "../message-buffer.ts";
import type { HistoryStore } from "../history-store.ts";
import type { GroupJoinLog } from "../group-joins.ts";
import type { SyncLog } from "../sync-log.ts";
import type { ThreadNameCache } from "../thread-name-cache.ts";

export type { ThreadTypeCode, ToolResult };

export interface ToolContext {
    /** the API instance to call now (a new one after each re-login) */
    api: () => API;
    config: Partial<McpConfig>;
    nameCache: ThreadNameCache | null;
    buffer: MessageBuffer | null;
    historyStore: HistoryStore | null;
    joinLog: GroupJoinLog | null;
    syncLog: SyncLog | null;
    threadType: (id: string, type?: unknown) => ThreadTypeCode;
    label: (id: string, type?: unknown) => string;
}

/**
 * Arguments of one action. The tool's zod schema has already checked each field's type, and runAction has
 * checked that the action's `needs` are present; which fields an action uses differs per action, so this
 * stays a loose record (`any` values) instead of one type per action.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ActionArgs = Record<string, any>;

export interface ActionSpec {
    summary: string;
    write?: boolean;
    needs?: string[];
    run: (ctx: ToolContext, args: ActionArgs) => Promise<unknown>;
    draft?: (ctx: ToolContext, args: ActionArgs) => { target: string; details: Record<string, unknown> | string };
}

export interface ActionToolSpec {
    name: string;
    title: string;
    intro: string;
    params: Record<string, z.ZodTypeAny>;
    actions: Record<string, ActionSpec>;
}

/**
 * Whether a required argument is present.
 */
function present(v: unknown): boolean {
    if (v === undefined || v === null || v === "") return false;
    if (Array.isArray(v)) return v.length > 0;
    return true;
}

/**
 * Required arguments an action is missing.
 */
export function missingArgs(spec: ActionSpec, args: Record<string, unknown>): string[] {
    return (spec.needs || []).filter((n) => !n.split("|").some((k) => present(args[k])));
}

/**
 * The tool description: intro, then one line per action.
 */
export function describeActions(spec: ActionToolSpec): string {
    const lines = Object.entries(spec.actions).map(([name, a]) => {
        const needs = a.needs?.length ? ` Needs: ${a.needs.map((n) => n.replace(/\|/g, " or ")).join(", ")}.` : "";
        const summary = /[.!?)]$/.test(a.summary) ? a.summary : `${a.summary}.`;
        return `- ${name}${a.write ? " ✎" : ""}: ${summary}${needs}`;
    });
    return (
        `${spec.intro}\n\nActions (✎ = changes something; needs is_user_confirm=true after the user approved the draft):\n` +
        lines.join("\n")
    );
}

/**
 * Default draft: every argument given, ids labelled with their names.
 */
function defaultDraft(
    ctx: ToolContext,
    toolName: string,
    action: string,
    args: ActionArgs,
): { target: string; details: Record<string, unknown> } {
    const rest = { ...args };
    delete rest.action;
    delete rest.is_user_confirm;
    const targets: string[] = [];
    if (rest.threadId) targets.push(ctx.label(rest.threadId, rest.threadType));
    if (rest.groupId) targets.push(ctx.label(rest.groupId, 1));
    if (rest.userId) targets.push(ctx.label(rest.userId, 0));
    if (Array.isArray(rest.userIds) && rest.userIds.length) {
        targets.push(rest.userIds.map((u: string) => ctx.label(u, 0)).join(", "));
    }
    return { target: targets.join("; ") || `${toolName}.${action}`, details: rest };
}

/**
 * Register one action tool.
 */
export function registerActionTool(server: ToolServer, spec: ActionToolSpec, ctx: ToolContext): void {
    const names = Object.keys(spec.actions) as [string, ...string[]];
    const inputSchema = z.object({
        action: z.enum(names).describe("What to do; see the list in the tool description"),
        ...Object.fromEntries(Object.entries(spec.params).map(([k, s]) => [k, s.optional()])),
        is_user_confirm: confirmField(),
    });
    server.registerTool(
        spec.name,
        { title: spec.title, description: describeActions(spec), inputSchema },
        async (args): Promise<ToolResult> => runAction(spec, ctx, args),
    );
}

/**
 * Validate, gate and run one action. Exported for tests.
 */
export async function runAction(spec: ActionToolSpec, ctx: ToolContext, args: ActionArgs): Promise<ToolResult> {
    const action = spec.actions[args?.action];
    if (!action) {
        return fail(
            `Unknown action "${args?.action}" for ${spec.name}.`,
            `Use one of: ${Object.keys(spec.actions).join(", ")}.`,
        );
    }
    const missing = missingArgs(action, args);
    if (missing.length) {
        return fail(
            `${spec.name} action=${args.action} needs: ${missing.map((n) => n.replace(/\|/g, " or ")).join(", ")}.`,
            "Call again with those arguments. Find ids with zalo_search_threads, zalo_contacts or zalo_group action=list.",
        );
    }
    try {
        // "self" / "me" / "cloud" = the own cloud chat (Cloud của tôi)
        if (isSelfAlias(args.threadId))
            args = { ...args, threadId: await resolveSelf(ctx.api(), args.threadId), threadType: 0 };
        if (action.write && confirmRequired(ctx.config) && args.is_user_confirm !== true) {
            const d = action.draft ? action.draft(ctx, args) : defaultDraft(ctx, spec.name, args.action, args);
            return draft(`${spec.name} action=${args.action}`, d.target, d.details);
        }
        const result = await action.run(ctx, args);
        return ok(result === undefined || result === "" || result === null ? { success: true } : result);
    } catch (e) {
        return failFrom(e, `${spec.name}.${args.action}`);
    }
}

/**
 * Build the context the actions receive.
 */
export function makeContext({
    api,
    config = {},
    nameCache = null,
    buffer = null,
    historyStore = null,
    joinLog = null,
    syncLog = null,
}: {
    api: () => API;
    config?: Partial<McpConfig> | null;
    nameCache?: ThreadNameCache | null;
    buffer?: MessageBuffer | null;
    historyStore?: HistoryStore | null;
    joinLog?: GroupJoinLog | null;
    syncLog?: SyncLog | null;
}): ToolContext {
    const ctx: ToolContext = {
        api,
        config: config || {},
        nameCache,
        buffer,
        historyStore,
        joinLog,
        syncLog,
        threadType: (id, type) => resolveThreadType(id, type, { nameCache, buffer, historyStore }),
        label: (id, type) =>
            String(id) === knownCloudId()
                ? `Cloud của tôi (${id}, DM)`
                : threadLabel(id, resolveThreadType(id, type, { nameCache, buffer, historyStore }), nameCache),
    };
    return ctx;
}

/**
 * Short preview of a long value for a draft.
 */
export function preview(v: unknown, max: number = 2000): string {
    const s = typeof v === "string" ? v : toJson(v);
    return s.length > max ? `${s.slice(0, max)}… (${s.length} chars)` : s;
}
