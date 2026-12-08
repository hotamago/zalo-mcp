/**
 * Load/save MCP-specific config from ~/.zalo-agent-cli/mcp-config.json.
 */

import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { CONFIG_DIR } from "../core/credentials.ts";

const MCP_CONFIG_FILE = join(CONFIG_DIR, "mcp-config.json");

/** mcp-config.json, merged with the defaults. */
export interface McpConfig {
    watchThreads: string[];
    mode: string;
    triggerKeywords: string[];
    notify: { enabled: boolean; thread: string | null; on: string[]; cooldown: string | number };
    limits: {
        maxMessagesPerPoll: number;
        autoDigestThreshold: number;
        bufferMaxAge: string | number;
        bufferMaxSize: number;
        historyMaxPerThread: number;
        historyBackfillPages: number;
        historyBackfillPageTimeout: string | number;
        /** days a message stays in the history store (default 30) */
        historyKeepDays?: number;
        /** join records kept on disk (default 5000) */
        groupJoinsMax?: number;
        /** --no-listen group poll period (default "90s") */
        groupPollInterval?: string | number;
        /** messages read per group poll (default 30) */
        groupPollCount?: number;
    };
    media: { downloadDir: string | null; autoOpen: boolean; allowedHosts: string[] };
    confirmWrites: boolean;
    disabledTools: string[];
    /** groups polled with --no-listen (the --poll-groups flag adds to it) */
    pollGroups?: string[];
}

/** Default MCP config — sensible defaults for local development */
export function getDefaultConfig(): McpConfig {
    return {
        watchThreads: ["dm:*", "group:*"],
        mode: "manual",
        triggerKeywords: ["@bot"],
        notify: {
            enabled: false,
            thread: null,
            on: ["dm"],
            cooldown: "5m",
        },
        limits: {
            maxMessagesPerPoll: 20,
            autoDigestThreshold: 50,
            bufferMaxAge: "2h",
            bufferMaxSize: 500,
            historyMaxPerThread: 2000, // messages retained per thread in the history store
            historyBackfillPages: 5, // pages of old-message backfill fetched per thread type on connect
            historyBackfillPageTimeout: "8s", // per-page wait for a backfill response
        },
        media: {
            downloadDir: null, // default: ~/.zalo-agent-cli/media/
            autoOpen: true,
            allowedHosts: [], // media hosts trusted besides Zalo's own CDN (zdn.vn, zadn.vn, dlfl.vn, flchat.vn, ...)
        },
        // Tools that change something (send, recall, group/friend/profile changes) return a draft until called again
        // with is_user_confirm=true. false = act at once (an unattended bot); send_file then sends only from outbox/.
        confirmWrites: true,
        disabledTools: [], // tool names to hide from the client, e.g. ["zalo_call_api", "zalo_business"]
    };
}

/**
 * Load MCP config from disk, merged with defaults.
 * @returns MCP config
 */
export function loadMCPConfig(): McpConfig {
    const defaults = getDefaultConfig();
    try {
        const raw = readFileSync(MCP_CONFIG_FILE, "utf-8");
        const saved = JSON.parse(raw) as Partial<McpConfig>;
        // Shallow merge: saved values override defaults
        return {
            ...defaults,
            ...saved,
            notify: { ...defaults.notify, ...saved.notify },
            limits: { ...defaults.limits, ...saved.limits },
            media: { ...defaults.media, ...saved.media },
        };
    } catch {
        // File doesn't exist or invalid JSON — use defaults
        return defaults;
    }
}

/**
 * Save MCP config to disk.
 */
export function saveMCPConfig(config: McpConfig) {
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(MCP_CONFIG_FILE, JSON.stringify(config, null, 2), "utf-8");
}

/**
 * Parse duration string (e.g. "2h", "5m", "30s") to milliseconds.
 * @returns Milliseconds
 */
export function parseDuration(duration: string | number): number {
    if (typeof duration === "number") return duration;
    const match = String(duration).match(/^(\d+)\s*(h|m|s|ms)?$/i);
    if (!match) return 0;
    const value = parseInt(match[1], 10);
    const unit = (match[2] || "ms").toLowerCase();
    const multipliers: Record<string, number> = { h: 3600000, m: 60000, s: 1000, ms: 1 };
    return value * (multipliers[unit] || 1);
}
