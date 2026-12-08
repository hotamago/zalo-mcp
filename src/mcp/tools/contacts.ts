/**
 * zalo_contacts: people. Find by phone / username / name, profiles, online status, friend list and requests,
 * aliases, block/unblock.
 */

import { z } from "zod";
import { clean, idList, iso } from "./kit.ts";

import type { ActionToolSpec } from "./action-tool.ts";

/**
 * Compact profile from any of Zalo's user shapes (User, UserBasic, mini profile).
 */
export function compactUser(u: Record<string, unknown>): Record<string, unknown> {
    if (!u || typeof u !== "object") return u;
    return clean({
        userId: u.userId || u.uid || u.id,
        name: u.displayName || u.display_name || u.dName || u.zaloName || u.zalo_name,
        zaloName: u.zaloName || u.zalo_name,
        username: u.username,
        phone: u.phoneNumber,
        isFriend: u.isFr === undefined ? undefined : u.isFr === 1,
        isBlocked: u.isBlocked === undefined ? undefined : !!u.isBlocked,
        status: u.status,
        gender: u.gender,
        dob: u.sdob || undefined,
        lastActive: iso(u.lastActionTime),
        avatar: u.avatar,
        globalId: u.globalId,
    });
}

/**
 * Accent-insensitive lowercase.
 */
function fold(s: string): string {
    return String(s || "")
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .replace(/đ/gi, "d")
        .toLowerCase();
}

const params: Record<string, z.ZodTypeAny> = {
    userId: z.string().describe("User id"),
    userIds: z.array(z.string()).describe("Several user ids (info, mini_profiles, avatar_urls, qr)"),
    phone: z.string().describe("Phone number, e.g. 0912345678 or 84912345678 (find_phone)"),
    phones: z.array(z.string()).describe("Several phone numbers (find_phones)"),
    username: z.string().describe("Zalo username (find_username)"),
    query: z.string().describe("friends: only friends whose name contains this (accent-insensitive)"),
    alias: z.string().describe("Nickname shown for this friend (set_alias)"),
    message: z.string().describe("Text sent with a friend request (send_request)"),
    page: z.number().int().min(1).describe("Page for paged lists"),
    count: z.number().int().min(1).max(500).describe("Page size / max results"),
    raw: z.boolean().describe("Return Zalo's full payload instead of the compact view"),
};

