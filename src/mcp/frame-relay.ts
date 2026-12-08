/**
 * Live events without a second WebSocket: the companion extension copies the frames Zalo sends to
 * the owner's own Zalo Web tab (extension/page-hook.js) and posts them here; this module decodes
 * them exactly like zca-js' listener and emits the same events (`message`, `reaction`,
 * `group_event`, `undo`, ...).
 *
 * Why: Zalo keeps one Web connection per account; a listener of our own would kick the tab. The
 * tab's connection already carries DMs, group messages, reactions and upload confirmations, so
 * relaying it lifts the limits of `--no-listen` (no DMs, no file sends) while the tab stays open.
 *
 * Frames are binary: a 4-byte header (version u8, cmd u16 LE, subCmd u8) and a JSON body whose
 * `data` is encrypted with the per-connection cipher key Zalo sends first (cmd 1, subCmd 1). The
 * extension keeps that key frame and sends it with every batch, so a server restart can decode the
 * frames that follow.
 */

import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
    GroupMessage,
    GroupTyping,
    Reaction,
    ThreadType,
    Undo,
    UserMessage,
    UserTyping,
    initializeFriendEvent,
    initializeGroupEvent,
    type API,
    type FriendEventType,
    type GroupEventType,
    type TFriendEvent,
    type TGroupMessage,
    type TGroupTyping,
    type TMessage,
    type TReaction,
    type TTyping,
    type TUndo,
    type ContextSession,
} from "zca-js";

/** zca-js' upload callback (not exported by name). */
type UploadCallback = Parameters<ContextSession["uploadCallbacks"]["set"]>[1];

/**
 * One frame as posted by the extension.
 */
export interface RelayFrame {
    conn: string;
    data: string;
    at?: number;
}

/**
 * A batch posted to POST /zalo/frames.
 */
export interface RelayBatch {
    frames?: RelayFrame[];
    keyFrames?: Record<string, string>;
    closed?: Array<{ conn: string; code: number }>;
}

export interface RelayStatus {
    live: boolean;
    lastBatchAt: string | null;
    lastFrameAt: string | null;
    frames: number;
    events: number;
    errors: number;
    lastError: string | null;
    connections: number;
    kickedAt: string | null;
}

/** Raw reaction: Zalo sends `content` as a JSON string, zca-js' model wants it parsed. */
type RawReaction = Omit<TReaction, "content"> & { content: TReaction["content"] | string };

/** The decoded `data` of an event frame (only the fields this relay reads). */
interface FrameData {
    msgs?: (TMessage | TUndo)[];
    groupMsgs?: (TGroupMessage | TUndo)[];
    controls?: { content?: { act_type?: string; act?: string; fileId?: string | number; data?: unknown } }[];
    reacts?: RawReaction[];
    reactGroups?: RawReaction[];
    actions?: { act_type?: string; act?: string; data?: string }[];
}

/** The three zca-js helpers this relay borrows (signatures as in zca-js dist/utils.d.ts). */
interface ZcaInternals {
    decodeEventData: (parsed: Record<string, unknown>, cipherKey?: string) => Promise<{ data?: FrameData } | null>;
    getGroupEventType: (act: string) => GroupEventType;
    getFriendEventType: (act: string) => FriendEventType;
}

/** What an upload confirmation carries (zca-js' UploadEventData). */
type UploadDone = Parameters<UploadCallback>[0];

/** An undo arrives in the message list, told apart by its `deleteMsg` content. */
function isUndo<T extends { content: unknown }>(msg: T | TUndo): msg is TUndo {
    return typeof msg.content === "object" && msg.content !== null && "deleteMsg" in msg.content;
}

let internals: Promise<ZcaInternals> | null = null;

/**
 * zca-js keeps its frame decoder in dist/utils.js, outside the package's `exports`; load it by file
 * path (same module instance zca-js itself uses).
 */
