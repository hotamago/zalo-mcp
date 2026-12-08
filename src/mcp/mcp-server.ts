/**
 * MCP server setup with stdio transport.
 * Creates and connects the McpServer instance for Claude Code integration.
 */

import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools } from "./mcp-tools.ts";
import type { API } from "zca-js";
import type { McpConfig } from "./mcp-config.ts";
import type { MessageBuffer } from "./message-buffer.ts";
import type { ThreadFilter } from "./thread-filter.ts";
import type { ThreadNameCache } from "./thread-name-cache.ts";
import type { HistoryStore } from "./history-store.ts";
import type { GroupJoinLog } from "./group-joins.ts";
import type { SyncLog } from "./sync-log.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, "../../package.json"), "utf8")) as { version: string };

/**
 * Create and start MCP server with stdio transport.
 * All logs MUST use console.error() — stdout is reserved for MCP protocol.
 * @param api - zca-js API instance
 * @param config - MCP config
 * @param nameCache - Thread name cache
 * @param historyStore - Message history store
 * @param joinLog - Group join log
 * @param syncLog - Live-connection coverage
 */
export async function createMCPServer(
    api: API | null,
    buffer: MessageBuffer,
    filter: ThreadFilter,
    config: McpConfig,
    nameCache?: ThreadNameCache | null,
    historyStore?: HistoryStore | null,
    joinLog?: GroupJoinLog | null,
    syncLog?: SyncLog | null,
): Promise<McpServer> {
    const server = new McpServer({
        name: "javis-zalo",
        version: pkg.version,
    });

    registerTools(server, api, buffer, filter, config, nameCache, historyStore, joinLog, syncLog);

    const transport = new StdioServerTransport();
    await server.connect(transport);

    console.error("[mcp-server] MCP server connected via stdio transport");

    return server;
}
