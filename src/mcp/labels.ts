/**
 * Zalo conversation labels ("thẻ phân loại", the tags an owner puts on chats in the Zalo app).
 *
 * zca-js `getLabels()` returns `{ labelData: [{ id, text, conversations, color, emoji, ... }], version }`.
 * `conversations` holds Zalo's conversation ids: a user id for a 1-1 chat, "g" + group id for a group.
 * This module turns that into thread ids the other tools use, and caches the list briefly so a caller
 * that asks on every incoming message (Javis' bot) does not hit Zalo each time.
 */

import type { GetLabelsResponse, LabelData } from "zca-js";

/** Seconds the label list is reused before asking Zalo again. Labels change by hand in the app, rarely. */
export const LABEL_CACHE_SECONDS = 60;

const GROUP_PREFIX = /^g(\d+)$/;

/** A thread a label is on. */
export interface LabelThread {
    threadId: string;
    threadType: 0 | 1;
}

/** A label, flattened. */
export interface Label {
    id: number | null;
    name: string;
    emoji: string;
    color: string;
    threads: LabelThread[];
}

/** One snapshot of the label list. */
export interface LabelSnapshot {
    at: number;
    labels: Label[];
    version: number | null;
    lastUpdateTime: number | null;
}

/**
 * One Zalo conversation id as `{ threadId, threadType }` (0 = user, 1 = group), or null when blank.
 */
export function threadOfConversation(conv: unknown): LabelThread | null {
    const s = String(conv ?? "").trim();
    if (!s) return null;
    const m = GROUP_PREFIX.exec(s);
    return m ? { threadId: m[1], threadType: 1 } : { threadId: s, threadType: 0 };
}

/**
 * Labels in a stable shape: `[{ id, name, emoji, color, threads: [{ threadId, threadType }] }]`, in the
 * order the owner arranged them in Zalo (`offset`). Garbage entries are dropped, never thrown on.
 * @param raw - zca-js getLabels() result
 */
export function normalizeLabels(raw: { labelData?: unknown } | null | undefined): Label[] {
    // Zalo's payload (zca-js LabelData), read defensively: fields can be missing or of another type.
    const list = (Array.isArray(raw?.labelData) ? raw.labelData : []) as Partial<Record<keyof LabelData, unknown>>[];
    return list
        .filter((l) => l && typeof l === "object" && String(l.text ?? "").trim())
        .map((l) => {
            const seen = new Set<string>();
            const threads: LabelThread[] = [];
            for (const c of Array.isArray(l.conversations) ? l.conversations : []) {
                const t = threadOfConversation(c);
                if (t && !seen.has(t.threadId)) {
                    seen.add(t.threadId);
                    threads.push(t);
                }
            }
            return {
                id: (l.id ?? null) as number | null,
                name: String(l.text).trim(),
                emoji: String(l.emoji ?? ""),
                color: String(l.color ?? ""),
                offset: Number(l.offset ?? 0),
                threads,
            };
        })
        .sort((a, b) => a.offset - b.offset)
        .map(({ offset: _offset, ...rest }) => rest);
}

/**
 * The labels one thread carries, without the member lists: `[{ id, name, emoji, color }]`.
 */
export function labelsOfThread(labels: Label[], threadId: string): Omit<Label, "threads">[] {
    const id = String(threadId ?? "").trim();
    if (!id) return [];
    return labels.filter((l) => l.threads.some((t) => t.threadId === id)).map(({ threads: _threads, ...rest }) => rest);
}

/**
 * Cached reader around `api.getLabels()`.
 */
export function createLabelReader(
    api: { getLabels: () => Promise<Partial<GetLabelsResponse> | null | undefined> },
    { ttlSeconds = LABEL_CACHE_SECONDS, now = () => Date.now() }: { ttlSeconds?: number; now?: () => number } = {},
) {
    let cache: LabelSnapshot | null = null;
    let inflight: Promise<LabelSnapshot> | null = null;
    return async function read({ refresh = false }: { refresh?: boolean } = {}): Promise<
        LabelSnapshot & { cached: boolean }
    > {
        if (!refresh && cache && now() - cache.at < ttlSeconds * 1000) return { ...cache, cached: true };
        if (!inflight) {
            inflight = (async () => {
                const raw = await api.getLabels();
                const snapshot: LabelSnapshot = {
                    at: now(),
                    labels: normalizeLabels(raw),
                    version: raw?.version ?? null,
                    lastUpdateTime: raw?.lastUpdateTime ?? null,
                };
                cache = snapshot;
                return snapshot;
            })().finally(() => {
                inflight = null;
            });
        }
        return { ...(await inflight), cached: false };
    };
}