export const contactsTool: ActionToolSpec = {
    name: "zalo_contacts",
    title: "Zalo Contacts and Friends",
    intro:
        "People on Zalo: find someone by phone, username or name, read profiles and online status, list friends, " +
        "handle friend requests, aliases, block and unblock. A user id found here is also the threadId of the DM with " +
        "that person (zalo_send_message threadType 0).",
    params,
    actions: {
        friends: {
            summary: "Friend list (name, id, phone if shared), newest interaction first; query filters by name.",
            run: async (ctx, a) => {
                const list = await ctx.api().getAllFriends();
                const all = (Array.isArray(list) ? list : []).sort(
                    (x, y) => (y.lastActionTime || 0) - (x.lastActionTime || 0),
                );
                const q = a.query ? fold(a.query) : null;
                const hits = q ? all.filter((f) => fold(`${f.displayName} ${f.zaloName}`).includes(q)) : all;
                const shown = hits.slice(0, a.count || 200);
                return {
                    count: shown.length,
                    total: hits.length,
                    friends: a.raw ? shown : shown.map(compactUser),
                };
            },
        },
        info: {
            summary: "Full profile of one or more users.",
            needs: ["userId|userIds"],
            run: async (ctx, a) => {
                const res = await ctx.api().getUserInfo(idList(a.userIds || a.userId));
                if (a.raw) return res;
                const profiles = Object.values(res?.changed_profiles || {}).map(compactUser);
                return { count: profiles.length, profiles, unchanged: res?.unchanged_profiles };
            },
        },
        mini_profiles: {
            summary: "Short profiles (name, avatar) of many users at once.",
            needs: ["userId|userIds"],
            run: (ctx, a) => ctx.api().getMiniProfiles(idList(a.userIds || a.userId)),
        },
        find_phone: {
            summary: "Find a Zalo account by phone number.",
            needs: ["phone"],
            run: async (ctx, a) => {
                const u = await ctx.api().findUser(a.phone);
                return a.raw ? u : compactUser(u);
            },
        },
        find_phones: {
            summary: "Find accounts for several phone numbers.",
            needs: ["phones"],
            run: (ctx, a) => ctx.api().getMultiUsersByPhones(idList(a.phones)),
        },
        find_username: {
            summary: "Find a Zalo account by username.",
            needs: ["username"],
            run: async (ctx, a) => {
                const u = await ctx.api().findUserByUsername(a.username);
                return a.raw ? u : compactUser(u);
            },
        },
        online: { summary: "Friends online now.", run: (ctx) => ctx.api().getFriendOnlines() },
        last_online: {
            summary: "When a user was last online.",
            needs: ["userId"],
            run: async (ctx, a) => {
                const r = await ctx.api().lastOnline(a.userId);
                return { ...r, lastOnlineISO: iso(r?.lastOnline) };
            },
        },
        recommendations: {
            summary: "People Zalo suggests to add, and received friend requests.",
            run: (ctx) => ctx.api().getFriendRecommendations(),
        },
        sent_requests: {
            summary: "Friend requests this account sent and that are still pending.",
            run: (ctx) => ctx.api().getSentFriendRequest(),
        },
        request_status: {
            summary: "Friend request status with one user.",
            needs: ["userId"],
            run: (ctx, a) => ctx.api().getFriendRequestStatus(a.userId),
        },
        aliases: {
            summary: "Nicknames set for friends.",
            run: (ctx, a) => ctx.api().getAliasList(a.count ?? 100, a.page ?? 1),
        },
        close_friends: { summary: "Close friends list.", run: (ctx) => ctx.api().getCloseFriends() },
        related_groups: {
            summary: "Groups this account shares with a user.",
            needs: ["userId|userIds"],
            run: (ctx, a) => ctx.api().getRelatedFriendGroup(idList(a.userIds || a.userId)),
        },
        qr: {
            summary: "QR code (image URL) of users' profiles.",
            needs: ["userId|userIds"],
            run: (ctx, a) => ctx.api().getQR(idList(a.userIds || a.userId)),
        },
        avatar_urls: {
            summary: "Avatar URLs of users.",
            needs: ["userId|userIds"],
            run: (ctx, a) => ctx.api().getAvatarUrlProfile(idList(a.userIds || a.userId)),
        },
        full_avatar: {
            summary: "Full-size avatar of a user.",
            needs: ["userId"],
            run: (ctx, a) => ctx.api().getFullAvatar(a.userId),
        },
        biz_account: {
            summary: "Business account details of a user.",
            needs: ["userId"],
            run: (ctx, a) => ctx.api().getBizAccount(a.userId),
        },
        extra_info: {
            summary: "Extra friend info Zalo keeps (e.g. how you became friends).",
            needs: ["userId|userIds"],
            run: (ctx, a) => ctx.api().getExtraFriendInfo(idList(a.userIds || a.userId)),
        },
        send_request: {
            summary: "Send a friend request with a message.",
            write: true,
            needs: ["userId"],
            run: (ctx, a) => ctx.api().sendFriendRequest(a.message || "", a.userId),
        },
        accept_request: {
            summary: "Accept a friend request.",
            write: true,
            needs: ["userId"],
            run: (ctx, a) => ctx.api().acceptFriendRequest(a.userId),
        },
        reject_request: {
            summary: "Reject a friend request.",
            write: true,
            needs: ["userId"],
            run: (ctx, a) => ctx.api().rejectFriendRequest(a.userId),
        },
        undo_request: {
            summary: "Withdraw a friend request you sent.",
            write: true,
            needs: ["userId"],
            run: (ctx, a) => ctx.api().undoFriendRequest(a.userId),
        },
        remove_friend: {
            summary: "Unfriend.",
            write: true,
            needs: ["userId"],
            run: (ctx, a) => ctx.api().removeFriend(a.userId),
        },
        set_alias: {
            summary: "Set the nickname shown for a friend.",
            write: true,
            needs: ["userId", "alias"],
            run: (ctx, a) => ctx.api().changeFriendAlias(a.alias, a.userId),
        },
        remove_alias: {
            summary: "Remove a friend's nickname.",
            write: true,
            needs: ["userId"],
            run: (ctx, a) => ctx.api().removeFriendAlias(a.userId),
        },
        block: {
            summary: "Block a user (no messages or calls).",
            write: true,
            needs: ["userId"],
            run: (ctx, a) => ctx.api().blockUser(a.userId),
        },
        unblock: {
            summary: "Unblock a user.",
            write: true,
            needs: ["userId"],
            run: (ctx, a) => ctx.api().unblockUser(a.userId),
        },
        block_feed: {
            summary: "Hide your timeline (nhật ký) from a user.",
            write: true,
            needs: ["userId"],
            run: (ctx, a) => ctx.api().blockViewFeed(true, a.userId),
        },
        unblock_feed: {
            summary: "Show your timeline to a user again.",
            write: true,
            needs: ["userId"],
            run: (ctx, a) => ctx.api().blockViewFeed(false, a.userId),
        },
    },
};
