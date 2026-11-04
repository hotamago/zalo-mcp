/**
 * MCP server command — starts a Model Context Protocol server over stdio transport.
 * Allows Claude Code and other MCP clients to read/send Zalo messages via tool calls.
 *
 * IMPORTANT: All diagnostic output uses console.error() — stdout is the MCP transport channel.
 */

import { getApi, getOwnId, autoLogin, clearSession, setSelfListen, isLoggedIn } from "../core/zalo-client.js";
import { join } from "node:path";
import { CONFIG_DIR } from "../core/credentials.js";
import { GroupJoinLog, joinRecordsFromEvent, joinToBufferMessage } from "../mcp/group-joins.js";
import { joinRequestRecordsFromEvent, joinRequestToBufferMessage, pendingFromApi } from "../mcp/join-requests.js";
import { MessageBuffer } from "../mcp/message-buffer.js";
import { HistoryStore } from "../mcp/history-store.js";
import { HEARTBEAT_MS, SyncLog } from "../mcp/sync-log.js";
import { reconnectDelay } from "../mcp/reconnect.js";
import { ThreadFilter } from "../mcp/thread-filter.js";
import { loadMCPConfig, parseDuration } from "../mcp/mcp-config.js";
import { normalizeMessage, toHistoryMessage } from "../mcp/message-normalize.js";
import { normalizeReaction } from "../mcp/reactions.js";
import { createMCPServer } from "../mcp/mcp-server.js";
import { registerTools } from "../mcp/mcp-tools.js";
import { createHTTPServer } from "../mcp/mcp-http-transport.js";
import { ZaloNotifier } from "../mcp/notifier.js";
import { ThreadNameCache } from "../mcp/thread-name-cache.js";
import { autoDownloadMedia, isDownloadableMedia } from "../mcp/media-downloader.js";
import { GroupPoller } from "../mcp/group-poller.js";
import { DEFAULT_SYNC_PORT, loadOrCreateToken, startBrowserSync } from "../mcp/browser-sync.js";

/** Zalo close code for duplicate web session — fatal, do not retry */
const CLOSE_DUPLICATE = 3000;

/** Reconnect backoff tuning. */
const STABLE_CONNECTION_MS = 60 * 1000; // a connection lasting this long is "healthy"
const THRASH_WARN_AT = 3; // consecutive rapid closes before warning about multi-session conflict

