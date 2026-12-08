/**
 * MCP server command — starts a Model Context Protocol server over stdio transport.
 * Allows Claude Code and other MCP clients to read/send Zalo messages via tool calls.
 *
 * IMPORTANT: All diagnostic output uses console.error() — stdout is the MCP transport channel.
 */

import {
    getApi,
    getOwnId,
    clearSession,
    setSelfListen,
    isLoggedIn,
    setSessionRecovery,
    setSessionStatusProvider,
} from "../core/zalo-client.ts";
import { SessionManager, type SessionSourceOption } from "../core/session-manager.ts";
import { BROWSER_NAMES, type BrowserName } from "../core/browser-session.ts";
import { setLiveConfirmSource } from "../core/send-files.ts";
import { FrameRelay } from "../mcp/frame-relay.ts";
import { buildReport, setSessionToolDeps } from "../mcp/session-tools.ts";
import { join } from "node:path";
import { CONFIG_DIR } from "../core/credentials.ts";
import { GroupJoinLog, joinRecordsFromEvent, joinToBufferMessage, type JoinRecord } from "../mcp/group-joins.ts";
import {
    joinRequestRecordsFromEvent,
    joinRequestToBufferMessage,
    pendingFromApi,
    type JoinRequestRecord,
} from "../mcp/join-requests.ts";
import { MessageBuffer } from "../mcp/message-buffer.ts";
import { HistoryStore } from "../mcp/history-store.ts";
import { HEARTBEAT_MS, SyncLog } from "../mcp/sync-log.ts";
import { reconnectDelay } from "../mcp/reconnect.ts";
import { ThreadFilter } from "../mcp/thread-filter.ts";
import { loadMCPConfig, parseDuration } from "../mcp/mcp-config.ts";
import {
    normalizeMessage,
    toHistoryMessage,
    type BufferedMessage,
    type HistoryMessage,
} from "../mcp/message-normalize.ts";
import { normalizeReaction } from "../mcp/reactions.ts";
import { normalizeUndo, type UndoEntry } from "../mcp/undo.ts";
import { createMCPServer } from "../mcp/mcp-server.ts";
import { registerTools } from "../mcp/mcp-tools.ts";
import { createHTTPServer } from "../mcp/mcp-http-transport.ts";
import { ZaloNotifier } from "../mcp/notifier.ts";
import { ThreadNameCache } from "../mcp/thread-name-cache.ts";
import { autoDownloadMedia, isDownloadableMedia } from "../mcp/media-downloader.ts";
import { GroupPoller } from "../mcp/group-poller.ts";
import { DEFAULT_SYNC_PORT, loadOrCreateToken, startBrowserSync } from "../mcp/browser-sync.ts";
import type { EventEmitter } from "node:events";
import type { Command } from "commander";
import type { API, Message } from "zca-js";
import { errorMessage } from "../utils/errors.ts";

/** Zalo close code for duplicate web session — fatal, do not retry */
const CLOSE_DUPLICATE = 3000;

/** Reconnect backoff tuning. */
const STABLE_CONNECTION_MS = 60 * 1000; // a connection lasting this long is "healthy"
const THRASH_WARN_AT = 3; // consecutive rapid closes before warning about multi-session conflict

/**
 * History records of `raws` that name a thread and a message, grouped by thread.
 * @param kept - called with each raw message that was kept and its record
 */
function historyByThread(
    raws: readonly Message[],
    kept?: (raw: Message, hm: HistoryMessage) => void,
): Map<string, HistoryMessage[]> {
    const byThread = new Map<string, HistoryMessage[]>();
    for (const raw of raws) {
        const hm = toHistoryMessage(raw);
        if (!hm.threadId || !hm.msgId) continue;
        let list = byThread.get(hm.threadId);
        if (!list) byThread.set(hm.threadId, (list = []));
        list.push(hm);
        kept?.(raw, hm);
    }
    return byThread;
}

