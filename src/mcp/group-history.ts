/**
 * Read a group's messages from Zalo's server over HTTP (no WebSocket).
 *
 * Zalo removed `/api/group/history` (getGroupChatHistory now answers 404). zca-js 2.4 reads the cloud message
 * service instead: `getCloudMessage(groupId, lastMsgId?, { isOld })`, one page of up to 50 messages, newest first,
 * paged back with the previous page's `lastMsgId` and `isOld`. This module pages it until a target count or a point
 * in time is reached, and hands out a cursor to continue further back.
 */

import type { API, GroupMessage } from "zca-js";

/** What this module calls: the cloud message service, or the removed endpoint on an older zca-js. */
export type HistoryApi = Pick<API, "getGroupChatHistory"> & Partial<Pick<API, "getCloudMessage">>;

/** Messages per page of the cloud message service. */
export const CLOUD_PAGE_SIZE = 50;
/** Hard ceiling on pages per call (100 pages = 5000 messages). */
export const MAX_PAGES = 100;

export interface GroupHistoryOptions {
    count?: number;
    since?: number | null;
    until?: number | null;
    cursor?: string | null;
    maxPages?: number;
    filter?: (raw: GroupMessage) => boolean;
    isOA?: boolean;
}

export interface GroupHistoryResult {
    raws: GroupMessage[];
    cursor: string | null;
    hasMore: boolean;
    pages: number;
    reachedSince: boolean;
}

/** The message id and storage of a cursor from a previous result ("<msgId>:<0|1>", or a bare msgId). */
export function parseCursor(cursor: string | null | undefined): { msgId: string | null; isOld: number | null } {
    if (!cursor) return { msgId: null, isOld: null };
    const m = String(cursor).match(/^(\d+)(?::([01]))?$/);
    if (!m) throw new Error(`bad cursor "${cursor}" (expected "<msgId>:<0|1>" from a previous result)`);
    return { msgId: m[1], isOld: m[2] === undefined ? null : Number(m[2]) };
}

/** Timestamp (ms) of a raw message. */
const tsOf = (raw: GroupMessage): number => Number(raw?.data?.ts) || 0;

/**
 * Fetch group messages from the server, newest first, until `count` in-range messages or `since` is reached.
 * @param api - zca-js API
 */
export async function fetchGroupHistory(
    api: HistoryApi,
    groupId: string,
    opts: GroupHistoryOptions = {},
): Promise<GroupHistoryResult> {
    const count = Math.max(1, Math.min(Number(opts.count) || CLOUD_PAGE_SIZE, MAX_PAGES * CLOUD_PAGE_SIZE));
    const since = opts.since ?? null;
    const until = opts.until ?? null;
    const extra = opts.filter || (() => true);
    const inRange = (raw: GroupMessage) =>
        (since === null || tsOf(raw) >= since) && (until === null || tsOf(raw) <= until) && extra(raw);

    const getCloudMessage = api?.getCloudMessage;
    if (typeof getCloudMessage !== "function") {
        // Older zca-js: the removed endpoint is all there is.
        const res = await api.getGroupChatHistory(groupId, Math.min(count, CLOUD_PAGE_SIZE));
        const raws = (res?.groupMsgs || [])
            .filter((m) => m?.data?.msgId && inRange(m))
            .sort((a, b) => tsOf(a) - tsOf(b));
        return { raws, cursor: null, hasMore: !!res?.more, pages: 1, reachedSince: false };
    }

    const maxPages = Math.max(1, Math.min(Number(opts.maxPages) || Math.ceil(count / CLOUD_PAGE_SIZE) + 4, MAX_PAGES));
    const start = parseCursor(opts.cursor);
    let lastMsgId = start.msgId;
    let isOld = start.isOld ?? 0;
    let probeOld = start.msgId !== null && start.isOld === null; // bare msgId: storage unknown, try recent then old
    const seen = new Map<string, { raw: GroupMessage; isOld: number }>();
    let hasMore = true;
    let pages = 0;
    let reachedSince = false;

    while (pages < maxPages) {
        let page;
        try {
            page = await getCloudMessage.call(
                api,
                groupId,
                lastMsgId || undefined,
                opts.isOA ? { isOld, isOA: true } : { isOld },
            );
        } catch (e) {
            if ((e as { code?: number })?.code === -69) {
                hasMore = false; // "stop retry": nothing more for this request
                break;
            }
            throw e;
        }
        pages++;
        const batch = (page?.groupMsgs || []).filter((m) => m?.data?.msgId);
        if (!batch.length && probeOld) {
            probeOld = false;
            isOld = 1;
            continue;
        }
        probeOld = false;
        for (const raw of batch)
            if (!seen.has(String(raw.data.msgId))) seen.set(String(raw.data.msgId), { raw, isOld });
        hasMore = Number(page?.hasMore) === 1;
        const next = page?.lastMsgId ? String(page.lastMsgId) : null;
        const oldest = batch.length ? Math.min(...batch.map(tsOf)) : null;
        if (since !== null && oldest !== null && oldest < since) reachedSince = true;
        const stuck = !next || next === lastMsgId || (!batch.length && page?.isFiltered);
        lastMsgId = next;
        isOld = page?.isOld ? 1 : 0;
        const counted = [...seen.values()].filter((v) => inRange(v.raw)).length;
        if (!hasMore || stuck || reachedSince || counted >= count) break;
    }

    const ordered = [...seen.values()].filter((v) => inRange(v.raw)).sort((a, b) => tsOf(a.raw) - tsOf(b.raw));
    const kept = ordered.slice(-count);
    const trimmed = ordered.length > kept.length;
    let cursor = null;
    if (trimmed && kept.length) {
        cursor = `${kept[0].raw.data.msgId}:${kept[0].isOld}`;
    } else if (hasMore && !reachedSince && lastMsgId) {
        cursor = `${lastMsgId}:${isOld}`;
    }
    return {
        raws: kept.map((v) => v.raw),
        cursor,
        hasMore: trimmed || (hasMore && !reachedSince),
        pages,
        reachedSince,
    };
}