function zcaInternals(): Promise<ZcaInternals> {
    if (!internals) {
        internals = (async () => {
            const entry = createRequire(import.meta.url).resolve("zca-js"); // .../dist/cjs/index.cjs
            const utils = (await import(pathToFileURL(join(dirname(entry), "..", "utils.js")).href)) as ZcaInternals;
            return {
                decodeEventData: utils.decodeEventData,
                getGroupEventType: utils.getGroupEventType,
                getFriendEventType: utils.getFriendEventType,
            };
        })();
    }
    return internals;
}

/**
 * Split a binary frame into header and parsed JSON body (null when empty or not JSON).
 */
export function parseFrame(buf: Buffer): {
    version: number;
    cmd: number;
    subCmd: number;
    body: Record<string, unknown> | null;
} {
    if (buf.length < 4) throw new Error("frame shorter than its header");
    const version = buf[0];
    const cmd = buf.readUInt16LE(1);
    const subCmd = buf[3];
    const text = buf.subarray(4).toString("utf-8");
    let body: Record<string, unknown> | null = null;
    if (text.length) {
        try {
            const parsed: unknown = JSON.parse(text);
            body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
        } catch {
            body = null;
        }
    }
    return { version, cmd, subCmd, body };
}

export class FrameRelay extends EventEmitter {
    chain: Promise<void>;
    kickedAt: number | null;
    lastFrameAt: number | null;
    lastBatchAt: number | null;
    stats: { frames: number; events: number; errors: number; lastError: string | null };
    /** contexts whose upload callback map is patched */
    patched: WeakSet<object>;
    /** upload confirmations that arrived before their callback */
    earlyUploads: Map<string, { data: UploadDone; at: number }>;
    /** conn -> cipher key */
    keys: Map<string, string>;
    log: (line: string) => void;
    now: () => number;
    liveWindowMs: number;
    getOwnId: () => string | null;
    getApi: () => API | null;
    /**
     * @param opts.getApi - current zca-js API (raw); used for the own uid and upload callbacks
     * @param opts.liveWindowMs - the relay counts as live this long after a batch (default 3 min)
     */
    constructor({
        getApi,
        getOwnId = () => null,
        liveWindowMs = 3 * 60 * 1000,
        now = () => Date.now(),
        log = (l) => console.error(l),
    }: {
        getApi: () => API | null;
        getOwnId?: () => string | null;
        liveWindowMs?: number;
        now?: () => number;
        log?: (line: string) => void;
    }) {
        super();
        this.getApi = getApi;
        this.getOwnId = getOwnId;
        this.liveWindowMs = liveWindowMs;
        this.now = now;
        this.log = log;
        /** conn -> cipher key */
        this.keys = new Map();
        /** upload confirmations that arrived before their callback */
        this.earlyUploads = new Map();
        /** contexts whose upload callback map is patched */
        this.patched = new WeakSet();
        this.stats = { frames: 0, events: 0, errors: 0, lastError: null };
        this.lastBatchAt = null;
        this.lastFrameAt = null;
        this.kickedAt = null;
        /** frames are decoded in order */
        this.chain = Promise.resolve();
    }

    /** @returns key known and the tab posted recently */
    isLive(): boolean {
        return this.keys.size > 0 && this.lastBatchAt !== null && this.now() - this.lastBatchAt < this.liveWindowMs;
    }

    status(): RelayStatus {
        const iso = (t: number | null) => (t ? new Date(t).toISOString() : null);
        return {
            live: this.isLive(),
            lastBatchAt: iso(this.lastBatchAt),
            lastFrameAt: iso(this.lastFrameAt),
            frames: this.stats.frames,
            events: this.stats.events,
            errors: this.stats.errors,
            lastError: this.stats.lastError,
            connections: this.keys.size,
            kickedAt: iso(this.kickedAt),
        };
    }

