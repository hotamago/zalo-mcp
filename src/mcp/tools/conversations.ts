/**
 * zalo_conversations: the chat list. Recent chats, pinned / archived / hidden / muted / unread-marked, labels, auto
 * delete; and the matching changes (pin, hide, mute, archive, mark unread, delete the chat, labels...).
 */

import { ChatTTL, MuteDuration } from "zca-js";
import { z } from "zod";
import { clean, idList, iso } from "./kit.ts";

import type { ActionArgs, ActionToolSpec, ToolContext } from "./action-tool.ts";

/** Mute durations by name, in seconds (Zalo's MuteDuration). */
export const MUTE_DURATIONS: Readonly<Record<string, MuteDuration>> = Object.freeze({
    "1h": MuteDuration.ONE_HOUR,
    "4h": MuteDuration.FOUR_HOURS,
    forever: MuteDuration.FOREVER,
    until8am: MuteDuration.UNTIL_8AM,
});
/** Auto-delete timers by name, in ms (Zalo's ChatTTL). */
export const AUTO_DELETE: Readonly<Record<string, ChatTTL>> = Object.freeze({
    off: ChatTTL.NO_DELETE,
    "1d": ChatTTL.ONE_DAY,
    "7d": ChatTTL.SEVEN_DAYS,
    "14d": ChatTTL.FOURTEEN_DAYS,
});

const params: Record<string, z.ZodTypeAny> = {
    threadId: z.string().describe('Thread id (user id for a DM, group id for a group, "self" = your own cloud chat)'),
    threadIds: z.array(z.string()).describe("Several thread ids of the same type (pin/unpin, hide/unhide, archive)"),
    threadType: z
        .union([z.number().int().min(0).max(1), z.enum(["dm", "user", "group"])])
        .describe("0/'dm' or 1/'group'. Omit to detect from the id"),
    duration: z.enum(["1h", "4h", "until8am", "forever"]).describe("mute: how long (default forever)"),
    ttl: z.enum(["off", "1d", "7d", "14d"]).describe("set_auto_delete: delete messages after this long"),
    pin: z.string().describe("set_hidden_pin: the PIN (4 digits) that unlocks hidden chats"),
    labels: z
        .array(z.record(z.string(), z.unknown()))
        .describe("update_labels: the full new label list (read it with action=labels first, edit, send back)"),
    version: z.number().int().describe("update_labels: the label list version from action=labels"),
    limit: z.number().int().min(1).max(500).describe("recent: how many per kind (default 30)"),
    kind: z.enum(["all", "dm", "group"]).describe("recent: which chats (default all)"),
    lastMsgId: z.string().describe("delete_chat: id of the newest message (looked up from history when omitted)"),
    lastCliMsgId: z.string().describe("delete_chat: its cliMsgId (looked up when omitted)"),
    lastSenderId: z.string().describe("delete_chat: who sent it (looked up when omitted)"),
};

/**
 * Newest message the server knows in a thread (for delete_chat).
 */
function newestKnown(
    ctx: ToolContext,
    threadId: string,
): { msgId: string; cliMsgId?: string | null; senderId?: string | null } | null {
    try {
        const res = ctx.historyStore?.query?.({ threadId, limit: 1 });
        const m = res?.messages?.[res.messages.length - 1];
        if (m) return m;
    } catch {
        // fall through
    }
    const buffered = ctx.buffer?.read?.(threadId, 0, 9999)?.messages || [];
    const b = buffered[buffered.length - 1];
    return b ? { msgId: b.id, cliMsgId: b.cliMsgId, senderId: b.senderId } : null;
}

/**
 * Same-type target list for the bulk actions.
 */
function targets(ctx: ToolContext, a: ActionArgs): { ids: string[]; type: 0 | 1 } {
    const ids = idList(a.threadIds || a.threadId);
    return { ids, type: ctx.threadType(ids[0], a.threadType) };
}

