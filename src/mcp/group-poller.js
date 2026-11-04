/**
 * Group poller for `mcp start --no-listen`.
 *
 * Zalo keeps ONE Web (WebSocket) connection per account, so running the listener next to the
 * owner's own Zalo Web tab kicks one of them. Without the listener, new group messages are read
 * over plain HTTP (`getGroupChatHistory`), which does not touch that connection.
 *
 * Cost is bounded by configuration, not by account size: only the listed groups are polled, one
 * request per group per interval, run sequentially. DMs have no HTTP history API in zca-js, so
 * they are not covered in this mode.
 */

import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";

export class GroupPoller {
    /**
     * @param {object} opts
     * @param {() => object} opts.api - Returns the current zca-js API instance
     * @param {string[]} opts.groupIds - Groups to poll
     * @param {number} opts.intervalMs - Delay between two rounds
     * @param {number} opts.count - Messages requested per group per round
     * @param {string} opts.statePath - Where the last seen timestamp per group is kept across restarts
     * @param {(raw: object, isGap: boolean) => void} opts.onMessage - Called for each message newer than the last seen
     * @param {(raws: object[]) => void} opts.onSeed - Called with a group's messages on its very first poll
     */
    constructor({ api, groupIds, intervalMs, count, statePath, onMessage, onSeed }) {
        this._api = api;
        this._groupIds = [...new Set(groupIds.map(String))];
        this._intervalMs = intervalMs;
        this._count = count;
        this._statePath = statePath;
        this._onMessage = onMessage;
        this._onSeed = onSeed;
        this._lastTs = this._load();
        this._timer = null;
        this._stopped = false;
    }

    _load() {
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
            console.error("[poll] Could not save poll state:", e.message);
        }
    }

    /**
     * Poll one group once.
     * @returns {Promise<number>} number of new messages delivered
     */
    async pollGroup(groupId) {
        const res = await this._api().getGroupChatHistory(groupId, this._count);
        const raws = (res?.groupMsgs || [])
            .filter((m) => m?.data?.msgId)
            .sort((a, b) => Number(a.data.ts) - Number(b.data.ts));
        const known = this._lastTs[groupId];
        if (known === undefined) {
            // First time this group is seen: everything returned is history, not news.
            this._onSeed(raws);
        } else {
            const fresh = raws.filter((m) => Number(m.data.ts) > known);
            // More new messages than one page holds: some may be missing, so say so.
            const isGap = fresh.length === raws.length && raws.length >= this._count;
            for (const raw of fresh) this._onMessage(raw, isGap);
        }
        const newest = raws.length ? Number(raws[raws.length - 1].data.ts) : (known ?? 0);
        this._lastTs[groupId] = Math.max(known ?? 0, newest);
        return known === undefined ? 0 : raws.filter((m) => Number(m.data.ts) > known).length;
    }

    async pollAll() {
        let delivered = 0;
        for (const gid of this._groupIds) {
            if (this._stopped) break;
            try {
                delivered += await this.pollGroup(gid);
            } catch (e) {
                console.error(`[poll] group ${gid}: ${e.message}`);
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
