/**
 * This account's own cloud chat ("Cloud của tôi", send-to-self). It is a DM whose thread id is NOT the account's user
 * id: Zalo gives it its own id, which the cloud message service reveals when asked for the account's own id with
 * isOA. Tools accept "self" / "me" / "cloud" for it, so an agent can test or take notes without knowing the id.
 */

import type { API } from "zca-js";
import { getOwnId } from "../../core/zalo-client.ts";

/** Words that mean the own cloud chat. */
export const SELF_ALIASES = Object.freeze(["self", "me", "cloud", "mycloud"]);

/** own user id -> cloud chat thread id */
const cache: Map<string, string> = new Map();

/**
 * Whether a thread argument names the own cloud chat by alias.
 */
export function isSelfAlias(threadId: unknown): boolean {
    return typeof threadId === "string" && SELF_ALIASES.includes(threadId.trim().toLowerCase());
}

/** What finding the cloud chat needs of the zca-js API. */
export type CloudApi = Pick<API, "getCloudMessage">;

/**
 * Thread id of the own cloud chat (cached per account).
 * @param api - zca-js API
 */
export async function ownCloudId(api: CloudApi): Promise<string> {
    const me = String(getOwnId() || "");
    if (!me) throw new Error("Not logged in. Run: javis-zalo login");
    const hit = cache.get(me);
    if (hit) return hit;
    const page = await api.getCloudMessage(me, undefined, { isOA: true });
    const first = (page?.groupMsgs || []).find((m) => m?.data?.idTo || m?.threadId);
    const id = first?.data?.idTo || first?.threadId;
    if (!id) {
        throw new Error(
            "the own cloud chat (Cloud của tôi) is empty, so its id is unknown; send anything to it once from the Zalo app",
        );
    }
    cache.set(me, String(id));
    return String(id);
}

/** The cloud chat id if known without a request, else null. */
export function knownCloudId(): string | null {
    return cache.get(String(getOwnId() || "")) || null;
}

/** Replace a self alias by the real thread id; other ids pass through. */
export async function resolveSelf(api: CloudApi, threadId: string): Promise<string> {
    return isSelfAlias(threadId) ? ownCloudId(api) : threadId;
}

/** For tests. */
export function __clearSelfCache() {
    cache.clear();
}
