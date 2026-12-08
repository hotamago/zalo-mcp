/**
 * Registers the domain tools (one per area of Zalo), the zca-js escape hatch and the connection check.
 * The original tools (messages, history, files, reactions, labels, join requests) stay in ../mcp-tools.js.
 */

import { registerActionTool } from "./action-tool.ts";
import { accountTool, businessTool } from "./account.ts";
import { registerApiCallTool } from "./api-call.ts";
import { boardTool } from "./board.ts";
import { contactsTool } from "./contacts.ts";
import { conversationsTool } from "./conversations.ts";
import { groupTool } from "./groups.ts";
import { messageTool, sendTool } from "./messages.ts";
import { registerStatusTool } from "./status.ts";

import type { ToolContext, ActionToolSpec } from "./action-tool.ts";
import type { ToolServer } from "./kit.ts";

/** Every action tool, in the order they are listed to the client. */
export const ACTION_TOOLS: ActionToolSpec[] = [
    messageTool,
    sendTool,
    conversationsTool,
    groupTool,
    contactsTool,
    boardTool,
    accountTool,
    businessTool,
];

/**
 * Register the domain tools.
 * @param toolNames - Names registered so far (for zalo_check_connection)
 */
export function registerDomainTools(server: ToolServer, ctx: ToolContext, toolNames: () => string[]): void {
    registerStatusTool(server, ctx, toolNames);
    for (const spec of ACTION_TOOLS) registerActionTool(server, spec, ctx);
    registerApiCallTool(server, ctx);
}
