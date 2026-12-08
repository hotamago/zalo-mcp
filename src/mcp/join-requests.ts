/**
 * Group join requests: people waiting for approval to join a group that requires it.
 *
 * Zalo pushes a "join_request" group event (uids only, no names) when someone asks to join. The
 * authoritative list is getPendingGroupMembers(groupId), which also carries display names, and
 * reviewPendingMemberRequest approves or rejects. Both need this account to be the group's owner
 * or a deputy, and the group to require approval.
 */

import type { GroupEventLike } from "./group-joins.ts";
import type { BufferedMessage } from "./message-normalize.ts";

/** zca-js GroupEventType.JOIN_REQUEST */
const JOIN_REQUEST = "join_request";

/** Buffer message type for a join request, read by agents next to ordinary messages. */
export const JOIN_REQUEST_MESSAGE_TYPE = "group.join_request";

/** zca-js ReviewPendingMemberRequestStatus → readable outcome. */
const REVIEW_STATUS: Record<number, string> = {
    0: "done",
    170: "not_pending",
    178: "already_member",
    166: "no_permission",
};

/** One pending request to join a group. */
export interface JoinRequestRecord {
    groupId: string;
    userId: string;
    time: number;
    totalPending: number | null;
}

/**
 * Turn one zca-js group event into join-request records (one per person). Anything else gives [].
 * @param event - zca-js group_event ({ type, threadId, data })
 */
export function joinRequestRecordsFromEvent(
    event: GroupEventLike | null | undefined,
    now: number = Date.now(),
): JoinRequestRecord[] {
    if (!event || event.type !== JOIN_REQUEST) return [];
    const data = (event.data || {}) as {
        groupId?: string;
        group_id?: string;
        time?: unknown;
        totalPending?: unknown;
        uids?: unknown;
    };
    const groupId = String(event.threadId || data.groupId || data.group_id || "");
    if (!groupId) return [];
    const t = Number(data.time);
    const time = Number.isFinite(t) && t > 0 ? t : now;
    const total = Number(data.totalPending);
    const uids: unknown[] = Array.isArray(data.uids) ? data.uids : [];
    const seen = new Set<string>();
    const out: JoinRequestRecord[] = [];
    for (const u of uids) {
        const userId = String(u || "").trim();
        if (!userId || seen.has(userId)) continue;
        seen.add(userId);
        out.push({ groupId, userId, time, totalPending: Number.isFinite(total) ? total : null });
    }
    return out;
}

/**
 * The live-buffer message for one join request. The applicant is the sender.
 * @param name - display name from getPendingGroupMembers, when known
 */
export function joinRequestToBufferMessage(rec: JoinRequestRecord, name: string | null = null): BufferedMessage {
    const who = name || rec.userId;
    return {
        id: `joinreq:${rec.groupId}:${rec.userId}:${rec.time}`,
        threadId: rec.groupId,
        threadType: "group",
        senderId: rec.userId,
        senderName: name || null,
        text: `[${who} asked to join the group]`,
        timestamp: rec.time,
        type: JOIN_REQUEST_MESSAGE_TYPE,
        attachment: null,
        replyTo: null,
        event: { kind: "join_request", totalPending: rec.totalPending, time: rec.time },
    };
}

/**
 * Normalise getPendingGroupMembers output into { time, requests: [{userId, name, avatar}] }.
 */
export function pendingFromApi(res: { users?: unknown; time?: unknown } | null | undefined): {
    time: number | null;
    requests: { userId: string; name: string | null; avatar: string | null }[];
} {
    // zca-js GetPendingGroupMembersResponse, read defensively
    const users = (Array.isArray(res?.users) ? res.users : []) as ({
        uid?: unknown;
        dpn?: string;
        avatar?: string;
    } | null)[];
    return {
        time: Number(res?.time) || null,
        requests: users
            .map((u) => ({ userId: String(u?.uid || ""), name: u?.dpn || null, avatar: u?.avatar || null }))
            .filter((u) => u.userId),
    };
}

/**
 * Normalise reviewPendingMemberRequest output into one outcome per requested member.
 * A member Zalo did not report back is "unknown" rather than silently counted as done.
 * @param res - { [memberId]: statusCode }
 */
export function reviewOutcomes(
    res: unknown,
    userIds: string[],
): { userId: string; outcome: string; code: number | null }[] {
    const map = (res && typeof res === "object" ? res : {}) as Record<string, unknown>;
    return userIds.map((id) => {
        const raw = map[id];
        const code = raw === undefined || raw === null || raw === "" ? null : Number(raw);
        let outcome = "unknown";
        if (code !== null && Number.isFinite(code)) outcome = REVIEW_STATUS[code] || `error_${code}`;
        return { userId: id, outcome, code: Number.isFinite(code) ? code : null };
    });
}

/** Hint added to errors: the usual reason a review or listing fails. */
export const ADMIN_HINT =
    "This account must be the group's owner or a deputy, and the group must require approval for new members.";
