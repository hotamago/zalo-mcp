/**
 * Session tools for agents: `zalo_refresh_session` (renew the session now) and, optionally,
 * `zalo_check_connection` (one report of everything that decides whether Zalo works, with the exact
 * fix for what does not). Where the domain tools already register their own zalo_check_connection
 * (src/mcp/tools/status.js), it shows this module's report through `getSessionStatus()`
 * (src/core/zalo-client.js, fed by `mcp start`), so only the refresh tool is registered here.
 */

import { z } from "zod";
import { EXTENSION_STEPS } from "../core/browser-session.ts";

import type { RecoveryResult, SessionManager, SessionStatus } from "../core/session-manager.ts";
import type { FrameRelay, RelayStatus } from "./frame-relay.ts";
import type { ToolServer } from "./tools/kit.ts";

/**
 * How the server is running, supplied by `mcp start`.
 */
export interface ServerMode {
    listen: boolean;
    websocketOpen: boolean;
    pollGroups: string[];
    syncServer: { host: string; port: number } | null;
}

export interface SessionToolsDeps {
    manager: SessionManager | null;
    relay?: FrameRelay | null;
    mode?: () => ServerMode;
}

export interface LiveEvents {
    mode: "websocket" | "browser-relay" | "group-polling" | "none";
    dms: boolean;
    fileSends: boolean;
    groupsPolled: number;
    relay: RelayStatus | null;
}

export interface ConnectionReport {
    ok: boolean;
    summary: string;
    session: SessionStatus | null;
    liveEvents: LiveEvents;
    fixes: string[];
}

/**
 * Work out what reaches the server live.
 */
export function liveEventsOf(mode: ServerMode, relay: FrameRelay | null): LiveEvents {
    const relayStatus = relay ? relay.status() : null;
    if (mode.listen && mode.websocketOpen) {
        return { mode: "websocket", dms: true, fileSends: true, groupsPolled: 0, relay: relayStatus };
    }
    if (relayStatus?.live) {
        return {
            mode: "browser-relay",
            dms: true,
            fileSends: true,
            groupsPolled: mode.pollGroups.length,
            relay: relayStatus,
        };
    }
    if (!mode.listen && mode.pollGroups.length) {
        return {
            mode: "group-polling",
            dms: false,
            fileSends: false,
            groupsPolled: mode.pollGroups.length,
            relay: relayStatus,
        };
    }
    return { mode: "none", dms: false, fileSends: false, groupsPolled: 0, relay: relayStatus };
}

/**
 * Build the report and its fixes. Pure: no network, no browser.
 */
export function buildReport(s: SessionStatus | null, mode: ServerMode, relay: FrameRelay | null): ConnectionReport {
    const live = liveEventsOf(mode, relay);
    const fixes: string[] = [];
    const ok = !!(s?.loggedIn && s.lastProbe.ok !== false);
    if (!s) {
        fixes.push("The session manager is not running: restart the MCP server.");
    } else if (!s.loggedIn) {
        const r = s.directRead.lastResult;
        if (s.extensionNeeded)
            fixes.push(
                r?.message || `Only the browser extension can deliver the session on this system. ${EXTENSION_STEPS}`,
            );
        else if (r && !r.ok && r.message) fixes.push(r.message);
        else
            fixes.push(
                "Sign in at https://chat.zalo.me in Chrome (the server reads that session by itself), or run: javis-zalo login",
            );
    } else if (s.lastProbe.ok === false) {
        fixes.push(
            `The session is refused (${s.lastProbe.error}). Call zalo_refresh_session with openBrowser: true, or open https://chat.zalo.me and sign in; the server picks the new session up by itself.`,
        );
    }
    if (s?.lastRecovery && s.lastRecovery.ok === false && !ok) fixes.push(`Last recovery: ${s.lastRecovery.message}`);
    if (live.relay?.kickedAt && !live.relay.live) {
        fixes.push(
            "Zalo told the Zalo Web tab that another connection took over: reload https://chat.zalo.me (and run only one listener per account).",
        );
    }
    if (ok && live.mode === "group-polling") {
        fixes.push(
            `New DMs and non-image file sends need a live connection. Without kicking Zalo Web: ${EXTENSION_STEPS} Keep the chat.zalo.me tab open (it relays its own connection).`,
        );
    }
    if (ok && live.mode === "none" && !mode.listen) {
        fixes.push(
            "Nothing arrives live: list groups to poll in ~/.zalo-agent-cli/mcp-config.json (pollGroups) or --poll-groups, and/or install the extension to relay the Zalo Web tab. " +
                EXTENSION_STEPS,
        );
    }
    if (live.relay && live.relay.errors > 0 && live.relay.lastError && !live.relay.live)
        fixes.push(`Relay errors: ${live.relay.lastError}`);

    const who = s?.name || s?.ownId || "nobody";
    const from =
        s?.origin === "browser" && s.browser.browser
            ? `browser ${s.browser.browser}/${s.browser.profile} (${s.browser.method})`
            : s?.origin || "-";
    const summary = s?.loggedIn
        ? `${ok ? "Working" : "Refused"}: ${who}, session from ${from}; live events: ${live.mode} (DMs ${live.dms ? "yes" : "no"}, file sends ${live.fileSends ? "yes" : "no"})`
        : "Not logged in";
    return { ok, summary, session: s, liveEvents: live, fixes };
}

