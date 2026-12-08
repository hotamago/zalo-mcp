/**
 * zalo_check_connection: one call that says whether the server can talk to Zalo right now, as whom, in which mode,
 * and what to do when something is off. Self-diagnosis beats a bare "Error" in the middle of a task.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import * as zaloClient from "../../core/zalo-client.ts";
import { isListening } from "../../core/send-files.ts";
import { confirmRequired, describeError, ok } from "./kit.ts";

import type { ToolContext } from "./action-tool.ts";

import type { ToolResult, ToolServer } from "./kit.ts";

/**
 * Installed zca-js version.
 */
function zcaVersion(): string | null {
    try {
        const dist = dirname(fileURLToPath(import.meta.resolve("zca-js")));
        return JSON.parse(readFileSync(join(dist, "..", "package.json"), "utf-8")).version || null;
    } catch {
        return null;
    }
}

/**
 * Build the status report. Exported for tests.
 */
export async function connectionStatus(
    ctx: ToolContext,
    opts: { probe?: boolean; toolNames?: string[] } = {},
): Promise<Record<string, unknown>> {
    const fixes: string[] = [];
    const loggedIn = zaloClient.isLoggedIn();
    const report: Record<string, unknown> = {
        loggedIn,
        ownId: zaloClient.getOwnId() || null,
        zcaJs: zcaVersion(),
        confirmWrites: confirmRequired(ctx.config),
    };

    const sessionStatus = zaloClient.getSessionStatus;
    if (typeof sessionStatus === "function") {
        try {
            report.session = await sessionStatus();
        } catch (e) {
            report.session = { error: describeError(e).message };
        }
    }

    if (loggedIn) {
        let api = null;
        try {
            api = ctx.api();
        } catch {
            api = null;
        }
        report.listener = isListening(api) ? "connected (live messages, DMs and file sends)" : "off (HTTP only)";
        if (opts.probe !== false && api) {
            const t0 = Date.now();
            try {
                const info = await api.fetchAccountInfo();
                const p = info?.profile || info || {};
                report.account = { name: p.displayName || p.zaloName || null, userId: p.userId || null };
                report.probeMs = Date.now() - t0;
                report.working = true;
            } catch (e) {
                const d = describeError(e);
                report.working = false;
                report.probeError = d.message;
                fixes.push(d.remediation);
            }
        }
    } else {
        report.working = false;
        fixes.push(
            "Not logged in. Open https://chat.zalo.me signed in, in the browser the server reads (or with the companion " +
                "extension installed), or run `javis-zalo login` and scan the QR code. Then call zalo_check_connection again.",
        );
    }

    const cache = ctx.nameCache;
    report.nameCache = cache ? { ready: !!cache.ready, size: cache._cache?.size ?? null } : null;
    if (cache && !cache.ready && loggedIn)
        fixes.push("Thread names still loading; zalo_search_threads works once ready (a few seconds).");
    if (ctx.historyStore?.size) {
        report.history = { messages: ctx.historyStore.size(), threads: ctx.historyStore.threadIds?.().length ?? null };
    }
    if (ctx.syncLog?.status) {
        try {
            report.sync = ctx.syncLog.status(null, null);
        } catch {
            // optional
        }
    }
    if (opts.toolNames) report.tools = opts.toolNames;
    report.fix = fixes.length ? fixes : null;
    return report;
}

/**
 * Register zalo_check_connection.
 * @param toolNames - Registered tool names, for the report
 */
export function registerStatusTool(server: ToolServer, ctx: ToolContext, toolNames: () => string[]): void {
    server.registerTool(
        "zalo_check_connection",
        {
            title: "Check Zalo Connection",
            description:
                "Whether the server can use Zalo now: logged in as whom, a live probe, listener mode (live/HTTP only), " +
                "session source, name cache, captured history, confirmation mode, and the exact fix when something is " +
                "wrong. Call it first when a tool fails with a session or login error.",
            inputSchema: z.object({
                probe: z
                    .boolean()
                    .optional()
                    .describe("Make one light request to Zalo to prove the session works (default true)"),
            }),
        },
        /** @param input @returns */
        async ({ probe }: { probe?: boolean }): Promise<ToolResult> =>
            ok(await connectionStatus(ctx, { probe, toolNames: toolNames?.() })),
    );
}
