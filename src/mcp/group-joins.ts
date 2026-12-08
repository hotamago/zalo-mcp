/**
 * Group join tracking: who joined which group, and when.
 *
 * Zalo pushes a "join" group event over the live WebSocket the moment someone joins (by link,
 * approval, or being added). The member list API carries no join time, so this event is the
 * only source of join times. It is only seen while the listener is connected, so every join
 * is appended to a small JSONL log under the session folder and survives restarts.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { errorMessage } from "../utils/errors.ts";
import type { BufferedMessage } from "./message-normalize.ts";

/** zca-js GroupEventType.JOIN */
const JOIN = "join";

/** Buffer message type for a join, read by agents next to ordinary messages. */
export const JOIN_MESSAGE_TYPE = "group.join";

/** One member who joined a group. */
export interface JoinRecord {
    groupId: string;
    groupName: string | null;
    userId: string;
    userName: string | null;
    addedBy: string | null;
    addedByMe: boolean;
    time: number;
}

/** The part of a zca-js GroupEvent read here; `data` differs between event types and Zalo versions. */
export interface GroupEventLike {
    type?: unknown;
    threadId?: string;
    data?: unknown;
}

/**
 * Turn one zca-js group event into join records (one per member). Anything but a join gives [].
 * The account's own join (it was added to a group) is skipped: that is not a newcomer.
 * @param event - zca-js group_event ({ type, threadId, data, isSelf })
 * @param ownId - uid of the signed-in account
 * @param now - fallback timestamp in ms
 */
export function joinRecordsFromEvent(
    event: GroupEventLike | null | undefined,
    ownId: string | null,
    now: number = Date.now(),
): JoinRecord[] {
    if (!event || event.type !== JOIN) return [];
    const data = (event.data || {}) as {
        groupId?: string;
        group_id?: string;
        time?: unknown;
        sourceId?: unknown;
        groupName?: unknown;
        updateMembers?: unknown;
    };
    const groupId = String(event.threadId || data.groupId || data.group_id || "");
    if (!groupId) return [];
    const self = ownId ? String(ownId) : "";
    const t = Number(data.time);
    const time = Number.isFinite(t) && t > 0 ? t : now;
    const actor = data.sourceId ? String(data.sourceId) : null;
    const members: unknown[] = Array.isArray(data.updateMembers) ? data.updateMembers : [];
    const out: JoinRecord[] = [];
    for (const m of members) {
        const o = m && typeof m === "object" ? (m as { id?: unknown; uid?: unknown; dName?: unknown }) : null;
        const userId = String((m && (o?.id ?? o?.uid)) || m || "").trim();
        if (!userId || userId === self) continue;
        out.push({
            groupId,
            groupName: data.groupName ? String(data.groupName) : null,
            userId,
            userName: o && o.dName ? String(o.dName) : null,
            // Who added them. Equal to the member when they joined by themselves (link/approval).
            addedBy: actor && actor !== userId ? actor : null,
            addedByMe: !!self && actor === self,
            time,
        });
    }
    return out;
}

/**
 * The live-buffer message for one join, so a poller of zalo_get_messages sees it in order with
 * the chat. The newcomer is the sender, so a reply that tags the sender tags the newcomer.
 */
export function joinToBufferMessage(rec: JoinRecord): BufferedMessage {
    const who = rec.userName || rec.userId;
    return {
        id: `join:${rec.groupId}:${rec.userId}:${rec.time}`,
        threadId: rec.groupId,
        threadType: "group",
        senderId: rec.userId,
        senderName: rec.userName,
        text: `[${who} joined the group]`,
        timestamp: rec.time,
        type: JOIN_MESSAGE_TYPE,
        attachment: null,
        replyTo: null,
        event: {
            kind: "join",
            groupName: rec.groupName,
            addedBy: rec.addedBy,
            addedByMe: rec.addedByMe,
            time: rec.time,
        },
    };
}

/** Append-only JSONL log of joins, capped at `maxEntries` (oldest dropped on compaction). */
export class GroupJoinLog {
    entries: JoinRecord[];
    maxEntries: number;
    filePath: string | null;
    /**
     * @param filePath - JSONL path; null keeps the log in memory only
     */
    constructor(filePath: string | null, maxEntries: number = 5000) {
        this.filePath = filePath;
        this.maxEntries = maxEntries;
        this.entries = [];
        this._load();
    }

    _load() {
        if (!this.filePath || !existsSync(this.filePath)) return;
        try {
            for (const line of readFileSync(this.filePath, "utf8").split("\n")) {
                if (!line.trim()) continue;
                try {
                    const rec = JSON.parse(line) as JoinRecord | null;
                    if (rec && rec.groupId && rec.userId) this.entries.push(rec);
                } catch {
                    // A torn last line (crash mid-write) is skipped, the rest still loads
                }
            }
        } catch (e) {
            console.error(`[group-joins] Could not read ${this.filePath}: ${errorMessage(e)}`);
        }
        if (this.entries.length > this.maxEntries) this._compact();
    }

    _key(rec: Pick<JoinRecord, "groupId" | "userId" | "time">) {
        return `${rec.groupId}:${rec.userId}:${rec.time}`;
    }

    /**
     * Record joins. Duplicates (same group, member and time) are ignored.
     * @returns how many were new
     */
    add(records: JoinRecord[]): number {
        const seen = new Set(this.entries.slice(-500).map((r) => this._key(r)));
        const fresh = (records || []).filter((r) => r && r.groupId && r.userId && !seen.has(this._key(r)));
        if (!fresh.length) return 0;
        this.entries.push(...fresh);
        if (this.filePath) {
            try {
                mkdirSync(dirname(this.filePath), { recursive: true });
                appendFileSync(this.filePath, fresh.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
            } catch (e) {
                console.error(`[group-joins] Could not write ${this.filePath}: ${errorMessage(e)}`);
            }
        }
        if (this.entries.length > Math.ceil(this.maxEntries * 1.2)) this._compact();
        return fresh.length;
    }

    _compact() {
        this.entries = this.entries.slice(-this.maxEntries);
        if (!this.filePath) return;
        try {
            writeFileSync(this.filePath, this.entries.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
        } catch (e) {
            console.error(`[group-joins] Could not compact ${this.filePath}: ${errorMessage(e)}`);
        }
    }

    /**
     * Joins matching the filters, oldest to newest, keeping the most recent `limit`.
     * @param q.since - ms, inclusive
     * @param q.until - ms, inclusive
     */
    query({
        threadId = null,
        userId = null,
        since = null,
        until = null,
        limit = 50,
    }: {
        threadId?: string | null;
        userId?: string | null;
        since?: number | null;
        until?: number | null;
        limit?: number;
    } = {}): { joins: JoinRecord[]; total: number } {
        const hit = this.entries
            .filter(
                (r) =>
                    (!threadId || r.groupId === String(threadId)) &&
                    (!userId || r.userId === String(userId)) &&
                    (since === null || r.time >= since) &&
                    (until === null || r.time <= until),
            )
            .sort((a, b) => a.time - b.time);
        return { joins: hit.slice(-Math.max(1, limit)), total: hit.length };
    }
}
