/**
 * The MCP tools as a test calls them. Imports registerTools, so it loads the modules that read
 * HOME at import time: tests that move HOME first must not import this file.
 */
import type { API } from "zca-js";
import type { McpConfig } from "../src/mcp/mcp-config.ts";
import type { MessageBuffer } from "../src/mcp/message-buffer.ts";
import type { ThreadFilter } from "../src/mcp/thread-filter.ts";
import type { ThreadNameCache } from "../src/mcp/thread-name-cache.ts";
import type { HistoryStore } from "../src/mcp/history-store.ts";
import { registerTools } from "../src/mcp/mcp-tools.ts";
import { fake, toolRecorder } from "./support.ts";

/** The handlers registerTools sets up on `api` (empty buffer, filter and config unless given). */
export function mcpTools(
    api: object,
    {
        buffer = {},
        config = {},
        nameCache = null,
        historyStore = null,
    }: { buffer?: object; config?: Partial<McpConfig>; nameCache?: object | null; historyStore?: object | null } = {},
) {
    const { server, handlers, specs } = toolRecorder();
    registerTools(
        server,
        fake<API>(api),
        fake<MessageBuffer>(buffer),
        fake<ThreadFilter>({}),
        config,
        fake<ThreadNameCache | null>(nameCache),
        fake<HistoryStore | null>(historyStore),
        null,
        null,
    );
    return { handlers, specs };
}
