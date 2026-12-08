/**
 * MCP tool registrations for Zalo.
 *
 * Here: the message tools (zalo_get_messages, zalo_get_history, zalo_search_history, zalo_send_message,
 * zalo_send_typing, zalo_send_file, zalo_add_reaction, zalo_list_threads, zalo_search_threads, zalo_mark_read,
 * zalo_view_media, zalo_get_group_joins, zalo_list_join_requests, zalo_review_join_requests, zalo_get_labels,
 * zalo_fetch_group_history). In ./tools/: one tool per area (zalo_message, zalo_send, zalo_conversations,
 * zalo_group, zalo_contacts, zalo_board, zalo_account, zalo_business), zalo_call_api for any zca-js method, and
 * zalo_check_connection.
 *
 * Every tool that sends, changes or deletes takes `is_user_confirm` and returns a draft until the user approved it
 * (mcp-config.json "confirmWrites": false turns that off for an unattended bot). `disabledTools` in the config hides
 * tools by name.
 */

import { z } from "zod";
import { downloadMedia, openFile } from "./media-downloader.ts";
import { parseTimeBoundary } from "./history-store.ts";
import { ADMIN_HINT, pendingFromApi, reviewOutcomes } from "./join-requests.ts";
import { createLabelReader, labelsOfThread } from "./labels.ts";
import { REACTIONS, reactToMessage } from "./reactions.ts";
import { MAX_FILES_PER_SEND, sendFileFromOutbox } from "./send-file.ts";
import { OUTBOX_DIR } from "../core/send-files.ts";
import { getApi, getOwnId, isLoggedIn } from "../core/zalo-client.ts";
import { toHistoryMessage } from "./message-normalize.ts";
import { copyFileSync, existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { fetchGroupHistory } from "./group-history.ts";
import {
    clean,
    confirmField,
    confirmRequired,
    fail,
    failFrom,
    gate,
    ok as okResult,
    threadTypeSchema,
} from "./tools/kit.ts";
import { makeContext, preview } from "./tools/action-tool.ts";
import { buildMentions, findMessage, quoteOf, requireMessage } from "./tools/messages.ts";
import { registerDomainTools } from "./tools/index.ts";
import { registerSessionTools } from "./session-tools.ts";
import { isSelfAlias, knownCloudId, ownCloudId, resolveSelf } from "./tools/self-chat.ts";
import { errorMessage } from "../utils/errors.ts";
import type { API, MessageContent, Style, Urgency } from "zca-js";
import type { SyncStatus } from "./sync-log.ts";
import type { ToolResult, ToolServer } from "./tools/kit.ts";
import type { McpConfig } from "./mcp-config.ts";
import type { MessageBuffer } from "./message-buffer.ts";
import type { ThreadFilter } from "./thread-filter.ts";
import type { ThreadNameCache } from "./thread-name-cache.ts";
import type { HistoryStore } from "./history-store.ts";
import type { GroupJoinLog } from "./group-joins.ts";
import type { SyncLog } from "./sync-log.ts";

/**
 * Text style codes zca-js accepts in `sendMessage({ msg, styles })` (TextStyle): bold, italic, underline,
 * strikethrough, red, orange, yellow, green, small, big, bullet list, numbered list.
 */
export const STYLE_CODES = [
    "b",
    "i",
    "u",
    "s",
    "c_db342e",
    "c_f27806",
    "c_f7b503",
    "c_15a85f",
    "f_13",
    "f_18",
    "lst_1",
    "lst_2",
];
const MAX_STYLES = 100;

/**
 * Wrap a result object into MCP tool content format.
 */
function ok(result: object): ToolResult {
    return okResult(result);
}

/**
 * Wrap an error message into MCP tool error content format.
 */
function err(message: string): ToolResult {
    return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

/**
 * Annotate each message with its thread's display name (per-message, so it works for
 * both single-thread and cross-thread result sets).
 * @returns the same messages, enriched
 */
function enrichThreadNames<M extends { threadId: string; threadName?: string }>(
    messages: M[],
    nameCache: ThreadNameCache | null | undefined,
): M[] {
    if (!nameCache) return messages;
    for (const msg of messages) {
        const info = nameCache.get(msg.threadId);
        if (info) msg.threadName = info.name;
    }
    return messages;
}

/**
 * Register all Zalo MCP tools on the server.
 * @param api - zca-js API instance
 * @param config - MCP config
 * @param nameCache - Thread name cache
 * @param historyStore - Message history store
 * @param joinLog - Group join log
 * @param syncLog - Live-connection coverage, reported as `sync` by the read tools
 */
export function registerTools(
    rawServer: ToolServer,
    api: API | null,
    buffer: MessageBuffer,
    filter: ThreadFilter,
    config: Partial<McpConfig> | null | undefined,
    nameCache?: ThreadNameCache | null,
    historyStore?: HistoryStore | null,
    joinLog?: GroupJoinLog | null,
    syncLog?: SyncLog | null,
) {
    config = config || {};
    const maxPerPoll = config.limits?.maxMessagesPerPoll ?? 20;
    const disabled = new Set(Array.isArray(config.disabledTools) ? config.disabledTools : []);
    const registered: string[] = [];
    // Same surface as McpServer.registerTool, minus the tools the config disables.
    const server: ToolServer = {
        registerTool(name, spec, fn) {
            if (disabled.has(name)) return undefined;
            registered.push(name);
            return rawServer.registerTool(name, spec, fn);
        },
    };

    /**
     * The API instance to call now. After a reconnect the server logs in again and the listener moves
     * to a NEW instance (src/commands/mcp.js); the one passed in here belongs to the dropped session,
     * so a tool that kept calling it could report success for a message Zalo never delivered (Javis
     * report, 22/10/2026: replies in the bot's history that never reached the customer).
     */
    const live = () => (isLoggedIn() || !api ? getApi() : api);
    const ctx = makeContext({ api: live, config, nameCache, buffer, historyStore, joinLog, syncLog });

    /** Thread names load at startup; if that failed (no session yet), load them on first use. */
    async function ensureNames() {
        if (nameCache && !nameCache.ready && isLoggedIn()) {
            try {
                await nameCache.init(live());
            } catch {
                // the tool reports what it can
            }
        }
    }

    /**
     * Coverage of a read (1.5.0): whether every message of the period could be here. Omitted when the
     * server runs without a sync log (tests, old wiring).
     * @param from - window start (ms)
     * @param to - window end (ms)
     */
    const syncOf = (from: number | null, to: number | null) => (syncLog ? syncLog.status(from, to) : undefined);
    const oldestTs = (messages: { timestamp?: number }[]) => (messages.length ? (messages[0].timestamp ?? null) : null);

    // --- zalo_get_messages ---
    server.registerTool(
        "zalo_get_messages",
        {
            title: "Get Zalo Messages",
            description:
                "Get messages from Zalo threads (DMs and groups). Returns buffered messages since last read. Use 'since' cursor from previous response for incremental polling. Messages sent from this account (by hand on a phone, or by you) carry isSelf: true; do not answer them as if a contact wrote them. Messages that arrived while the connection was down and came back with Zalo's replay carry recovered: true." +
                " Every result carries `sync`: if `sync.complete` is false, the connection was down during part of the period and a message from then may be missing here, so do not conclude the contact did not reply (or approved): keep any step that waits on a reply on hold and tell the owner.",
            inputSchema: z.object({
                threadId: z.string().optional().describe("Thread ID to read from. Omit for all watched threads."),
                since: z.number().int().min(0).default(0).describe("Cursor from previous read for incremental polling"),
                limit: z.number().int().min(1).max(100).default(maxPerPoll).describe("Max messages to return"),
            }),
        },
        async ({ threadId, since, limit }) => {
            try {
                const result: ReturnType<MessageBuffer["read"]> & { sync?: SyncStatus } = buffer.read(
                    threadId,
                    since,
                    limit,
                );
                result.sync = syncOf(null, null);
                // Enrich messages with thread name from cache
                if (nameCache) {
                    for (const msg of result.messages) {
                        const info = nameCache.get(msg.threadId);
                        if (info) msg.threadName = info.name;
                    }
                }
                return ok(result);
            } catch (e) {
                return failFrom(e, "zalo_get_messages");
            }
        },
    );

    // --- zalo_send_message ---
    server.registerTool(
        "zalo_send_message",
        {
            title: "Send Zalo Message",
            description:
                "Send a text message to a Zalo thread (DM or group). threadType: 0=DM(User), 1=Group; omit to detect it. " +
                "Reply to a message with replyToMsgId (it must be known: from zalo_get_messages / zalo_get_history). " +
                "Tag people in a group with mentions: write @Name in the text and pass { userId, name } (or pos/len); " +
                'userId "-1" with name "All" tags everyone. urgency marks it important/urgent; ttlMs makes it ' +
                "self-destruct. Needs is_user_confirm=true after the user approved the exact text and destination. " +
                "Optional `styles` format parts of the text: each is { start, len, st } with positions in UTF-16 units " +
                "(as JavaScript counts) and st one of b (bold), i (italic), u (underline), s (strikethrough), " +
                "c_db342e (red), c_f27806 (orange), c_f7b503 (yellow), c_15a85f (green), f_13 (small), f_18 (big), " +
                "lst_1 (bullet list), lst_2 (numbered list).",
            inputSchema: z.object({
                threadId: z.string().describe('Thread ID to send message to ("self" = your own cloud chat)'),
                text: z.string().min(1).describe("Message text to send"),
                threadType: threadTypeSchema,
                replyToMsgId: z.string().optional().describe("Reply to (quote) this message id"),
                mentions: z
                    .array(
                        z.object({
                            userId: z.string().describe('Who to tag ("-1" = everyone)'),
                            name: z.string().optional().describe("The name as written after @ in the text"),
                            pos: z
                                .number()
                                .int()
                                .min(0)
                                .optional()
                                .describe("Or: position of the tag in the text (UTF-16)"),
                            len: z.number().int().min(1).optional().describe("And its length"),
                        }),
                    )
                    .max(100)
                    .optional()
                    .describe("Tag people (groups)"),
                urgency: z
                    .enum(["normal", "important", "urgent"])
                    .optional()
                    .describe("Mark the message important or urgent"),
                ttlMs: z.number().int().min(0).optional().describe("Self-destruct after this many ms"),
                is_user_confirm: confirmField(),
                styles: z
                    .array(
                        z.object({
                            start: z.number().int().min(0),
                            len: z.number().int().min(1),
                            st: z.enum(STYLE_CODES),
                        }),
                    )
                    .max(MAX_STYLES)
                    .optional()
                    .describe("Text styles: [{ start, len, st }], positions in UTF-16 units"),
            }),
        },
        async ({ threadId, text, threadType, styles, replyToMsgId, mentions, urgency, ttlMs, is_user_confirm }) => {
            try {
                if (isSelfAlias(threadId)) [threadId, threadType] = [await resolveSelf(live(), threadId), 0];
                const type = ctx.threadType(threadId, threadType);
                // A style past the end of the text is dropped rather than sent: Zalo rejects the whole message.
                const kept = (styles || []).filter((x) => x.start + x.len <= text.length);
                const quoted = replyToMsgId ? requireMessage(ctx, replyToMsgId, threadId) : null;
                const tags = mentions?.length ? buildMentions(text, mentions, nameCache) : [];
                const urgencyCode = urgency === "important" ? 1 : urgency === "urgent" ? 2 : 0;
                const held = gate(
                    config,
                    is_user_confirm,
                    "Gửi tin nhắn Zalo",
                    ctx.label(threadId, type),
                    clean({
                        text,
                        replyTo: quoted
                            ? `${quoted.senderName || quoted.senderId}: ${preview(quoted.text || quoted.type, 300)}`
                            : undefined,
                        mentions: tags.length
                            ? tags.map((t) => `${text.slice(t.pos, t.pos + t.len)} -> ${t.uid}`)
                            : undefined,
                        urgency: urgencyCode ? urgency : undefined,
                        ttlMs,
                    }),
                );
                if (held) return held;
                const extras = kept.length || quoted || tags.length || urgencyCode || ttlMs;
                const content: string | MessageContent = extras
                    ? clean({
                          msg: text,
                          // st was checked against STYLE_CODES, which are zca-js TextStyle values
                          styles: kept.length ? (kept as Style[]) : undefined,
                          quote: quoted ? quoteOf(quoted) : undefined,
                          mentions: tags.length ? tags : undefined,
                          urgency: (urgencyCode || undefined) as Urgency | undefined,
                          ttl: ttlMs || undefined,
                      })
                    : text;
                const result = await live().sendMessage(content, threadId, type);
                // zca-js before 2.x answered { msgId } directly
                const legacy = result as unknown as { msgId?: string | number } | null;
                const messageId = result?.message?.msgId ?? legacy?.msgId ?? null;
                return ok({ success: true, messageId, threadId, threadType: type });
            } catch (e) {
                return failFrom(e, "zalo_send_message");
            }
        },
    );

    // --- zalo_send_typing ---
    server.registerTool(
        "zalo_send_typing",
        {
            title: "Show Typing in a Zalo Chat",
            description:
                "Show the 'typing...' indicator to the other side of a Zalo thread, as a person writing a reply does. " +
                "It fades after a few seconds on its own; call again every few seconds while still writing. " +
                "threadType: 0=DM(User), 1=Group.",
            inputSchema: z.object({
                threadId: z.string().describe("Thread ID to show the indicator in"),
                threadType: threadTypeSchema,
            }),
        },
        async ({ threadId, threadType }) => {
            try {
                if (isSelfAlias(threadId)) [threadId, threadType] = [await resolveSelf(live(), threadId), 0];
                await live().sendTypingEvent(threadId, ctx.threadType(threadId, threadType));
                return ok({ success: true });
            } catch (e) {
                return failFrom(e, "zalo_send_typing");
            }
        },
    );

    // --- zalo_send_file ---
    server.registerTool(
        "zalo_send_file",
        {
            title: "Send Zalo File",
            description:
                "Send files (xlsx, pdf, docx, zip, mp4, images...) to a Zalo thread, with an optional caption. " +
                "Give absolute paths. Needs is_user_confirm=true after the user approved the files (name, size) and the " +
                `destination; approved files outside ${OUTBOX_DIR} are copied there and sent. With confirmWrites off ` +
                "(unattended bot) only files already in that folder can be sent. " +
                "Fails within about a minute with a clear error if Zalo does not confirm the upload; nothing is sent then. " +
                "threadType: 0=DM(User), 1=Group.",
            inputSchema: z.object({
                threadId: z.string().describe('Thread ID to send to ("self" = your own cloud chat)'),
                paths: z.array(z.string()).min(1).max(MAX_FILES_PER_SEND).describe("Absolute paths of the files"),
                caption: z.string().default("").describe("Text sent with the files"),
                threadType: threadTypeSchema,
                is_user_confirm: confirmField(),
            }),
        },
        async ({ threadId, paths, caption = "", threadType, is_user_confirm }) => {
            try {
                if (isSelfAlias(threadId)) [threadId, threadType] = [await resolveSelf(live(), threadId), 0];
                const type = ctx.threadType(threadId, threadType);
                const files = paths.map((p) => {
                    const full = resolve(String(p));
                    if (!existsSync(full) || !statSync(full).isFile()) throw new Error(`File not found: ${p}`);
                    return { path: full, name: basename(full), bytes: statSync(full).size };
                });
                const held = gate(config, is_user_confirm, "Gửi file Zalo", ctx.label(threadId, type), {
                    files: files.map((f) => `${f.name} (${f.bytes} bytes)`),
                    caption,
                });
                if (held) return held;
                // Approved by the user: stage files from anywhere into the outbox. Without confirmation (bot mode)
                // the outbox rule alone keeps a crafted prompt from mailing out arbitrary files.
                const sendPaths = confirmRequired(config) ? stageInOutbox(files.map((f) => f.path)) : paths;
                // After a re-login the listener lives on a new API instance; its context gets the
                // upload confirmations, so send from that one rather than the one captured here.
                return ok(await sendFileFromOutbox(live(), { threadId, paths: sendPaths, caption, threadType: type }));
            } catch (e) {
                return failFrom(e, "zalo_send_file");
            }
        },
    );

    // --- zalo_add_reaction ---
    server.registerTool(
        "zalo_add_reaction",
        {
            title: "React to a Zalo Message",
            description:
                'Put an emoji reaction on a message in a Zalo thread, or take this account\'s reaction off (reaction: "none"). ' +
                'The contact sees it. Contacts\' own reactions arrive in zalo_get_messages as entries with type "reaction" ' +
                "(reaction.targetMsgId names the message they reacted to; reaction.removed means they took it back). " +
                "threadType: 0=DM(User), 1=Group.",
            inputSchema: z.object({
                threadId: z.string().describe("Thread ID the message is in"),
                msgId: z
                    .string()
                    .describe("Id of the message to react to (`id` in zalo_get_messages, `msgId` in history)"),
                reaction: z
                    .string()
                    .describe(
                        `One of: ${Object.keys(REACTIONS).join(", ")}; or the emoji itself (❤️ 👍 😆 ...); or "none" to remove`,
                    ),
                cliMsgId: z
                    .string()
                    .optional()
                    .describe("The message's cliMsgId. Optional: looked up from the buffer or history when omitted"),
                threadType: threadTypeSchema,
                is_user_confirm: confirmField(),
            }),
        },
        async ({ is_user_confirm, ...args }) => {
            try {
                if (isSelfAlias(args.threadId))
                    Object.assign(args, { threadId: await resolveSelf(live(), args.threadId), threadType: 0 });
                const type = ctx.threadType(args.threadId, args.threadType);
                const target = findMessage(ctx, args.msgId, args.threadId);
                const held = gate(config, is_user_confirm, "Thả cảm xúc Zalo", ctx.label(args.threadId, type), {
                    reaction: args.reaction,
                    onMessage: target ? preview(target.text || target.type, 200) : args.msgId,
                });
                if (held) return held;
                return ok(await reactToMessage(live(), { ...args, threadType: type }, { buffer, historyStore }));
            } catch (e) {
                return failFrom(e, "zalo_add_reaction");
            }
        },
    );

    // --- zalo_list_threads ---
    server.registerTool(
        "zalo_list_threads",
        {
            title: "List Zalo Threads",
            description:
                "List all Zalo threads currently buffered with unread message counts. Useful for discovering active conversations.",
            inputSchema: z.object({
                type: z
                    .enum(["group", "dm", "all"])
                    .default("all")
                    .describe("Filter by thread type: 'dm', 'group', or 'all'"),
            }),
        },
        async ({ type }) => {
            try {
                const stats = buffer.getStats(0);
                // Enrich each stat entry with threadType and thread name
                const enriched = stats.map((t) => {
                    const threadType = buffer.getThreadType(t.threadId) ?? "unknown";
                    const cached = nameCache?.get(t.threadId);
                    return {
                        ...t,
                        threadType,
                        name: cached?.name ?? null,
                        ...(cached?.memberCount !== undefined && { memberCount: cached.memberCount }),
                    };
                });
                const filtered = type === "all" ? enriched : enriched.filter((t) => t.threadType === type);
                return ok({ threads: filtered, total: filtered.length });
            } catch (e) {
                return failFrom(e, "zalo_list_threads");
            }
        },
    );

    // --- zalo_search_threads ---
    server.registerTool(
        "zalo_search_threads",
        {
            title: "Search Zalo Threads",
            description:
                "Search threads (groups/DMs) by name. Uses fuzzy Vietnamese-aware matching. Useful for finding a thread ID by name.",
            inputSchema: z.object({
                query: z.string().min(1).describe("Search keyword (fuzzy match, case-insensitive, accent-insensitive)"),
                type: z
                    .enum(["group", "dm", "all"])
                    .default("all")
                    .describe("Filter by thread type: 'dm', 'group', or 'all'"),
                limit: z.number().int().min(1).max(50).default(10).describe("Max results to return"),
            }),
        },
        async ({ query, type, limit }) => {
            try {
                await ensureNames();
                if (!nameCache?.ready) {
                    return fail(
                        "Thread names are not loaded (no Zalo session yet, or still loading).",
                        "Run zalo_check_connection; or list chats with zalo_conversations action=recent / zalo_group action=list.",
                    );
                }
                const results = nameCache.search(query, type, limit);
                return ok({ results, total: results.length });
            } catch (e) {
                return failFrom(e, "zalo_search_threads");
            }
        },
    );

    // --- zalo_mark_read ---
    server.registerTool(
        "zalo_mark_read",
        {
            title: "Mark Zalo Messages Read",
            description:
                "Discard buffered messages up to and including the given cursor. Use the cursor returned by zalo_get_messages.",
            inputSchema: z.object({
                cursor: z
                    .number()
                    .int()
                    .min(0)
                    .describe("Cursor value returned from a previous zalo_get_messages call"),
            }),
        },
        async ({ cursor }) => {
            try {
                const discarded = buffer.markRead(cursor);
                return ok({ success: true, discarded });
            } catch (e) {
                return failFrom(e, "zalo_mark_read");
            }
        },
    );

    // --- zalo_get_history ---
    server.registerTool(
        "zalo_get_history",
        {
            title: "Get Zalo Message History",
            description:
                "Fetch message history for a Zalo DM or group conversation. Served from history this MCP " +
                "server has captured: seeded from the Zalo server's backfill each time the server (re)connects " +
                "(recent window, ~2 weeks) and growing as new messages arrive. Returns messages oldest→newest, " +
                "each with 'replyTo' (who/what it replies to) and 'mentions' when present. " +
                "Optional filters: 'senderId' (one person), 'since'/'until' (date range). " +
                "To page further back in time, pass the previous response's 'cursor' value as 'lastMsgId'. " +
                "Groups: source 'auto' (default) or 'server' first reads Zalo's cloud message service (HTTP, any age, " +
                "pages back until `since` or `limit` is met) and stores what it gets, so old group messages are " +
                "reachable; 'local' reads only what was captured. The same works for this account's own cloud chat " +
                "(threadId 'self', 'Cloud của tôi'). Other DMs: Zalo has no history API, only what this server " +
                "captured (replay at each connect, ~2 weeks, plus live) is available." +
                " Every result carries `sync`: if `sync.complete` is false, the connection was down during part of the period and a message from then may be missing here, so do not conclude the contact did not reply (or approved): keep any step that waits on a reply on hold and tell the owner.",
            inputSchema: z.object({
                threadId: z.string().describe('Thread ID to fetch history from ("self" = your own cloud chat)'),
                threadType: threadTypeSchema,
                senderId: z.string().optional().nullable().describe("Only messages sent by this user id"),
                since: z
                    .union([z.string(), z.number()])
                    .optional()
                    .nullable()
                    .describe("Only messages at/after this time — 'YYYY-MM-DD', ISO datetime, or epoch ms"),
                until: z
                    .union([z.string(), z.number()])
                    .optional()
                    .nullable()
                    .describe(
                        "Only messages at/before this time — 'YYYY-MM-DD' (inclusive), ISO datetime, or epoch ms",
                    ),
                limit: z.number().int().min(1).max(200).default(50).describe("Max messages to fetch"),
                lastMsgId: z
                    .string()
                    .optional()
                    .nullable()
                    .describe("Cursor: pass the previous response's 'cursor' to page further back in time"),
                source: z
                    .enum(["auto", "local", "server"])
                    .default("auto")
                    .describe("Groups: auto/server fetch from Zalo first, local = captured only. DMs are always local"),
            }),
        },
        async ({ threadId, threadType, senderId, since, until, limit, lastMsgId, source = "auto" }) => {
            try {
                if (!historyStore) {
                    return err("History store unavailable — restart the MCP server.");
                }
                if (isSelfAlias(threadId)) [threadId, threadType] = [await resolveSelf(live(), threadId), 0];
                const type = parseThreadTypeOr(threadType, ctx.threadType(threadId, null));
                let serverNote: string | null = null;
                // Groups, and this account's own cloud chat, have server-side history. The cloud chat is read by
                // asking for the account's own id with isOA; its messages carry the cloud chat's own thread id.
                let isOwnCloud = false;
                if (type === 0 && source !== "local" && isLoggedIn()) {
                    const cloud = knownCloudId() ?? (await ownCloudId(live()).catch(() => null));
                    isOwnCloud = String(threadId) === String(getOwnId()) || (!!cloud && String(threadId) === cloud);
                    if (isOwnCloud && cloud) threadId = cloud;
                }
                if ((type === 1 || isOwnCloud) && source !== "local") {
                    try {
                        const page = await fetchGroupHistory(live(), isOwnCloud ? String(getOwnId()) : threadId, {
                            isOA: isOwnCloud,
                            count: limit,
                            since: parseTimeBoundary(since),
                            until: parseTimeBoundary(until, true),
                            cursor: lastMsgId || null,
                            filter: senderId ? (raw) => String(raw?.data?.uidFrom) === String(senderId) : undefined,
                        });
                        const fetched = page.raws.map((m) => toHistoryMessage(m)).filter((m) => m.msgId);
                        if (fetched.length) historyStore.ingest(threadId, fetched);
                    } catch (e) {
                        if (source === "server") throw e;
                        serverNote = `Zalo server not reached (${errorMessage(e)}); showing captured history only.`;
                    }
                }

                const { messages, cursor, hasMore } = historyStore.query({
                    threadId,
                    senderId: senderId || null,
                    since: parseTimeBoundary(since),
                    until: parseTimeBoundary(until, true),
                    limit,
                    before: lastMsgId || null,
                });

                enrichThreadNames(messages, nameCache);

                const sinceMs = parseTimeBoundary(since);
                return ok({
                    threadId,
                    threadType: type === 0 ? "dm" : "group",
                    ...(serverNote && { warning: serverNote }),
                    count: messages.length,
                    messages,
                    cursor,
                    hasMore,
                    // Window = the asked range. Without `since`: a partial page covers from its oldest message;
                    // the whole thread covers since recording began (so an outage before the one message
                    // we have, when the contact's reply may have come, is still reported).
                    sync: syncOf(
                        sinceMs ?? (lastMsgId || hasMore ? oldestTs(messages) : null),
                        parseTimeBoundary(until, true),
                    ),
                });
            } catch (e) {
                return failFrom(e, "zalo_get_history");
            }
        },
    );

    // --- zalo_search_history ---
    server.registerTool(
        "zalo_search_history",
        {
            title: "Search Zalo Message History",
            description:
                "Search captured message history ACROSS all threads (or one), filtered by sender and/or date " +
                "range. Use this for 'all messages from person X' (their DM + their messages in every group) or " +
                "'everything between two dates'. Returns messages oldest→newest with 'replyTo' and 'mentions'. " +
                "Provide at least one of senderId / since / until (or a threadId) to narrow the search. " +
                "Same coverage limit as zalo_get_history (~2-week replay window + live since server start)." +
                " Every result carries `sync`: if `sync.complete` is false, the connection was down during part of the period and a message from then may be missing here, so do not conclude the contact did not reply (or approved): keep any step that waits on a reply on hold and tell the owner.",
            inputSchema: z.object({
                senderId: z.string().optional().nullable().describe("Only messages sent by this user id"),
                threadId: z
                    .string()
                    .optional()
                    .nullable()
                    .describe("Restrict to one thread; omit to search across all threads"),
                since: z
                    .union([z.string(), z.number()])
                    .optional()
                    .nullable()
                    .describe("Only messages at/after this time — 'YYYY-MM-DD', ISO datetime, or epoch ms"),
                until: z
                    .union([z.string(), z.number()])
                    .optional()
                    .nullable()
                    .describe(
                        "Only messages at/before this time — 'YYYY-MM-DD' (inclusive), ISO datetime, or epoch ms",
                    ),
                limit: z.number().int().min(1).max(200).default(50).describe("Max messages to return"),
                before: z
                    .string()
                    .optional()
                    .nullable()
                    .describe("Cursor: pass the previous response's 'cursor' to page further back in time"),
            }),
        },
        async ({ senderId, threadId, since, until, limit, before }) => {
            try {
                if (!historyStore) {
                    return err("History store unavailable — restart the MCP server.");
                }
                // Parse boundaries first so presence is judged on the parsed value (a valid
                // epoch-0 boundary must not be rejected as "no filter").
                const sinceMs = parseTimeBoundary(since);
                const untilMs = parseTimeBoundary(until, true);
                if (!senderId && !threadId && sinceMs === null && untilMs === null) {
                    return err("Provide at least one filter: senderId, threadId, since, or until.");
                }

                const { messages, cursor, hasMore } = historyStore.query({
                    threadId: threadId || null,
                    senderId: senderId || null,
                    since: sinceMs,
                    until: untilMs,
                    limit,
                    before: before || null,
                });

                enrichThreadNames(messages, nameCache);

                return ok({ count: messages.length, messages, cursor, hasMore, sync: syncOf(sinceMs, untilMs) });
            } catch (e) {
                return failFrom(e, "zalo_search_history");
            }
        },
    );

    // --- zalo_get_group_joins ---
    server.registerTool(
        "zalo_get_group_joins",
        {
            title: "Get Zalo Group Joins",
            description:
                "Who joined a Zalo group and WHEN (exact join time), newest last. Recorded from Zalo's live " +
                "join events while this MCP server is connected (by link, by approval, or added by someone), " +
                "and kept on disk across restarts. Zalo's member list has no join date, so members who " +
                "joined before recording started, or while the server was offline, are not listed. " +
                "In the live feed (zalo_get_messages) each join also appears as a message of type " +
                "'group.join' sent by the newcomer.",
            inputSchema: z.object({
                threadId: z.string().optional().nullable().describe("Group ID; omit for all groups"),
                userId: z.string().optional().nullable().describe("Only this member"),
                since: z
                    .union([z.string(), z.number()])
                    .optional()
                    .nullable()
                    .describe("Only joins at/after this time - 'YYYY-MM-DD', ISO datetime, or epoch ms"),
                until: z
                    .union([z.string(), z.number()])
                    .optional()
                    .nullable()
                    .describe("Only joins at/before this time - 'YYYY-MM-DD' (inclusive), ISO datetime, or epoch ms"),
                limit: z.number().int().min(1).max(500).default(50).describe("Max joins to return (most recent)"),
            }),
        },
        async ({ threadId, userId, since, until, limit }) => {
            try {
                if (!joinLog) return err("Join log unavailable - restart the MCP server.");
                const { joins, total } = joinLog.query({
                    threadId: threadId || null,
                    userId: userId || null,
                    since: parseTimeBoundary(since),
                    until: parseTimeBoundary(until, true),
                    limit,
                });
                const rows = joins.map((r) => ({
                    threadId: r.groupId,
                    groupName: r.groupName || nameCache?.get(r.groupId)?.name || null,
                    userId: r.userId,
                    userName: r.userName,
                    addedBy: r.addedBy,
                    addedByMe: r.addedByMe,
                    time: r.time,
                    timeISO: new Date(r.time).toISOString(),
                }));
                return ok({ count: rows.length, total, joins: rows });
            } catch (e) {
                return failFrom(e, "zalo_get_group_joins");
            }
        },
    );

    // --- zalo_list_join_requests ---
    server.registerTool(
        "zalo_list_join_requests",
        {
            title: "List Zalo Group Join Requests",
            description:
                "People waiting for approval to join a Zalo group (only for groups that require approval). " +
                "Returns each applicant's userId and display name. " +
                ADMIN_HINT +
                " New requests also appear in zalo_get_messages as 'group.join_request' messages.",
            inputSchema: z.object({
                threadId: z.string().describe("Group ID"),
            }),
        },
        async ({ threadId }) => {
            try {
                const { time, requests } = pendingFromApi(await live().getPendingGroupMembers(threadId));
                return ok({
                    threadId,
                    groupName: nameCache?.get(threadId)?.name || null,
                    count: requests.length,
                    requests,
                    time,
                });
            } catch (e) {
                console.error("[mcp-tools] zalo_list_join_requests error:", errorMessage(e));
                return err(`${errorMessage(e)}. ${ADMIN_HINT}`);
            }
        },
    );

    // --- zalo_review_join_requests ---
    server.registerTool(
        "zalo_review_join_requests",
        {
            title: "Approve or Reject Zalo Group Join Requests",
            description:
                "Approve or reject people waiting to join a Zalo group. Use the userIds from " +
                "zalo_list_join_requests. Returns one outcome per person: done, not_pending (no longer " +
                "waiting), already_member, no_permission, or error_<code>. " +
                ADMIN_HINT,
            inputSchema: z.object({
                threadId: z.string().describe("Group ID"),
                userIds: z.array(z.string()).min(1).max(100).describe("Applicants to review"),
                action: z.enum(["approve", "reject"]).describe("approve lets them in, reject turns them away"),
                is_user_confirm: confirmField(),
            }),
        },
        async ({ threadId, userIds, action, is_user_confirm }) => {
            try {
                const ids = [...new Set(userIds.map((u) => String(u).trim()).filter(Boolean))];
                if (!ids.length) return err("No userIds given.");
                const held = gate(
                    config,
                    is_user_confirm,
                    action === "approve" ? "Duyệt vào nhóm" : "Từ chối vào nhóm",
                    ctx.label(threadId, 1),
                    {
                        action,
                        userIds: ids,
                    },
                );
                if (held) return held;
                const res = await live().reviewPendingMemberRequest(
                    { members: ids, isApprove: action === "approve" },
                    threadId,
                );
                const results = reviewOutcomes(res, ids);
                return ok({
                    threadId,
                    action,
                    done: results.filter((r) => r.outcome === "done").length,
                    results,
                });
            } catch (e) {
                console.error("[mcp-tools] zalo_review_join_requests error:", errorMessage(e));
                return err(`${errorMessage(e)}. ${ADMIN_HINT}`);
            }
        },
    );

    // --- zalo_get_labels ---
    const readLabels = createLabelReader({ getLabels: () => live().getLabels() });
    server.registerTool(
        "zalo_get_labels",
        {
            title: "Get Zalo Chat Labels",
            description:
                "The labels (tags) the owner put on chats in the Zalo app, e.g. Family, Friends, Customer. " +
                "With threadId: only the labels that chat carries (empty when none). Without: every label with " +
                "the chats it holds (threadId plus threadType, 0=DM(User), 1=Group). The list is cached for a " +
                "minute; pass refresh: true right after the owner changed labels.",
            inputSchema: z.object({
                threadId: z.string().optional().describe("Thread ID to get the labels of. Omit for every label."),
                refresh: z.boolean().default(false).describe("Ask Zalo again instead of the one-minute cache"),
            }),
        },
        async ({ threadId, refresh }) => {
            try {
                const { labels, version, cached } = await readLabels({ refresh });
                if (threadId) {
                    return ok({ threadId, labels: labelsOfThread(labels, threadId), version, cached });
                }
                return ok({ count: labels.length, labels, version, cached });
            } catch (e) {
                return failFrom(e, "zalo_get_labels");
            }
        },
    );

    // --- zalo_view_media ---
    const mediaConfig: Partial<McpConfig["media"]> = config.media || {};
    server.registerTool(
        "zalo_view_media",
        {
            title: "View Zalo Media",
            description:
                "Download a message's photo, file, video or voice and open it with the system viewer (open=false: only " +
                "download). Works for messages in the live buffer or captured history (read a group with " +
                "zalo_get_history first). Returns the local path. Same as zalo_message action=download.",
            inputSchema: z.object({
                messageId: z
                    .string()
                    .describe("Message id (zalo_get_messages `id` or history `msgId`) with an attachment"),
                threadId: z.string().optional().describe("Thread ID to search in. Omit to search all threads."),
                open: z
                    .boolean()
                    .default(mediaConfig.autoOpen ?? true)
                    .describe("Open media with system viewer"),
            }),
        },
        async ({ messageId, threadId, open }) => {
            try {
                const message = findMessage(ctx, messageId, threadId);
                if (!message) {
                    return fail(
                        `Message ${messageId} is not in the live buffer or captured history.`,
                        "Read the chat first with zalo_get_history (groups fetch from Zalo), then call again.",
                    );
                }
                if (!message.attachment?.url)
                    return fail(
                        `Message ${messageId} (${message.type}) has no attachment.`,
                        "Pick a message whose type is a photo, file, video or voice.",
                    );

                // Use local file if already auto-downloaded, otherwise download now
                let localPath = message.attachment.localPath;
                if (!localPath) {
                    const threadName = nameCache?.get(message.threadId)?.name || null;
                    const result = await downloadMedia(
                        { ...message, id: message.msgId, type: message.attachment.type || message.type },
                        {
                            downloadDir: mediaConfig.downloadDir || undefined,
                            autoOpen: false,
                            threadName,
                            allowedHosts: mediaConfig.allowedHosts,
                        },
                    );
                    localPath = result.path;
                }

                if (open) openFile(localPath);

                return ok({
                    success: true,
                    path: localPath,
                    mediaType: message.type,
                    fileName: message.attachment.description || null,
                });
            } catch (e) {
                return failFrom(e, "zalo_view_media");
            }
        },
    );

    // --- zalo_fetch_group_history --- (HTTP, works with --no-listen)
    server.registerTool(
        "zalo_fetch_group_history",
        {
            title: "Fetch Group History From Zalo",
            description:
                "Ask Zalo's server (HTTP cloud message service, no WebSocket) for a group's messages, any age: the newest " +
                "`count`, or everything back to `since`; continue further back with `cursor`. Stores them in history and " +
                "returns them oldest->newest (with attachment URLs for photos/files). Groups only: Zalo has no HTTP " +
                "history for DMs. zalo_get_history does the same for groups and also filters.",
            inputSchema: z.object({
                groupId: z.string().describe("Group thread id"),
                count: z
                    .number()
                    .int()
                    .min(1)
                    .max(5000)
                    .default(30)
                    .describe("How many messages (newest first, up to 5000)"),
                since: z
                    .union([z.string(), z.number()])
                    .optional()
                    .nullable()
                    .describe("Go back to this time: 'YYYY-MM-DD', ISO datetime or epoch ms"),
                until: z
                    .union([z.string(), z.number()])
                    .optional()
                    .nullable()
                    .describe("Only messages at/before this time"),
                cursor: z.string().optional().nullable().describe("The previous result's cursor, to read further back"),
            }),
        },
        async ({ groupId, count, since, until, cursor }) => {
            try {
                const page = await fetchGroupHistory(live(), groupId, {
                    count,
                    since: parseTimeBoundary(since),
                    until: parseTimeBoundary(until, true),
                    cursor: cursor || null,
                });
                const messages = page.raws.map((m) => toHistoryMessage(m)).filter((m) => m.msgId);
                if (historyStore && messages.length) historyStore.ingest(groupId, messages);
                enrichThreadNames(messages, nameCache);
                return ok({
                    threadId: groupId,
                    threadType: "group",
                    count: messages.length,
                    messages,
                    cursor: page.cursor,
                    more: page.hasMore,
                    reachedSince: page.reachedSince,
                });
            } catch (e) {
                return failFrom(e, "zalo_fetch_group_history");
            }
        },
    );

    // zalo_refresh_session; its report shows through zalo_check_connection (tools/status.js).
    registerSessionTools(server);
    registerDomainTools(server, ctx, () => [...registered]);
}

/**
 * Thread type from an explicit argument, else the fallback.
 */
function parseThreadTypeOr(v: unknown, fallback: 0 | 1): 0 | 1 {
    if (v === 0 || v === "0" || v === "dm" || v === "user") return 0;
    if (v === 1 || v === "1" || v === "group") return 1;
    return fallback;
}

/**
 * Copy files the user approved into the outbox (where zalo_send_file may send from) and return their outbox paths.
 * Files already there are used as they are; a name taken by different content gets a timestamp prefix.
 * @param paths - absolute paths
 * @param outbox - the outbox folder (tests)
 */
export function stageInOutbox(paths: string[], outbox: string = OUTBOX_DIR): string[] {
    mkdirSync(outbox, { recursive: true, mode: 0o700 });
    const base = realpathSync(outbox);
    return paths.map((p) => {
        const full = realpathSync(p);
        if (full.startsWith(base + sep)) return full;
        let target = join(base, basename(full));
        if (existsSync(target) && statSync(target).size !== statSync(full).size) {
            target = join(base, `${Date.now()}-${basename(full)}`);
        }
        copyFileSync(full, target);
        return target;
    });
}
