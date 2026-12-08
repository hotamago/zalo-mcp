/**
 * Unified listener — combines message, friend, and group events in one WebSocket connection.
 * Production-ready with auto-reconnect and re-login.
 */

import { appendFileSync, mkdirSync, existsSync } from "fs";
import { resolve, join } from "path";
import { getApi, autoLogin, clearSession } from "../core/zalo-client.ts";
import { success, error, info, warning } from "../utils/output.ts";
import type { Command } from "commander";
import { FriendEventType, type API } from "zca-js";

/** One line of `listen` output (JSON mode, JSONL save, webhook body). */
interface ListenEvent {
    event: string;
    threadId: string;
    isSelf: boolean;
    [field: string]: unknown;
}
import { errorMessage } from "../utils/errors.ts";

/** Thread types matching zca-js ThreadType enum */
const THREAD_USER = 0;
const THREAD_GROUP = 1;

/** Friend event type → readable label (matches zca-js FriendEventType enum order) */
const FRIEND_EVENT_LABELS: Readonly<Record<number, string>> = {
    0: "friend_added",
    1: "friend_removed",
    2: "friend_request",
    3: "undo_request",
    4: "reject_request",
    5: "seen_request",
    6: "blocked",
    7: "unblocked",
};

/** Zalo close code for duplicate web session */
const CLOSE_DUPLICATE = 3000;