const ok = (result: unknown): { content: Array<{ type: "text"; text: string }> } => ({
    content: [{ type: "text", text: JSON.stringify(result) }],
});

/** set by `mcp start` once the session manager exists */
let shared: SessionToolsDeps = { manager: null, relay: null };

/**
 * Hand the running session manager, relay and mode to the tools (called by `mcp start`), so
 * `registerSessionTools(server)` needs no arguments where the other tools are registered.
 */
export function setSessionToolDeps(deps: SessionToolsDeps) {
    shared = { ...deps };
}

const defaultMode = (): ServerMode => ({ listen: false, websocketOpen: false, pollGroups: [], syncServer: null });

/**
 * Register the session tools on an MCP server.
 * @param explicit - defaults to what `mcp start` registered (read at call time)
 * @param opts - check: also register zalo_check_connection (off by default: the domain tools own that name)
 */
export function registerSessionTools(
    server: ToolServer,
    explicit: SessionToolsDeps | null = null,
    opts: { check?: boolean } = {},
) {
    const current = (): Required<SessionToolsDeps> => {
        const d = explicit || shared;
        return { manager: d.manager || null, relay: d.relay || null, mode: d.mode || defaultMode };
    };

    if (opts.check)
        server.registerTool(
            "zalo_check_connection",
            {
                title: "Check Zalo Connection",
                description:
                    "Diagnose the Zalo connection in one call: who is logged in, where the session comes from (read from " +
                    "the browser profile on disk, saved credentials, or the browser extension), whether it still works, when " +
                    "it was last refreshed, and what arrives live (DMs, file sends, polled groups). Returns `fixes`: the exact " +
                    "steps for whatever does not work. Call this first when any Zalo tool fails. Sends one light request to " +
                    "Zalo; never opens a browser.",
                inputSchema: z.object({
                    probe: z
                        .boolean()
                        .default(true)
                        .describe("Check the session with one light request (default true)"),
                }),
                annotations: { readOnlyHint: true },
            },
            async ({ probe }) => {
                const deps = current();
                if (deps.manager && probe) await deps.manager.probe();
                return ok(buildReport(deps.manager ? deps.manager.status() : null, deps.mode(), deps.relay));
            },
        );

    server.registerTool(
        "zalo_refresh_session",
        {
            title: "Refresh Zalo Session",
            description:
                "Renew the Zalo session now instead of waiting for the automatic refresh: read the session from the " +
                "browser again and log in with it, then check it. With openBrowser: true and a still-dead session, open " +
                "https://chat.zalo.me in the browser and wait (up to the configured timeout, 120 s by default) for it to " +
                "write a working session, e.g. after the user signs in. Returns the steps taken and the new status.",
            inputSchema: z.object({
                openBrowser: z
                    .boolean()
                    .default(false)
                    .describe("If the session is still dead, open chat.zalo.me in the browser and wait for a new one"),
            }),
        },
        async ({ openBrowser }) => {
            const deps = current();
            const m = deps.manager;
            if (!m)
                return {
                    content: [{ type: "text", text: "Error: the session manager is not running" }],
                    isError: true,
                };
            const refreshed = await m.refresh({ force: true });
            let probe = await m.probe();
            let recovery: RecoveryResult | null = null;
            if (!probe.ok) {
                recovery = await m.recover(new Error(probe.error || "session check failed"), { openBrowser });
                probe = await m.probe();
            }
            return ok({ ok: probe.ok, refreshed, recovery, report: buildReport(m.status(), deps.mode(), deps.relay) });
        },
    );
}