export function registerMCPCommands(program) {
    const mcp = program.command("mcp").description("MCP server for AI agent integration");

    mcp.command("extension")
        .description("Write the companion Chrome extension (session sync) to a folder, with this machine's token")
        .requiredOption("--out <dir>", "Target folder, then load it in chrome://extensions > Load unpacked")
        .option(
            "--url <url>",
            "Where the browser reaches `mcp start --browser-sync`",
            `http://127.0.0.1:${DEFAULT_SYNC_PORT}`,
        )
        .action(async (opts) => {
            const { cpSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
            const { fileURLToPath } = await import("node:url");
            const src = fileURLToPath(new URL("../../extension/", import.meta.url));
            mkdirSync(opts.out, { recursive: true });
            const url = new URL(opts.url);
            for (const f of ["background.js", "content.js"]) cpSync(join(src, f), join(opts.out, f));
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
        .action(async (opts) => {
            // Perform login explicitly here — preAction hook skips "mcp".
            // jsonMode=true: Auto-login banner must not touch stdout (JSON-RPC).
            // selfListen: a join event where THIS account added the member is "self" to zca-js and
            // would be dropped. Own chat messages go to the live buffer flagged isSelf (see below).
            setSelfListen(true);
            let browserSync = null;
            let firstSession = null;
            let onNewSession = null; // set once the name cache exists
            if (opts.browserSync) {
                const port = opts.browserSync === true ? DEFAULT_SYNC_PORT : Number(opts.browserSync);
                const gotSession = new Promise((resolve) => (firstSession = resolve));
                browserSync = startBrowserSync({
                    port,
                    host: opts.browserSyncHost || "127.0.0.1",
                    token: loadOrCreateToken(),
                    onSession: () => {
                        firstSession?.();
                        onNewSession?.();
                    },
                });
                browserSync.firstSession = gotSession;
            }
            try {
                await autoLogin(true);
            } catch (e) {
                console.error("[mcp] Auto-login failed:", e.message);
                if (!browserSync) process.exit(1);
            }
            if (!isLoggedIn()) {
                if (!browserSync) {
                    console.error("[mcp] Not logged in. Run: javis-zalo login");
                    process.exit(1);
                }
                // Saved session missing or expired. The extension pushes on browser start, on any cookie
                // change and every 15 minutes. --no-listen serves tools meanwhile (they fail until then);
                // the listener mode needs a session to start, so it waits.
                console.error("[mcp] Not logged in yet - waiting for the browser extension to push the session...");
                if (opts.listen !== false) await browserSync.firstSession;
            }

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
                console.error("[mcp] Thread name cache init failed (non-fatal):", e.message);
            }
            onNewSession = () => nameCache.init(getApi()).catch(() => {});

            // Start MCP server — stdio (default) or HTTP
            let httpServer = null;
            try {
                if (opts.http) {
                    const port = Number(opts.http);
                    if (!Number.isInteger(port) || port < 1 || port > 65535) {
                        console.error(`[mcp] Invalid port: ${opts.http}. Must be 1-65535.`);
                        process.exit(1);
                    }
                    const deps = { api: isLoggedIn() ? getApi() : null, buffer, filter, config, nameCache, historyStore, joinLog, syncLog };
                    const authToken = opts.auth?.trim() || null;
                    httpServer = createHTTPServer(registerTools, deps, port, authToken, opts.host || "127.0.0.1");
                    console.error(`[mcp] HTTP server started on port ${port}`);
                } else {
                    await createMCPServer(isLoggedIn() ? getApi() : null, buffer, filter, config, nameCache, historyStore, joinLog, syncLog);
                }
            } catch (e) {
                console.error("[mcp] Failed to start MCP server:", e.message);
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
             * @param {object} api - zca-js API instance
             * @param {number} threadType - 0=User(DM), 1=Group
             * @param {number} gen - Backfill generation; the run bails if a newer connect supersedes it
             * @returns {Promise<{ingested: number, oldestTs: number|null, exhausted: boolean, raws: Array}|null>}
             *   null when superseded. `exhausted`: Zalo had nothing older (an empty page), as opposed to
             *   stopping at the page cap or on a timeout, so the replay reached as far back as it can.
             *   `raws`: every replayed message, for putting the ones from an outage into the live feed.
             */
            async function backfillHistory(api, threadType, gen) {
                let cursor = null;
                let ingested = 0;
                let oldestTs = null;
                let exhausted = false;
                const raws = [];
                for (let page = 0; page < backfillPages; page++) {
                    if (gen !== backfillGeneration) return null; // superseded by a newer connect
                    // null = timed out or failed (not "nothing older"): coverage stays unknown.
                    const batch = await new Promise((resolve) => {
                        const handler = (messages, type) => {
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
                    const byThread = new Map();
                    for (const raw of batch) {
                        const hm = toHistoryMessage(raw);
                        if (!hm.threadId || !hm.msgId) continue;
                        if (!byThread.has(hm.threadId)) byThread.set(hm.threadId, []);
                        byThread.get(hm.threadId).push(hm);
                        if (Number.isFinite(hm.timestamp) && (oldestTs === null || hm.timestamp < oldestTs)) {
                            oldestTs = hm.timestamp;
                        }
                        raws.push(raw);
                    }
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
             * @param {Array} raws - raw replayed messages
             * @param {number} gapFrom - start of the outage (ms)
             * @returns {number} count pushed
             */
            function feedRecovered(raws, gapFrom) {
                const picked = [];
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
             * @param {object} api - zca-js API instance
             */
            async function primeHistoryOnConnect(api) {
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
                    console.error("[mcp] History backfill failed (non-fatal):", e.message);
                }
            }

            /**
             * Put join requests in the live feed. The event carries uids only, so names come from the
             * pending list (best effort: without admin rights it fails and the uid stands in).
             * @param {object} api - zca-js API instance
             * @param {Array} requests - joinRequestRecordsFromEvent output (one group)
             */
            async function announceJoinRequests(api, requests) {
                const groupId = requests[0].groupId;
                if (!filter.shouldWatch(groupId, "group")) return;
                const names = new Map();
                try {
                    const res = await Promise.race([
                        api.getPendingGroupMembers(groupId),
                        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 8000)),
                    ]);
                    for (const r of pendingFromApi(res).requests) names.set(r.userId, r.name);
                } catch (e) {
                    console.error(`[mcp] pending list for ${groupId} unavailable: ${e.message}`);
                }
                for (const rec of requests) {
                    buffer.push(groupId, joinRequestToBufferMessage(rec, names.get(rec.userId) || null));
                }
                console.error(`[mcp] ${requests.length} join request(s) for group ${groupId}`);
            }

            /**
             * Handle one incoming message (live listener event or polled group message).
             * @param {object} msg - zca-js message (UserMessage/GroupMessage)
             */
            function handleIncomingMessage(msg, timestamp) {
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
             * @param {object} api - zca-js API instance
             */
            function attachListenerHandlers(api) {
                api.listener.on("message", (msg) => handleIncomingMessage(msg));

                // Emoji reactions (1.7.0) arrive as their own event, not as a message. They go to the live buffer as
                // `type: "reaction"` entries pointing at the message they were put on, so a consumer can show that a
                // customer hearted a quote and decide for itself whether that needs a reply. No owner notification:
                // a reaction alone is not worth pinging anyone about.
                api.listener.on("reaction", (reaction) => {
                    if (reaction?.isSelf && opts.self === false) return;
                    let entry = null;
                    try {
                        entry = normalizeReaction(reaction);
                    } catch (e) {
                        console.error("[mcp] reaction parse failed:", e.message);
                        return;
                    }
                    if (!entry || !entry.threadId) return;
                    if (!filter.shouldWatch(entry.threadId, entry.threadType)) return;
                    buffer.push(entry.threadId, entry);
                    console.error(`[mcp] Buffered reaction in ${entry.threadType} ${entry.threadId}`);
                });

                api.listener.on("group_event", (event) => {
                    const requests = joinRequestRecordsFromEvent(event);
                    if (requests.length) {
                        void announceJoinRequests(api, requests);
                        return;
                    }
                    let records = [];
                    try {
                        records = joinRecordsFromEvent(event, getOwnId());
                    } catch (e) {
                        console.error("[mcp] group_event parse failed:", e.message);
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
                    try {
                        clearSession();
                        await autoLogin(true);
                        console.error("[mcp] Re-login successful. Restarting listener...");
                        const newApi = getApi();
                        attachListenerHandlers(newApi);
                        newApi.listener.start({ retryOnClose: true });
                    } catch (e) {
                        console.error(`[mcp] Re-login failed: ${e.message}. Retrying in 30s...`);
                        await new Promise((r) => setTimeout(r, 30000));
                        try {
                            clearSession();
                            await autoLogin(true);
                            const retryApi = getApi();
                            attachListenerHandlers(retryApi);
                            retryApi.listener.start({ retryOnClose: true });
                            console.error("[mcp] Re-login successful on retry.");
                        } catch (e2) {
                            console.error(`[mcp] Re-login retry failed: ${e2.message}. Exiting.`);
                            process.exit(1);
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
                    .map((x) => x.trim())
                    .filter(Boolean);
                const groupIds = [...(config.pollGroups || []), ...extra];
                const poller = new GroupPoller({
                    api: getApi,
                    groupIds,
                    intervalMs: parseDuration(config.limits?.groupPollInterval ?? "90s"),
                    count: config.limits?.groupPollCount ?? 30,
                    statePath: join(CONFIG_DIR, "group-poll-state.json"),
                    onSeed: (raws) => {
                        const byThread = new Map();
                        for (const raw of raws) {
                            const hm = toHistoryMessage(raw);
                            if (!hm.threadId || !hm.msgId) continue;
                            if (!byThread.has(hm.threadId)) byThread.set(hm.threadId, []);
                            byThread.get(hm.threadId).push(hm);
                        }
                        for (const [tid, msgs] of byThread) historyStore.ingest(tid, msgs);
                    },
                    onMessage: (raw, isGap) => {
                        if (isGap) console.error(`[poll] group ${raw.threadId}: more new messages than one page`);
                        handleIncomingMessage(raw, Number(raw.data.ts) || Date.now());
                    },
                });
                poller.start();
                setInterval(
                    () => {
                        if (syncLog.dueHeartbeat()) syncLog.heartbeat();
                    },
                    Math.min(15000, HEARTBEAT_MS),
                ).unref();
                console.error("[mcp] --no-listen: WebSocket not opened. MCP server ready.");
                process.once("SIGINT", () => {
                    poller.stop();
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
                console.error("[mcp] Failed to start listener:", e.message);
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
        });
}