export function registerListenCommand(program: Command) {
    program
        .command("listen")
        .description(
            "Listen for all Zalo events (messages, friend requests, group events) via one WebSocket. Auto-reconnect enabled.",
        )
        .option(
            "-e, --events <types>",
            "Comma-separated event types: message,friend,group,reaction (default: message,friend)",
            "message,friend",
        )
        .option("-f, --filter <type>", "Message filter: user (DM only), group (groups only), all", "all")
        .option("-w, --webhook <url>", "POST each event as JSON to this URL (for n8n, Make, etc.)")
        .option("--no-self", "Exclude self-sent messages")
        .option("--auto-accept", "Auto-accept incoming friend requests")
        .option("--save <dir>", "Save messages locally as JSONL files (one file per thread, e.g. --save ./zalo-logs)")
        .action(
            async (opts: {
                events: string;
                filter: string;
                webhook?: string;
                self: boolean;
                autoAccept?: boolean;
                save?: string;
            }) => {
                const jsonMode = program.opts().json;
                const startTime = Date.now();
                let reconnectCount = 0;
                let eventCount = 0;
                let shuttingDown = false;
                const enabledEvents = new Set(opts.events.split(",").map((e: string) => e.trim()));

                function uptime() {
                    const s = Math.floor((Date.now() - startTime) / 1000);
                    const h = Math.floor(s / 3600);
                    const m = Math.floor((s % 3600) / 60);
                    return h > 0 ? `${h}h${m}m` : `${m}m${s % 60}s`;
                }

                /** Fire-and-forget webhook POST — never blocks event processing */
                function postWebhook(data: ListenEvent) {
                    if (!opts.webhook) return;
                    fetch(opts.webhook, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(data),
                        signal: AbortSignal.timeout(5000),
                    }).catch((e: unknown) => {
                        console.error(`[listen] Webhook failed: ${errorMessage(e)}`);
                    });
                }

                // Setup save directory if --save flag provided
                let saveDir: string | null = null;
                if (opts.save) {
                    saveDir = resolve(opts.save);
                    if (!existsSync(saveDir)) mkdirSync(saveDir, { recursive: true });
                    info(`Saving messages to: ${saveDir}`);
                }

                /** Append event to JSONL file (one file per threadId) */
                function saveEvent(data: ListenEvent) {
                    if (!saveDir || !data.threadId) return;
                    const filename = `${data.threadId}.jsonl`;
                    const filepath = join(saveDir, filename);
                    const line = JSON.stringify({ ...data, savedAt: new Date().toISOString() }) + "\n";
                    try {
                        appendFileSync(filepath, line, "utf-8");
                    } catch (e) {
                        console.error(`[listen] Save failed: ${errorMessage(e)}`);
                    }
                }

                /** Output event as JSON or human-readable, save locally, then post to webhook */
                function emitEvent(data: ListenEvent, humanMsg: string) {
                    eventCount++;
                    if (jsonMode) {
                        console.log(JSON.stringify(data));
                    } else {
                        info(humanMsg);
                    }
                    saveEvent(data);
                    postWebhook(data);
                }

                /** Attach ALL handlers (data + lifecycle) to current API listener */
                function attachAllHandlers(api: API) {
                    // --- Message events ---
                    if (enabledEvents.has("message")) {
                        api.listener.on("message", async (msg) => {
                            if (opts.filter === "user" && msg.type !== THREAD_USER) return;
                            if (opts.filter === "group" && msg.type !== THREAD_GROUP) return;
                            if (!opts.self && msg.isSelf) return;

                            const rawContent = msg.data.content;
                            const isText = typeof rawContent === "string";
                            const msgType = msg.data.msgType || null;
                            // Build readable display: show type + title/href for non-text
                            let displayContent;
                            if (isText) {
                                displayContent = rawContent;
                            } else if (rawContent && typeof rawContent === "object") {
                                const parts = [msgType || "attachment"];
                                // attachments carry title/href; other content kinds have neither
                                const { title, href } = rawContent as { title?: string; href?: string };
                                if (title) parts.push(`"${title}"`);
                                if (href) parts.push(href);
                                displayContent = `[${parts.join(" | ")}]`;
                            } else {
                                displayContent = `[${msgType || "non-text"}]`;
                            }
                            const data = {
                                event: "message",
                                msgId: msg.data.msgId,
                                cliMsgId: msg.data.cliMsgId,
                                threadId: msg.threadId,
                                type: msg.type,
                                isSelf: msg.isSelf,
                                uidFrom: msg.data.uidFrom || null,
                                dName: msg.data.dName || null,
                                msgType,
                                content: rawContent,
                            };
                            const dir = msg.isSelf ? "→" : "←";
                            const typeLabel = msg.type === THREAD_USER ? "DM" : "GR";
                            emitEvent(
                                data,
                                `${dir} [${typeLabel}] [${msg.threadId}] ${displayContent}  (msgId: ${msg.data.msgId})`,
                            );
                        });
                    }

                    // --- Friend events ---
                    if (enabledEvents.has("friend")) {
                        api.listener.on("friend_event", async (event) => {
                            const label = FRIEND_EVENT_LABELS[event.type] || "friend_unknown";
                            const request = event.type === FriendEventType.REQUEST ? event.data : null;
                            const data = {
                                event: label,
                                threadId: event.threadId,
                                isSelf: event.isSelf,
                                data: event.data,
                            };
                            const humanMsg = request
                                ? `Friend request from ${request.fromUid}: "${request.message || ""}"`
                                : `${label} — ${event.threadId}`;
                            emitEvent(data, humanMsg);

                            // Auto-accept incoming friend requests
                            if (opts.autoAccept && request && !event.isSelf) {
                                try {
                                    await api.acceptFriendRequest(request.fromUid);
                                    success(`Auto-accepted friend request from ${request.fromUid}`);
                                } catch (e) {
                                    error(`Auto-accept failed: ${errorMessage(e)}`);
                                }
                            }
                        });
                    }

                    // --- Group events ---
                    if (enabledEvents.has("group")) {
                        api.listener.on("group_event", (event) => {
                            emitEvent(
                                {
                                    event: `group_${event.type}`,
                                    threadId: event.threadId,
                                    isSelf: event.isSelf,
                                    data: event.data,
                                },
                                `Group: ${event.type} — ${event.threadId}`,
                            );
                        });
                    }

                    // --- Reaction events ---
                    if (enabledEvents.has("reaction")) {
                        api.listener.on("reaction", (reaction) => {
                            if (!opts.self && reaction.isSelf) return;
                            emitEvent(
                                {
                                    event: "reaction",
                                    threadId: reaction.threadId,
                                    isSelf: reaction.isSelf,
                                    isGroup: reaction.isGroup,
                                    data: reaction.data,
                                },
                                `Reaction in ${reaction.threadId}`,
                            );
                        });
                    }

                    // --- Lifecycle events (MUST be on same listener for reconnect to work) ---
                    api.listener.on("connected", () => {
                        if (reconnectCount > 0) {
                            info(`Reconnected (#${reconnectCount}, uptime: ${uptime()}, events: ${eventCount})`);
                        }
                    });

                    api.listener.on("disconnected", (code) => {
                        if (shuttingDown) return;
                        warning(`Disconnected (code: ${code}). Auto-retrying...`);
                    });

                    api.listener.on("closed", async (code) => {
                        // Ctrl+C stops the listener, which fires this event — don't re-login.
                        if (shuttingDown) return;
                        if (code === CLOSE_DUPLICATE) {
                            error("Another Zalo Web session opened. Listener stopped.");
                            process.exit(1);
                        }
                        reconnectCount++;
                        warning(`Connection closed (code: ${code}). Re-login in 5s... (uptime: ${uptime()})`);
                        await new Promise((r) => setTimeout(r, 5000));
                        try {
                            clearSession();
                            await autoLogin(jsonMode);
                            info("Re-login successful. Restarting listener...");
                            // Attach ALL handlers to the NEW api (including lifecycle)
                            const newApi = getApi();
                            attachAllHandlers(newApi);
                            newApi.listener.start({ retryOnClose: true });
                        } catch (e) {
                            error(`Re-login failed: ${errorMessage(e)}. Retrying in 30s...`);
                            await new Promise((r) => setTimeout(r, 30000));
                            try {
                                clearSession();
                                await autoLogin(jsonMode);
                                const retryApi = getApi();
                                attachAllHandlers(retryApi);
                                retryApi.listener.start({ retryOnClose: true });
                                info("Re-login successful on retry.");
                            } catch (e2) {
                                error(`Re-login retry failed: ${errorMessage(e2)}. Exiting.`);
                                process.exit(1);
                            }
                        }
                    });

                    api.listener.on("error", () => {
                        // WS errors are followed by close/disconnect — don't crash
                    });
                }

                // --- Initial start ---
                try {
                    const api = getApi();
                    attachAllHandlers(api);
                    api.listener.start({ retryOnClose: true });

                    info("Listening for Zalo events... Press Ctrl+C to stop.");
                    info(`Events: ${opts.events}`);
                    info("Auto-reconnect enabled.");
                    if (opts.filter !== "all") info(`Message filter: ${opts.filter}`);
                    if (opts.webhook) info(`Webhook: ${opts.webhook}`);
                    if (saveDir) info(`Save dir: ${saveDir} (JSONL per thread)`);
                    if (opts.autoAccept) info("Auto-accept friend requests: ON");
                } catch (e) {
                    error(`Listen failed: ${errorMessage(e)}`);
                    process.exit(1);
                }

                // Keep alive until Ctrl+C
                await new Promise<void>((resolve) => {
                    process.once("SIGINT", () => {
                        shuttingDown = true;
                        try {
                            getApi().listener.stop();
                        } catch (e) {
                            console.error(`[listen] Stop failed: ${errorMessage(e)}`);
                        }
                        info(`Stopped. Uptime: ${uptime()}, events: ${eventCount}, reconnects: ${reconnectCount}`);
                        if (saveDir) info(`Messages saved to: ${saveDir}`);
                        resolve();
                        // Listener + pending timers keep the event loop alive — force exit.
                        process.exit(0);
                    });
                });
            },
        );
}
