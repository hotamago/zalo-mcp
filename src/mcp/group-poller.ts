/**
 * Group poller for `mcp start --no-listen`.
 *
 * Zalo keeps ONE Web (WebSocket) connection per account, so running the listener next to the
 * owner's own Zalo Web tab kicks one of them. Without the listener, new group messages are read
 * over plain HTTP from Zalo's cloud message service (`getCloudMessage`, zca-js 2.4+; the old
 * `/api/group/history` endpoint behind `getGroupChatHistory` now answers 404), which does not touch
 * that connection.
 *
 * One request per group per round returns the newest page (up to 50 messages). When the whole page
 * is newer than the last message seen, older pages are fetched (bounded by `maxPages`) so a busy
 * group does not lose messages between two rounds; only when that bound is hit is the batch flagged
 * as a possible gap. Groups are polled sequentially; cost is bounded by the configured group list.
 */

import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import type { API, GroupMessage } from "zca-js";
import { errorCode, errorMessage } from "../utils/errors.ts";

/** zca-js before 2.4 has no getCloudMessage, only the legacy history call. */
export type PollApi = Pick<API, "getGroupChatHistory"> & Partial<Pick<API, "getCloudMessage">>;

export class GroupPoller {
    _stopped: boolean;
    _timer: ReturnType<typeof setTimeout> | null;
    /** groupId → newest message time seen (ms) */
    _lastTs: Record<string, number>;
    _onSeed: (raws: GroupMessage[]) => void;
    _onMessage: (raw: GroupMessage, isGap: boolean) => void;
    _statePath: string;
    _maxPages: number;
    _count: number;
    _intervalMs: number;
    _groupIds: string[];
    _api: () => PollApi;
    /**
     * @param opts.api - Returns the current zca-js API instance
     * @param opts.groupIds - Groups to poll
     * @param opts.intervalMs - Delay between two rounds
     * @param opts.count - Only for the legacy `getGroupChatHistory` fallback: messages per request
     * @param opts.maxPages - Pages fetched per group per round when it is busy (default 5, 50 messages each)
     * @param opts.statePath - Where the last seen timestamp per group is kept across restarts
     * @param opts.onMessage - Called for each message newer than the last seen
     * @param opts.onSeed - Called with a group's messages on its very first poll
     */
    constructor({
        api,
        groupIds,
        intervalMs,
        count = 30,
        maxPages = 5,
        statePath,
        onMessage,
        onSeed,
    }: {
        api: () => PollApi;
        groupIds: string[];
        intervalMs: number;
        count?: number;
        maxPages?: number;
        statePath: string;
        onMessage: (raw: GroupMessage, isGap: boolean) => void;
        onSeed: (raws: GroupMessage[]) => void;
    }) {
        this._api = api;
        this._groupIds = [...new Set(groupIds.map(String))];
        this._intervalMs = intervalMs;
        this._count = count;
        this._maxPages = Math.max(1, maxPages);
        this._statePath = statePath;
        this._onMessage = onMessage;
        this._onSeed = onSeed;
        this._lastTs = this._load();
        this._timer = null;
        this._stopped = false;
    }

    _load(): Record<string, number> {
        try {
            if (existsSync(this._statePath)) return JSON.parse(readFileSync(this._statePath, "utf-8")) || {};
        } catch {}
        return {};
    }

    _save() {
        try {
            const tmp = `${this._statePath}.tmp`;
            writeFileSync(tmp, JSON.stringify(this._lastTs), { mode: 0o600 });
            renameSync(tmp, this._statePath);
        } catch (e) {
            console.error("[poll] Could not save poll state:", errorMessage(e));
        }
    }