export function registerMCPCommands(program: Command) {
    const mcp = program.command("mcp").description("MCP server for AI agent integration");

    mcp.command("extension")
        .description("Write the companion Chrome extension (session sync) to a folder, with this machine's token")
        .requiredOption("--out <dir>", "Target folder, then load it in chrome://extensions > Load unpacked")
        .option(
            "--url <url>",
            "Where the browser reaches `mcp start --browser-sync`",
            `http://127.0.0.1:${DEFAULT_SYNC_PORT}`,
        )
        .action(async (opts: { out: string; url: string }) => {
            const { cpSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
            const { fileURLToPath } = await import("node:url");
            const src = fileURLToPath(new URL("../../extension/", import.meta.url));
            mkdirSync(opts.out, { recursive: true });
            const url = new URL(opts.url);
            for (const f of ["background.js", "content.js", "page-hook.js"]) cpSync(join(src, f), join(opts.out, f));
            // The sync endpoint is the only non-Zalo host the extension may talk to.
            const manifest = JSON.parse(readFileSync(join(src, "manifest.json"), "utf-8"));
            manifest.host_permissions = ["https://*.zalo.me/*", `${url.protocol}//${url.hostname}/*`];
            writeFileSync(join(opts.out, "manifest.json"), JSON.stringify(manifest, null, 4) + "\n");
            const cfg = { url: `${url.origin}/zalo/session`, token: loadOrCreateToken() };
            writeFileSync(join(opts.out, "config.js"), `self.ZALO_MCP = ${JSON.stringify(cfg)};\n`);
            console.error(`Extension written to ${opts.out}`);
        });

    mcp.command("start")
        .description("Start MCP server (stdio or HTTP transport)")
        .option("--config <path>", "Config file path (default: ~/.zalo-agent-cli/mcp-config.json)")
        .option("--http <port>", "Use HTTP transport on specified port (default: stdio)")
        .option("--auth <token>", "Bearer token for HTTP auth (only with --http)")
        .option("--host <address>", "HTTP bind address (default: 127.0.0.1, only with --http)")
        .option("--no-self", "Keep this account's own messages out of the live feed (before 1.3.0 behaviour)")
        .option(
            "--no-listen",
            "Do not open Zalo's WebSocket, so a Zalo Web tab on the same account keeps working. " +
                "Sends go over HTTP; new group messages are polled (pollGroups). DMs and file sends are unavailable.",
        )
        .option(
            "--browser-sync [port]",
            `Accept the Zalo Web session pushed by the companion Chrome extension (default port ${DEFAULT_SYNC_PORT})`,
        )
        .option(
            "--browser-sync-host <address>",
            "Bind address for --browser-sync (default 127.0.0.1; e.g. this machine's Tailscale IP when the browser is on another device)",
        )
        .option("--poll-groups <ids>", "Comma-separated group ids to poll with --no-listen (adds to pollGroups)")
        .option(
            "--session <source>",
            "Where the session comes from: auto (browser profile on disk, then saved credentials, then the extension), " +
                "browser, saved or extension",
            "auto",
        )
        .option(
            "--browser <name>",
            `Browser to read the session from: auto or one of ${BROWSER_NAMES.join(", ")}`,
            "auto",
        )
        .option(
            "--profile <dir>",
            "Browser profile folder (e.g. Default, 'Profile 1'); auto = the signed-in one used last",
            "auto",
        )
        .option("--no-browser-open", "Never open chat.zalo.me in the browser to renew a dead session")
        .option("--refresh-interval <duration>", "How often the browser session is read again (e.g. 10m)", "10m")
        .option("--probe-interval <duration>", "How often the session is checked and kept alive (e.g. 5m)", "5m")
        .option(
            "--no-sync-server",
            "With --no-listen, do not start the local endpoint the extension posts the session and relayed frames to",
        )
        .action(
            async (opts: {
                config?: string;
                http?: string;
                auth?: string;
                host?: string;
                self: boolean;
                listen: boolean;
                browserSync?: string | true;
                browserSyncHost?: string;
                pollGroups?: string;
                session: string;
                browser: string;
                profile: string;
                browserOpen: boolean;
                refreshInterval: string;
                probeInterval: string;
                syncServer: boolean;
            }) => {
                // Perform login explicitly here — preAction hook skips "mcp".
                // jsonMode=true: Auto-login banner must not touch stdout (JSON-RPC).
                // selfListen: a join event where THIS account added the member is "self" to zca-js and
                // would be dropped. Own chat messages go to the live buffer flagged isSelf (see below).
                setSelfListen(true);
                const sources: readonly SessionSourceOption[] = ["auto", "browser", "saved", "extension"];
                const source = sources.find((s) => s === opts.session);
                if (!source) {
                    console.error(`[mcp] --session must be one of ${sources.join(", ")}`);
                    process.exit(1);
                }
                // One session for the whole process, renewed proactively and recovered when Zalo refuses it.
                const manager = new SessionManager({
                    source,
                    // an unknown name comes back from the browser read as an error, as before
                    browser: opts.browser as BrowserName | "auto",
                    profile: opts.profile,
                    openBrowser: opts.browserOpen !== false,
                    // With its own WebSocket the server keeps its session; next to Zalo Web it follows the browser's.
                    reloginOnChange: opts.listen === false,
                    refreshIntervalMs: parseDuration(opts.refreshInterval),
                    probeIntervalMs: parseDuration(opts.probeInterval),
                });
                setSessionRecovery(async (err) => (await manager.recover(err)).ok);

                // --no-listen: the extension relays the Zalo Web tab's own connection (DMs, upload confirmations).
                const relay =
                    opts.listen === false
                        ? new FrameRelay({ getApi: () => (isLoggedIn() ? getApi({ raw: true }) : null), getOwnId })
                        : null;
                if (relay) setLiveConfirmSource(() => relay.isLive());

                // both are set from startSync(), so declared with `as` to keep the union where they are read
                let browserSync = null as ReturnType<typeof startBrowserSync> | null;
                let syncInfo = null as { host: string; port: number } | null;
                const startSync = () => {
                    if (browserSync) return;
                    const port =
                        !opts.browserSync || opts.browserSync === true ? DEFAULT_SYNC_PORT : Number(opts.browserSync);
                    const host = opts.browserSyncHost || "127.0.0.1";
                    browserSync = startBrowserSync({
                        port,
                        host,
                        token: loadOrCreateToken(),
                        accept: (creds) => manager.acceptPushed(creds),
                        onFrames: relay ? (batch) => relay.ingest(batch) : undefined,
                    });
                    syncInfo = { host, port };
                };
                if (opts.browserSync || (opts.listen === false && opts.syncServer !== false)) startSync();

                await manager.start();
                // Where the OS hides the cookies, the extension is the only way in: open its endpoint anyway.
                if (manager.extensionNeeded) startSync();
                if (!isLoggedIn()) {
                    if (!browserSync && opts.listen !== false) {
                        console.error(
                            "[mcp] Not logged in. Sign in at https://chat.zalo.me in Chrome, or run: javis-zalo login",
                        );
                        process.exit(1);
                    }
                    // --no-listen serves tools meanwhile (they fail until then, zalo_check_connection says why);
                    // the listener mode needs a session to start, so it waits.
                    if (opts.listen !== false)
                        await new Promise<void>((resolve) => manager.once("session", () => resolve()));
                }
                manager.startTimers();

                // What the session tools (zalo_check_connection, zalo_refresh_session) report on.
                let pollGroupIds: string[] = [];
                const serverMode = () => {
                    let websocketOpen = false;
                    try {
                        // zca-js keeps the socket private; read it structurally
                        const ws = (
                            getApi({ raw: true }).listener as unknown as { ws?: { readyState?: number } | null }
                        ).ws;
                        websocketOpen = isLoggedIn() && ws?.readyState === 1;
                    } catch {}
                    return {
                        listen: opts.listen !== false,
                        websocketOpen,
                        pollGroups: pollGroupIds,
                        syncServer: syncInfo,
                    };
                };
                setSessionToolDeps({ manager, relay, mode: serverMode });
                setSessionStatusProvider(() => buildReport(manager.status(), serverMode(), relay));

                // Load MCP config (config path option reserved for future use)
                const config = loadMCPConfig();
                console.error("[mcp] Config loaded:", JSON.stringify(config.limits));

                // Build buffer + filter from config
                const maxAge = parseDuration(config.limits?.bufferMaxAge ?? "2h");
                const maxSize = config.limits?.bufferMaxSize ?? 500;
                const buffer = new MessageBuffer(maxSize, maxAge);
                const filter = new ThreadFilter(config);

                // History store — seeded from old-message backfill at (re)connect, grows with live messages.
                // Kept on disk since 1.5.0, so a restart (a Javis update) no longer wipes it.
                const historyStore = new HistoryStore(config.limits?.historyMaxPerThread ?? 2000, {
                    filePath: join(CONFIG_DIR, "history.jsonl"),
                    keepDays: config.limits?.historyKeepDays ?? 30,
                });
                // When the live connection was down, so a read can say "may be incomplete" (1.5.0).
                const syncLog = new SyncLog(join(CONFIG_DIR, "sync-state.json"));
                const backfillPages = config.limits?.historyBackfillPages ?? 5;
                const backfillPageTimeout = parseDuration(config.limits?.historyBackfillPageTimeout ?? "8s");

                // Who joined which group and when. Zalo only reports this live, so it is kept on disk.
                const joinLog = new GroupJoinLog(
                    join(CONFIG_DIR, "group-joins.jsonl"),
                    config.limits?.groupJoinsMax ?? 5000,
                );

                // Build thread name cache (groups + friends → in-memory index)
                const nameCache = new ThreadNameCache();
                try {
                    await nameCache.init(getApi());
                } catch (e) {
                    console.error("[mcp] Thread name cache init failed (non-fatal):", errorMessage(e));
                }
                manager.on("session", () => nameCache.init(getApi()).catch(() => {}));

                // Start MCP server — stdio (default) or HTTP
                let httpServer: ReturnType<typeof createHTTPServer> | null = null;
                try {
                    if (opts.http) {
                        const port = Number(opts.http);
                        if (!Number.isInteger(port) || port < 1 || port > 65535) {
                            console.error(`[mcp] Invalid port: ${opts.http}. Must be 1-65535.`);
                            process.exit(1);
                        }
                        const deps = {
                            api: isLoggedIn() ? getApi() : null,
                            buffer,
                            filter,
                            config,
                            nameCache,
                            historyStore,
                            joinLog,
                            syncLog,
                        };
                        const authToken = opts.auth?.trim() || null;
                        httpServer = createHTTPServer(registerTools, deps, port, authToken, opts.host || "127.0.0.1");
                        console.error(`[mcp] HTTP server started on port ${port}`);
                    } else {
                        await createMCPServer(
                            isLoggedIn() ? getApi() : null,
                            buffer,
                            filter,
                            config,
                            nameCache,
                            historyStore,
                            joinLog,
                            syncLog,
                        );
                    }
                } catch (e) {
                    console.error("[mcp] Failed to start MCP server:", errorMessage(e));
                    process.exit(1);
                }

                // Setup notifier (sends to Zalo group when agent is offline)
                const notifier = new ZaloNotifier(isLoggedIn() ? getApi() : null, config);

                let reconnectCount = 0;
                let shuttingDown = false;
                let backfillGeneration = 0; // bumped each connect; older in-flight backfills bail when superseded
                let lastConnectedAt = 0; // ms timestamp of the last successful connect (0 = not connected)
                let rapidCloses = 0; // consecutive closes that happened before the connection was stable
                let warnedMultiSession = false; // one-shot guard for the multi-session warning

                /**
                 * Fetch old messages for one thread type via the WebSocket backfill (cmd 510/511),
                 * paginating up to `maxPages`, and ingest them into the history store.
                 *
                 * Zalo only replays old messages during a connection's sync window, so this MUST run
                 * right after "connected" (not lazily on demand — that returns empty on a live socket).
                 * @param api - zca-js API instance
                 * @param threadType - 0=User(DM), 1=Group
                 * @param gen - Backfill generation; the run bails if a newer connect supersedes it
                 *   null when superseded. `exhausted`: Zalo had nothing older (an empty page), as opposed to
                 *   stopping at the page cap or on a timeout, so the replay reached as far back as it can.
                 *   `raws`: every replayed message, for putting the ones from an outage into the live feed.
                 */
                async function backfillHistory(
                    api: API,
                    threadType: number,
                    gen: number,
                ): Promise<{ ingested: number; oldestTs: number | null; exhausted: boolean; raws: Message[] } | null> {
                    let cursor: string | null = null;
                    let ingested = 0;
                    let oldestTs: number | null = null;
                    let exhausted = false;
                    const raws: Message[] = [];
                    for (let page = 0; page < backfillPages; page++) {
                        if (gen !== backfillGeneration) return null; // superseded by a newer connect
                        // null = timed out or failed (not "nothing older"): coverage stays unknown.
                        const batch = await new Promise<Message[] | null>((resolve) => {
                            const handler = (messages: Message[], type: number) => {
                                if (type !== threadType) return; // wait for our thread type
                                clearTimeout(timer);
                                api.listener.removeListener("old_messages", handler);
                                resolve(Array.isArray(messages) ? messages : []);
                            };
                            const timer = setTimeout(() => {
                                api.listener.removeListener("old_messages", handler);
                                resolve(null);
                            }, backfillPageTimeout);
                            api.listener.on("old_messages", handler);
                            try {
                                api.listener.requestOldMessages(threadType, cursor);
                            } catch {
                                clearTimeout(timer);
                                api.listener.removeListener("old_messages", handler);
                                resolve(null);
                            }
                        });

                        if (gen !== backfillGeneration) return null; // superseded while awaiting this page
                        if (batch === null) break;
                        if (batch.length === 0) {
                            exhausted = true;
                            break;
                        }

                        // Backfill batches span all threads of this type — group by threadId.
                        const byThread = historyByThread(batch, (raw, hm) => {
                            if (Number.isFinite(hm.timestamp) && (oldestTs === null || hm.timestamp < oldestTs)) {
                                oldestTs = hm.timestamp;
                            }
                            raws.push(raw);
                        });
                        for (const [tid, msgs] of byThread) ingested += historyStore.ingest(tid, msgs);

                        // Cursor is a GLOBAL backfill cursor (last id of the whole batch across all
                        // threads), not per-thread — that's how Zalo's requestOldMessages(lastId) paginates.
                        const last = batch[batch.length - 1];
                        const nextId = last?.data?.actionId || last?.data?.msgId;
                        if (!nextId || String(nextId) === String(cursor)) {
                            exhausted = true;
                            break;
                        }
                        cursor = nextId;
                    }
                    return { ingested, oldestTs, exhausted, raws };
                }

                /**
                 * Put messages that arrived during an outage into the live feed (1.5.0). Before, the replay
                 * after a reconnect or a restart only filled the history store, so a poller of
                 * zalo_get_messages (Javis' inbox) never saw a message that came in while the listener was
                 * down. Same filters as a live message; flagged `recovered: true`; skipped when the live feed
                 * already has it.
                 * @param raws - raw replayed messages
                 * @param gapFrom - start of the outage (ms)
                 * @returns count pushed
                 */
                function feedRecovered(raws: Message[], gapFrom: number): number {
                    const picked: { raw: Message; ts: number }[] = [];
                    for (const raw of raws) {
                        const ts = Number(raw?.data?.ts);
                        if (!Number.isFinite(ts) || ts < gapFrom) continue;
                        if (raw.isSelf && opts.self === false) continue;
                        picked.push({ raw, ts });
                    }
                    picked.sort((a, b) => a.ts - b.ts);
                    let pushed = 0;
                    for (const { raw, ts } of picked) {
                        let normalized;
                        try {
                            normalized = normalizeMessage(raw, ts);
                        } catch {
                            continue;
                        }
                        if (!normalized.threadId || !filter.shouldWatch(normalized.threadId, normalized.threadType))
                            continue;
                        if (!filter.shouldKeep(normalized)) continue;
                        if (buffer.has(normalized.threadId, normalized.id)) continue;
                        normalized.recovered = true;
                        buffer.push(normalized.threadId, normalized);
                        pushed++;
                    }
                    return pushed;
                }

                /**
                 * Seed the history store from the backfill right after (re)connect.
                 *
                 * Each connect supersedes any older in-flight backfill (which may still be looping
                 * against a now-dead socket): we bump the generation and start a fresh run immediately,
                 * so the new connection's sync window — the only time Zalo replays old messages — is
                 * never skipped. The stale run bails on its next generation check.
                 * Runs DM then Group sequentially to avoid old_messages cross-talk; failures are non-fatal.
                 * @param api - zca-js API instance
                 */
                async function primeHistoryOnConnect(api: API) {
                    const gen = ++backfillGeneration;
                    const gap = syncLog.currentGap();
                    try {
                        const dm = await backfillHistory(api, 0, gen);
                        const group = await backfillHistory(api, 1, gen);
                        if (gen !== backfillGeneration || !dm || !group) return;
                        syncLog.onBackfill({ dm, group });
                        const recovered = gap ? feedRecovered([...dm.raws, ...group.raws], gap.from) : 0;
                        console.error(
                            `[mcp] History backfill: ${dm.ingested} DM + ${group.ingested} group message(s) across ` +
                                `${historyStore.threadIds().length} thread(s)` +
                                (gap
                                    ? `; outage of ${Math.round((gap.to - gap.from) / 1000)}s ` +
                                      `${gap.recovered ? "covered" : "NOT fully covered"}, ${recovered} message(s) recovered to the live feed`
                                    : ""),
                        );
                    } catch (e) {
                        console.error("[mcp] History backfill failed (non-fatal):", errorMessage(e));
                    }
                }

                /**
                 * Put join requests in the live feed. The event carries uids only, so names come from the
                 * pending list (best effort: without admin rights it fails and the uid stands in).
                 * @param api - zca-js API instance
                 * @param requests - joinRequestRecordsFromEvent output (one group)
                 */
                async function announceJoinRequests(api: API, requests: JoinRequestRecord[]) {
                    const groupId = requests[0].groupId;
                    if (!filter.shouldWatch(groupId, "group")) return;
                    const names = new Map<string, string | null>();
                    try {
                        const res = await Promise.race([
                            api.getPendingGroupMembers(groupId),
                            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 8000)),
                        ]);
                        for (const r of pendingFromApi(res).requests) names.set(r.userId, r.name);
                    } catch (e) {
                        console.error(`[mcp] pending list for ${groupId} unavailable: ${errorMessage(e)}`);
                    }
                    for (const rec of requests) {
                        buffer.push(groupId, joinRequestToBufferMessage(rec, names.get(rec.userId) || null));
                    }
                    console.error(`[mcp] ${requests.length} join request(s) for group ${groupId}`);
                }

                /**
                 * Handle one incoming message (live listener event or polled group message).
                 * @param msg - zca-js message (UserMessage/GroupMessage)
                 * @param timestamp - receive time in ms, when the message carries none
                 */
                function handleIncomingMessage(msg: Message, timestamp?: number) {
                    // Record into history first (complete view: includes self, real timestamps)
                    try {
                        const hm = toHistoryMessage(msg);
                        if (hm.threadId && hm.msgId) historyStore.ingest(hm.threadId, [hm]);
                    } catch {
                        // Non-fatal — history ingest must never break live handling
                    }

                    // Own messages (owner or staff typing on a phone, or the agent's own sends) stay in the live
                    // buffer flagged isSelf: true. Before 1.3.0 they were dropped here, so a consumer never saw a
                    // reply typed by hand (Javis inbox missed them) while history had them. `--no-self` restores that.
                    if (msg.isSelf && opts.self === false) return;

                    const normalized = normalizeMessage(msg, timestamp);

                    // Apply thread watch filter
                    if (!filter.shouldWatch(normalized.threadId, normalized.threadType)) return;

                    // Apply noise filter (stickers, system msgs, short emoji)
                    if (!filter.shouldKeep(normalized)) return;

                    // The browser relay and the group poller can both deliver one message.
                    if (normalized.id && buffer.has(normalized.threadId, normalized.id)) return;

                    // Auto-download media (images, audio, video) in background. Not for our own sends.
                    if (!normalized.isSelf && normalized.attachment?.url && isDownloadableMedia(normalized.type)) {
                        const threadName = nameCache?.get(normalized.threadId)?.name || null;
                        autoDownloadMedia(normalized, {
                            downloadDir: config.media?.downloadDir || undefined,
                            threadName,
                        });
                    }

                    buffer.push(normalized.threadId, normalized);
                    // Nobody needs a notification about a message this account sent.
                    if (!normalized.isSelf) notifier.onMessage(normalized);
                    console.error(`[mcp] Buffered ${normalized.threadType} msg from ${normalized.threadId}`);
                }

                /**
                 * Attach Zalo listener handlers to the current API instance.
                 * Must be called again after each re-login with the new API instance.
                 * @param api - zca-js API instance
                 */
                function attachListenerHandlers(api: API) {
                    attachEventHandlers(api.listener, api);
                    attachLifecycleHandlers(api);
                }

                /**
                 * Message, reaction and group events, from zca-js' listener or from the browser relay
                 * (same event names and objects).
                 * @param source - zca-js' listener or the relay
                 * @param api - for the join-request lookup; the current API when null
                 */
                function attachEventHandlers(source: EventEmitter, api: API | null) {
                    source.on("message", (msg: Message) => handleIncomingMessage(msg));

                    // Emoji reactions (1.7.0) arrive as their own event, not as a message. They go to the live buffer as
                    // `type: "reaction"` entries pointing at the message they were put on, so a consumer can show that a
                    // customer hearted a quote and decide for itself whether that needs a reply. No owner notification:
                    // a reaction alone is not worth pinging anyone about.
                    source.on("reaction", (reaction) => {
                        if (reaction?.isSelf && opts.self === false) return;
                        let entry: BufferedMessage | null = null;
                        try {
                            entry = normalizeReaction(reaction);
                        } catch (e) {
                            console.error("[mcp] reaction parse failed:", errorMessage(e));
                            return;
                        }
                        if (!entry || !entry.threadId) return;
                        if (!filter.shouldWatch(entry.threadId, entry.threadType)) return;
                        buffer.push(entry.threadId, entry);
                        console.error(`[mcp] Buffered reaction in ${entry.threadType} ${entry.threadId}`);
                    });

                    // A message taken back by its sender: drop it from the stored history so a later read does not
                    // serve it, and tell live consumers which message it was.
                    source.on("undo", (undo) => {
                        let entry: UndoEntry | null = null;
                        try {
                            entry = normalizeUndo(undo);
                        } catch (e) {
                            console.error("[mcp] undo parse failed:", errorMessage(e));
                            return;
                        }
                        if (!entry) return;
                        historyStore.remove(entry.threadId, entry.undo.targetMsgId);
                        if (entry.isSelf && opts.self === false) return;
                        if (!filter.shouldWatch(entry.threadId, entry.threadType)) return;
                        buffer.push(entry.threadId, entry);
                        console.error(
                            `[mcp] Message ${entry.undo.targetMsgId} taken back in ${entry.threadType} ${entry.threadId}`,
                        );
                    });

                    source.on("group_event", (event) => {
                        const requests = joinRequestRecordsFromEvent(event);
                        if (requests.length) {
                            void announceJoinRequests(api || getApi(), requests);
                            return;
                        }
                        let records: JoinRecord[] = [];
                        try {
                            records = joinRecordsFromEvent(event, getOwnId());
                        } catch (e) {
                            console.error("[mcp] group_event parse failed:", errorMessage(e));
                            return;
                        }
                        if (!records.length) return;
                        joinLog.add(records);
                        if (!filter.shouldWatch(records[0].groupId, "group")) return;
                        for (const rec of records) {
                            buffer.push(rec.groupId, joinToBufferMessage(rec));
                        }
                        console.error(`[mcp] ${records.length} member(s) joined group ${records[0].groupId}`);
                    });
                }

                /**
                 * Connection lifecycle of the server's own WebSocket (listener mode only).
                 * @param api - zca-js API instance
                 */
                function attachLifecycleHandlers(api: API) {
                    api.listener.on("connected", () => {
                        if (reconnectCount > 0) {
                            console.error(`[mcp] Reconnected (#${reconnectCount})`);
                        }
                        lastConnectedAt = Date.now();
                        syncLog.onConnected();
                        // Seed history from the server backfill while inside the sync window.
                        primeHistoryOnConnect(api);
                    });

                    api.listener.on("disconnected", (code) => {
                        syncLog.onDisconnected();
                        if (shuttingDown) return;
                        console.error(`[mcp] Disconnected (code: ${code}). Auto-retrying...`);
                    });

                    api.listener.on("closed", async (code) => {
                        syncLog.onDisconnected();
                        // Ctrl+C stops the listener, which fires this event — don't re-login.
                        if (shuttingDown) return;
                        if (code === CLOSE_DUPLICATE) {
                            console.error("[mcp] Duplicate Zalo Web session detected. Exiting.");
                            process.exit(1);
                        }
                        reconnectCount++;

                        // Thrash detection. A connection that dies quickly after connecting usually
                        // means another Zalo web session is evicting us — Zalo signals this with a
                        // plain code-1000 close, not the 3000 duplicate frame. Back off exponentially
                        // instead of hammering every 5s, but never give up: this self-heals if the
                        // rival session goes away.
                        const uptime = lastConnectedAt ? Date.now() - lastConnectedAt : 0;
                        if (lastConnectedAt && uptime >= STABLE_CONNECTION_MS) {
                            rapidCloses = 0; // a healthy connection dropped — normal reconnect
                            warnedMultiSession = false;
                        } else {
                            rapidCloses++;
                        }
                        lastConnectedAt = 0;

                        const delay = reconnectDelay(rapidCloses);

                        if (rapidCloses >= THRASH_WARN_AT && !warnedMultiSession) {
                            warnedMultiSession = true;
                            console.error(
                                `[mcp] Rapid reconnects (code ${code}) — another Zalo web session is likely active. ` +
                                    "Run only ONE Claude client's Zalo MCP server at a time (Claude Code OR the desktop app); " +
                                    "the native Zalo app is fine. Backing off to avoid an eviction loop.",
                            );
                        }

                        console.error(
                            `[mcp] Connection closed (code: ${code}). Re-login in ${Math.round(delay / 1000)}s... ` +
                                `(reconnect #${reconnectCount}, rapid #${rapidCloses})`,
                        );
                        await new Promise((r) => setTimeout(r, delay));
                        // Never give up: the session manager reads the browser again, tries the saved
                        // credentials, opens chat.zalo.me when the session is dead, and this retries.
                        for (let attempt = 1; !shuttingDown; attempt++) {
                            try {
                                clearSession();
                                await manager.start();
                                if (!isLoggedIn()) {
                                    const r = await manager.recover(new Error(`connection closed (code ${code})`));
                                    if (!r.ok || !isLoggedIn()) throw new Error(r.message);
                                }
                                const newApi = getApi();
                                attachListenerHandlers(newApi);
                                newApi.listener.start({ retryOnClose: true });
                                console.error(
                                    `[mcp] Re-login successful${attempt > 1 ? ` on attempt ${attempt}` : ""}. Listener restarted.`,
                                );
                                break;
                            } catch (e) {
                                const wait = Math.min(30000 * attempt, 10 * 60 * 1000);
                                console.error(
                                    `[mcp] Re-login failed: ${errorMessage(e)}. Retrying in ${Math.round(wait / 1000)}s...`,
                                );
                                await new Promise((r) => setTimeout(r, wait));
                            }
                        }
                    });

                    api.listener.on("error", () => {
                        // WS errors are followed by close/disconnect — suppress to avoid noise
                    });
                }

                // --no-listen: leave the WebSocket to the owner's Zalo Web tab; poll chosen groups over HTTP.
                if (opts.listen === false) {
                    const extra = (opts.pollGroups || "")
                        .split(",")
                        .map((x: string) => x.trim())
                        .filter(Boolean);
                    const groupIds = [...(config.pollGroups || []), ...extra];
                    pollGroupIds = groupIds;
                    const poller = new GroupPoller({
                        api: getApi,
                        groupIds,
                        intervalMs: parseDuration(config.limits?.groupPollInterval ?? "90s"),
                        count: config.limits?.groupPollCount ?? 30,
                        statePath: join(CONFIG_DIR, "group-poll-state.json"),
                        onSeed: (raws) => {
                            for (const [tid, msgs] of historyByThread(raws)) historyStore.ingest(tid, msgs);
                        },
                        onMessage: (raw, isGap) => {
                            if (isGap)
                                console.error(
                                    `[poll] group ${raw.threadId}: more new messages than the page limit; some may be missing`,
                                );
                            handleIncomingMessage(raw, Number(raw.data.ts) || Date.now());
                        },
                    });
                    poller.start();

                    // Live events relayed from the Zalo Web tab (extension): DMs, groups, reactions, uploads.
                    if (relay) {
                        attachEventHandlers(relay, null);
                        relay.on("old_messages", (msgs: Message[]) => {
                            for (const [tid, list] of historyByThread(msgs)) historyStore.ingest(tid, list);
                        });
                        let covered = false;
                        relay.on("connected", () => {
                            if (covered) return;
                            covered = true;
                            syncLog.onConnected();
                            console.error("[relay] Zalo Web tab connected: DMs and upload confirmations arrive live");
                        });
                        relay.on("kicked", () =>
                            console.error(
                                "[relay] Zalo told the Zalo Web tab another connection took over; reload chat.zalo.me",
                            ),
                        );
                        setInterval(() => {
                            if (covered && !relay.isLive()) {
                                covered = false;
                                syncLog.onDisconnected();
                                console.error(
                                    "[relay] Zalo Web tab went quiet: live DMs paused until it is open again",
                                );
                            }
                        }, 30000).unref();
                    }
                    setInterval(
                        () => {
                            if (syncLog.dueHeartbeat()) syncLog.heartbeat();
                        },
                        Math.min(15000, HEARTBEAT_MS),
                    ).unref();
                    console.error(
                        "[mcp] --no-listen: WebSocket not opened. MCP server ready." +
                            (relay && syncInfo
                                ? ` Relay endpoint on ${syncInfo.host}:${syncInfo.port} (extension).`
                                : ""),
                    );
                    process.once("SIGINT", () => {
                        poller.stop();
                        manager.stopTimers();
                        browserSync?.close();
                        notifier?.destroy();
                        httpServer?.close();
                        process.exit(0);
                    });
                    await new Promise(() => {});
                }

                // Wire listener and start
                try {
                    const api = getApi();
                    attachListenerHandlers(api);
                    api.listener.start({ retryOnClose: true });
                    // Heartbeat on disk: when this process is killed (an update, a crash), the next start
                    // knows from when messages may be missing.
                    setInterval(
                        () => {
                            if (syncLog.dueHeartbeat()) syncLog.heartbeat();
                        },
                        Math.min(15000, HEARTBEAT_MS),
                    ).unref();
                    console.error("[mcp] Zalo listener started. MCP server ready.");
                } catch (e) {
                    console.error("[mcp] Failed to start listener:", errorMessage(e));
                    process.exit(1);
                }

                // Graceful shutdown on SIGINT
                process.once("SIGINT", () => {
                    shuttingDown = true;
                    try {
                        getApi().listener.stop();
                    } catch {}
                    notifier?.destroy();
                    httpServer?.close();
                    process.exit(0);
                });

                // Keep process alive (MCP server runs on stdio — process must not exit)
                await new Promise(() => {});
            },
        );
}