    /** @returns own uid, needed by zca-js' message models for `isSelf` */
    uid(): string | null {
        try {
            return this.getApi()?.getContext?.()?.uid || this.getOwnId() || null;
        } catch {
            return this.getOwnId() || null;
        }
    }

    /**
     * The context's upload-callback map, patched once so a confirmation that arrived before zca-js
     * registered its callback is delivered when it does.
     */
    uploadCallbacks(): Map<string, UploadCallback> | null {
        let ctx;
        try {
            ctx = this.getApi()?.getContext?.();
        } catch {
            return null;
        }
        if (!ctx?.uploadCallbacks) return null;
        const map = ctx.uploadCallbacks;
        if (!this.patched.has(ctx)) {
            const original = map.set.bind(map);
            const early = this.earlyUploads;
            map.set = (key: string, value: UploadCallback, ...rest: [ttl?: number]) => {
                const hit = early.get(String(key));
                if (hit && typeof value === "function") {
                    early.delete(String(key));
                    queueMicrotask(() => value(hit.data));
                    return map;
                }
                return original(key, value, ...rest);
            };
            this.patched.add(ctx);
        }
        return map;
    }

    /**
     * Take a batch from the extension.
     */
    async ingest(batch: RelayBatch): Promise<{ accepted: number }> {
        this.lastBatchAt = this.now();
        this.uploadCallbacks(); // patch early, before any upload of this session
        for (const [conn, b64] of Object.entries(batch?.keyFrames || {})) {
            try {
                const { version, cmd, subCmd, body } = parseFrame(Buffer.from(String(b64), "base64"));
                if (version === 1 && cmd === 1 && subCmd === 1 && body && typeof body.key === "string") {
                    if (this.keys.get(conn) !== body.key) {
                        this.keys.set(conn, body.key);
                        this.emit("connected", { conn });
                    }
                }
            } catch (e) {
                this.fail(e);
            }
        }
        for (const c of batch?.closed || []) {
            this.keys.delete(String(c.conn));
            this.emit("disconnected", { conn: String(c.conn), code: c.code });
        }
        const frames = Array.isArray(batch?.frames) ? batch.frames : [];
        for (const f of frames) {
            this.stats.frames++;
            this.lastFrameAt = Number(f.at) || this.now();
            const conn = String(f.conn || "");
            const raw = Buffer.from(String(f.data || ""), "base64");
            this.chain = this.chain.then(() => this.handle(conn, raw)).catch((e) => this.fail(e));
        }
        // Old early upload confirmations are dropped after zca-js' own 5-minute callback lifetime.
        for (const [k, v] of this.earlyUploads) if (this.now() - v.at > 5 * 60 * 1000) this.earlyUploads.delete(k);
        await this.chain;
        return { accepted: frames.length };
    }

    fail(e: unknown) {
        this.stats.errors++;
        this.stats.lastError = e instanceof Error ? e.message : String(e);
    }

    out(event: string, ...args: unknown[]) {
        this.stats.events++;
        this.emit(event, ...args);
    }