    /**
     * Newest messages of a group, paging back while the page is still all newer than `known`.
     * @param known - last seen timestamp (ms), undefined on the first poll
     * @returns raws oldest first; complete=false when older new messages may be missing
     */
    async fetchSince(groupId: string, known: number | undefined): Promise<{ raws: GroupMessage[]; complete: boolean }> {
        const api = this._api();
        const ts = (m: GroupMessage) => Number(m?.data?.ts);
        if (typeof api.getCloudMessage !== "function") {
            // zca-js before 2.4: the legacy endpoint (removed by Zalo, kept for old installs).
            const res = await api.getGroupChatHistory(groupId, this._count);
            const raws = (res?.groupMsgs || []).filter((m) => m?.data?.msgId);
            const fresh = known === undefined ? raws : raws.filter((m) => ts(m) > known);
            return {
                raws,
                complete: !(known !== undefined && fresh.length === raws.length && raws.length >= this._count),
            };
        }
        const cloud = api as Pick<API, "getCloudMessage">; // checked above
        const byId = new Map<string, GroupMessage>();
        let page = await cloud.getCloudMessage(groupId);
        for (const m of page?.groupMsgs || []) if (m?.data?.msgId) byId.set(String(m.data.msgId), m);
        let pages = 1;
        let complete = true;
        while (known !== undefined) {
            const all = [...byId.values()];
            const oldest = all.length ? Math.min(...all.map(ts)) : -Infinity;
            if (!(oldest > known)) break; // reached what was seen last round
            if (!page?.hasMore) break; // nothing older exists
            if (pages >= this._maxPages) {
                complete = false;
                break;
            }
            let next;
            try {
                next = await cloud.getCloudMessage(groupId, page.lastMsgId, { isOld: page.isOld });
            } catch (e) {
                if (errorCode(e) === -69) break; // server: nothing more to load
                throw e;
            }
            pages++;
            const got = (next?.groupMsgs || []).filter((m) => m?.data?.msgId);
            if (!got.length && (next?.isFiltered || next?.lastMsgId === page.lastMsgId)) break;
            for (const m of got) byId.set(String(m.data.msgId), m);
            page = next;
        }
        return { raws: [...byId.values()], complete };
    }

    /**
     * Poll one group once.
     * @returns number of new messages delivered
     */
    async pollGroup(groupId: string): Promise<number> {
        const known = this._lastTs[groupId];
        const { raws: unsorted, complete } = await this.fetchSince(groupId, known);
        const raws = unsorted.sort((a, b) => Number(a.data.ts) - Number(b.data.ts));
        let delivered = 0;
        if (known === undefined) {
            // First time this group is seen: everything returned is history, not news.
            this._onSeed(raws);
            if (raws.length === 0) {
                console.error(
                    `[poll] group ${groupId}: Zalo's cloud message service returned no messages for it; ` +
                        "new ones still show up here, or live through the browser relay (extension)",
                );
            }
        } else {
            const fresh = raws.filter((m) => Number(m.data.ts) > known);
            // Older new messages may be missing (the page bound was hit): say so.
            for (const raw of fresh) this._onMessage(raw, !complete);
            delivered = fresh.length;
        }
        const newest = raws.length ? Number(raws[raws.length - 1].data.ts) : (known ?? 0);
        this._lastTs[groupId] = Math.max(known ?? 0, newest);
        return delivered;
    }

    async pollAll() {
        let delivered = 0;
        for (const gid of this._groupIds) {
            if (this._stopped) break;
            try {
                delivered += await this.pollGroup(gid);
            } catch (e) {
                console.error(`[poll] group ${gid}: ${errorMessage(e)}`);
            }
        }
        this._save();
        return delivered;
    }

    start() {
        if (this._groupIds.length === 0) {
            console.error("[poll] No groups to poll (set pollGroups in mcp-config.json or --poll-groups).");
            return;
        }
        const loop = async () => {
            if (this._stopped) return;
            await this.pollAll();
            if (!this._stopped) this._timer = setTimeout(loop, this._intervalMs);
        };
        loop();
        console.error(`[poll] Polling ${this._groupIds.length} group(s) every ${Math.round(this._intervalMs / 1000)}s`);
    }

    stop() {
        this._stopped = true;
        if (this._timer) clearTimeout(this._timer);
    }
}