export const conversationsTool: ActionToolSpec = {
    name: "zalo_conversations",
    title: "Zalo Chat List",
    intro:
        "The chat list (hộp thư): recent chats with names, pinned, archived, hidden, muted, marked unread, labels and " +
        "auto-delete timers; and the changes a user makes there: pin, hide behind a PIN, mute, archive, mark " +
        "unread/read, auto-delete, delete the whole chat (for you), edit labels. Messages themselves: zalo_get_history.",
    params,
    actions: {
        recent: {
            summary: "Recent chats (friends by last interaction, plus groups), with thread ids and names.",
            run: async (ctx, a) => {
                const api = ctx.api();
                const limit = a.limit ?? 30;
                const kind = a.kind || "all";
                const chats: Record<string, unknown>[] = [];
                if (kind !== "group") {
                    const friends = await api.getAllFriends();
                    (Array.isArray(friends) ? friends : [])
                        .filter((f) => f.lastActionTime > 0)
                        .sort((x, y) => y.lastActionTime - x.lastActionTime)
                        .slice(0, limit)
                        .forEach((f) =>
                            chats.push(
                                clean({
                                    threadId: f.userId,
                                    threadType: 0,
                                    name: f.displayName || f.zaloName,
                                    lastActive: iso(f.lastActionTime),
                                }),
                            ),
                        );
                }
                if (kind !== "dm") {
                    const groups = await api.getAllGroups();
                    const ids = Object.keys(groups?.gridVerMap || {}).slice(0, limit);
                    for (let i = 0; i < ids.length; i += 50) {
                        const info = await api.getGroupInfo(ids.slice(i, i + 50));
                        for (const [id, g] of Object.entries(info?.gridInfoMap || {})) {
                            chats.push(
                                clean({ threadId: id, threadType: 1, name: g.name, totalMember: g.totalMember }),
                            );
                        }
                    }
                }
                const pinned = await api.getPinConversations().catch(() => null);
                return { count: chats.length, chats, pinned: pinned?.conversations };
            },
        },
        pinned: { summary: "Pinned chats.", run: (ctx) => ctx.api().getPinConversations() },
        archived: { summary: "Archived chats.", run: (ctx) => ctx.api().getArchivedChatList() },
        hidden: { summary: "Chats hidden behind a PIN.", run: (ctx) => ctx.api().getHiddenConversations() },
        muted: {
            summary: "Muted chats and until when.",
            run: async (ctx) => {
                const r = await ctx.api().getMute();
                const row = (e: { id: string; duration: number; startTime: number }, t: 0 | 1) =>
                    clean({
                        threadId: e.id,
                        threadType: t,
                        until: e.duration === -1 ? "forever" : iso((e.startTime + e.duration) * 1000),
                    });
                return {
                    dms: (r?.chatEntries || []).map((e) => row(e, 0)),
                    groups: (r?.groupChatEntries || []).map((e) => row(e, 1)),
                };
            },
        },
        unread_marks: { summary: "Chats marked as unread by hand.", run: (ctx) => ctx.api().getUnreadMark() },
        labels: {
            summary: "Labels (Family, Work...) and the chats in each; version for update_labels.",
            run: (ctx) => ctx.api().getLabels(),
        },
        auto_delete_status: {
            summary: "Chats with an auto-delete timer.",
            run: (ctx) => ctx.api().getAutoDeleteChat(),
        },
        pin: {
            summary: "Pin chats to the top.",
            write: true,
            needs: ["threadId|threadIds"],
            run: (ctx, a) => {
                const t = targets(ctx, a);
                return ctx.api().setPinnedConversations(true, t.ids, t.type);
            },
        },
        unpin: {
            summary: "Unpin chats.",
            write: true,
            needs: ["threadId|threadIds"],
            run: (ctx, a) => {
                const t = targets(ctx, a);
                return ctx.api().setPinnedConversations(false, t.ids, t.type);
            },
        },
        hide: {
            summary: "Hide chats behind the hidden-chat PIN.",
            write: true,
            needs: ["threadId|threadIds"],
            run: (ctx, a) => {
                const t = targets(ctx, a);
                return ctx.api().setHiddenConversations(true, t.ids, t.type);
            },
        },
        unhide: {
            summary: "Show hidden chats again.",
            write: true,
            needs: ["threadId|threadIds"],
            run: (ctx, a) => {
                const t = targets(ctx, a);
                return ctx.api().setHiddenConversations(false, t.ids, t.type);
            },
        },
        set_hidden_pin: {
            summary: "Set the PIN for hidden chats.",
            write: true,
            needs: ["pin"],
            run: (ctx, a) => ctx.api().updateHiddenConversPin(a.pin),
        },
        reset_hidden_pin: {
            summary: "Remove the hidden-chat PIN.",
            write: true,
            run: (ctx) => ctx.api().resetHiddenConversPin(),
        },
        mute: {
            summary: "Mute notifications of a chat (duration 1h, 4h, until8am, forever).",
            write: true,
            needs: ["threadId"],
            run: (ctx, a) =>
                ctx
                    .api()
                    .setMute(
                        { action: 1, duration: MUTE_DURATIONS[a.duration || "forever"] },
                        a.threadId,
                        ctx.threadType(a.threadId, a.threadType),
                    ),
        },
        unmute: {
            summary: "Unmute a chat.",
            write: true,
            needs: ["threadId"],
            run: (ctx, a) => ctx.api().setMute({ action: 3 }, a.threadId, ctx.threadType(a.threadId, a.threadType)),
        },
        archive: {
            summary: "Move chats to the archive.",
            write: true,
            needs: ["threadId|threadIds"],
            run: (ctx, a) => {
                const t = targets(ctx, a);
                return ctx.api().updateArchivedChatList(
                    true,
                    t.ids.map((id) => ({ id, type: t.type })),
                );
            },
        },
        unarchive: {
            summary: "Take chats out of the archive.",
            write: true,
            needs: ["threadId|threadIds"],
            run: (ctx, a) => {
                const t = targets(ctx, a);
                return ctx.api().updateArchivedChatList(
                    false,
                    t.ids.map((id) => ({ id, type: t.type })),
                );
            },
        },
        mark_unread: {
            summary: "Mark a chat as unread.",
            write: true,
            needs: ["threadId"],
            run: (ctx, a) => ctx.api().addUnreadMark(a.threadId, ctx.threadType(a.threadId, a.threadType)),
        },
        mark_read: {
            summary: "Remove the unread mark of a chat.",
            write: true,
            needs: ["threadId"],
            run: (ctx, a) => ctx.api().removeUnreadMark(a.threadId, ctx.threadType(a.threadId, a.threadType)),
        },
        set_auto_delete: {
            summary: "Auto-delete messages of a chat after 1d / 7d / 14d, or off.",
            write: true,
            needs: ["threadId", "ttl"],
            run: (ctx, a) =>
                ctx
                    .api()
                    .updateAutoDeleteChat(AUTO_DELETE[a.ttl], a.threadId, ctx.threadType(a.threadId, a.threadType)),
        },
        delete_chat: {
            summary: "Delete the whole chat history for this account (others keep theirs). Cannot be undone.",
            write: true,
            needs: ["threadId"],
            run: (ctx, a) => {
                const known = a.lastMsgId ? null : newestKnown(ctx, a.threadId);
                const last = {
                    globalMsgId: a.lastMsgId || known?.msgId,
                    cliMsgId: a.lastCliMsgId || known?.cliMsgId,
                    ownerId: a.lastSenderId || known?.senderId,
                };
                if (!last.globalMsgId || !last.cliMsgId || !last.ownerId) {
                    throw new Error(
                        "the newest message of this chat is unknown here; read it first with zalo_get_history (or pass lastMsgId, lastCliMsgId, lastSenderId)",
                    );
                }
                return ctx.api().deleteChat(last, a.threadId, ctx.threadType(a.threadId, a.threadType));
            },
        },
        update_labels: {
            summary: "Replace the label list (create, rename, recolor labels, move chats between them).",
            write: true,
            needs: ["labels", "version"],
            run: (ctx, a) => ctx.api().updateLabels({ labelData: a.labels, version: a.version }),
        },
    },
};