    /**
     * Decode one frame and emit its events, mirroring zca-js' Listener.
     */
    async handle(conn: string, raw: Buffer): Promise<void> {
        const { version, cmd, subCmd, body } = parseFrame(raw);
        if (!body) return;
        if (version === 1 && cmd === 1 && subCmd === 1 && typeof body.key === "string") {
            if (this.keys.get(conn) !== body.key) {
                this.keys.set(conn, body.key);
                this.emit("connected", { conn });
            }
            return;
        }
        if (version === 1 && cmd === 3000 && subCmd === 0) {
            this.kickedAt = this.now();
            this.keys.delete(conn);
            this.out("kicked", { conn });
            return;
        }
        const wanted = [501, 551, 521, 601, 612, 602, 502, 522, 510, 511].includes(cmd);
        if (!wanted || typeof body.data !== "string") return;
        const key = this.keys.get(conn);
        const { decodeEventData, getGroupEventType, getFriendEventType } = await zcaInternals();
        const decoded = await decodeEventData(body, key);
        const data = decoded?.data;
        if (!data) return;
        // zca-js types the own uid as string; before it is known the models get null, as zca-js' JS allows.
        const uid = this.uid() as string;

        if (version === 1 && (cmd === 501 || cmd === 551) && subCmd === 0) {
            for (const msg of data.msgs || []) {
                if (isUndo(msg)) this.out("undo", new Undo(uid, msg, false));
                else this.out("message", new UserMessage(uid, msg));
            }
            return;
        }
        if (version === 1 && cmd === 521 && subCmd === 0) {
            for (const msg of data.groupMsgs || []) {
                if (isUndo(msg)) this.out("undo", new Undo(uid, msg, true));
                else this.out("message", new GroupMessage(uid, msg));
            }
            return;
        }
        if (version === 1 && cmd === 601 && subCmd === 0) {
            for (const control of data.controls || []) {
                const content = control?.content || {};
                if (content.act_type === "file_done") {
                    const done = {
                        fileUrl: (content.data as { url?: string } | undefined)?.url,
                        fileId: content.fileId,
                    } as UploadDone;
                    const id = String(content.fileId);
                    const map = this.uploadCallbacks();
                    const cb = map?.get(id);
                    if (map && cb) {
                        map.delete(id);
                        cb(done);
                    } else {
                        this.earlyUploads.set(id, { data: done, at: this.now() });
                    }
                    this.out("upload_attachment", done);
                } else if (content.act_type === "group") {
                    if (content.act === "join_reject") continue;
                    const ev = typeof content.data === "string" ? JSON.parse(content.data) : content.data;
                    const act = content.act ?? "";
                    this.out("group_event", initializeGroupEvent(uid, ev, getGroupEventType(act), act));
                } else if (content.act_type === "fr") {
                    if (content.act === "req") continue;
                    const ev = typeof content.data === "string" ? JSON.parse(content.data) : content.data;
                    if (ev && typeof ev === "object" && typeof ev.topic === "object" && "params" in ev.topic) {
                        ev.topic.params = JSON.parse(`${ev.topic.params}`);
                    }
                    this.out(
                        "friend_event",
                        initializeFriendEvent(
                            uid,
                            (typeof ev === "number" ? content.data : ev) as TFriendEvent,
                            getFriendEventType(content.act ?? ""),
                        ),
                    );
                }
            }
            return;
        }
        if (cmd === 612) {
            for (const r of data.reacts || []) {
                r.content = typeof r.content === "string" ? JSON.parse(r.content) : r.content;
                this.out("reaction", new Reaction(uid, r as TReaction, false));
            }
            for (const r of data.reactGroups || []) {
                r.content = typeof r.content === "string" ? JSON.parse(r.content) : r.content;
                this.out("reaction", new Reaction(uid, r as TReaction, true));
            }
            return;
        }
        if (cmd === 602 && subCmd === 0) {
            for (const a of data.actions || []) {
                if (a.act_type !== "typing") continue;
                const t: unknown = JSON.parse(`{${a.data}}`);
                if (a.act === "typing") this.out("typing", new UserTyping(t as TTyping));
                else if (a.act === "gtyping") this.out("typing", new GroupTyping(t as TGroupTyping));
            }
            return;
        }
        if ((cmd === 502 || cmd === 522) && subCmd === 0) {
            this.out("receipts", { group: cmd === 522, data });
            return;
        }
        if ((cmd === 510 || cmd === 511) && subCmd === 1) {
            // The tab loaded older messages: hand them to the history store.
            const group = cmd === 511;
            const list = group ? data.groupMsgs || [] : data.msgs || [];
            const msgs = list.map((m) =>
                group ? new GroupMessage(uid, m as TGroupMessage) : new UserMessage(uid, m as TMessage),
            );
            this.out("old_messages", msgs, group ? ThreadType.Group : ThreadType.User);
        }
    }
}
