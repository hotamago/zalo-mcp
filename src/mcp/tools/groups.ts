/**
 * zalo_group: everything about groups, read and manage. Join requests stay in zalo_list_join_requests /
 * zalo_review_join_requests, notes/polls/reminders in zalo_board.
 */

import { z } from "zod";
import type { API, GroupInfoResponse, GroupMemberProfile } from "zca-js";
import { clean, idList, iso } from "./kit.ts";

import type { ActionToolSpec } from "./action-tool.ts";

/** Strip the "_0" version suffix Zalo puts on member ids in memVerList. */
const bareId = (s: string) => String(s).replace(/_\d+$/, "");

/**
 * Compact view of one group.
 * @param g - GroupInfo from getGroupInfo
 */
export function compactGroup(
    id: string,
    g: Partial<GroupInfoResponse["gridInfoMap"][string]>,
): Record<string, unknown> {
    const members = Array.isArray(g.memVerList)
        ? g.memVerList.map(bareId)
        : Array.isArray(g.memberIds)
          ? g.memberIds
          : [];
    return clean({
        groupId: id,
        name: g.name,
        description: g.desc,
        creatorId: g.creatorId,
        adminIds: g.adminIds,
        totalMember: g.totalMember,
        memberIds: members.length ? members : undefined,
        pendingApprove: g.pendingApprove?.uids?.length ? g.pendingApprove.uids : undefined,
        settings: g.setting,
        createdTime: iso(g.createdTime),
        avatar: g.fullAvt || g.avt,
        type: g.type,
        isCommunity: g.type === 2 ? true : undefined,
    });
}

/**
 * Group info for one or many ids.
 */
async function groupInfo(api: Pick<API, "getGroupInfo">, ids: string[], raw: boolean): Promise<unknown> {
    const res = await api.getGroupInfo(ids.length === 1 ? ids[0] : ids);
    if (raw) return res;
    const map = res?.gridInfoMap || {};
    const groups = Object.entries(map).map(([id, g]) => compactGroup(id, g));
    return { count: groups.length, groups, removed: res?.removedsGroup?.length ? res.removedsGroup : undefined };
}

const params: Record<string, z.ZodTypeAny> = {
    groupId: z.string().describe("Group id"),
    groupIds: z.array(z.string()).describe("Several group ids (info, invite_to_groups, delete_invites)"),
    userIds: z.array(z.string()).describe("User ids (members to add/remove/promote/block, or create members)"),
    userId: z.string().describe("One user id (transfer_owner, invite_to_groups)"),
    name: z.string().describe("Group name (create, rename)"),
    imagePath: z.string().describe("Absolute path of an image file (create avatar, set_avatar)"),
    link: z.string().describe("Group invite link https://zalo.me/g/... (join_link, link_preview)"),
    settings: z
        .object({
            blockName: z.boolean().optional().describe("Only admins may change name and avatar"),
            signAdminMsg: z.boolean().optional().describe("Highlight messages from admins"),
            setTopicOnly: z.boolean().optional().describe("Only admins may pin notes/messages"),
            enableMsgHistory: z.boolean().optional().describe("New members can read earlier messages"),
            joinAppr: z.boolean().optional().describe("New members need approval"),
            lockCreatePost: z.boolean().optional().describe("Only admins may create notes"),
            lockCreatePoll: z.boolean().optional().describe("Only admins may create polls"),
            lockSendMsg: z.boolean().optional().describe("Only admins may send messages"),
            lockViewMember: z.boolean().optional().describe("Members cannot see the member list"),
        })
        .describe(
            "Group settings to change (update_settings); omitted keys are sent as false by Zalo, so pass all you want on",
        ),
    silent: z.boolean().describe("leave: leave without a notice in the group"),
    blockFutureInvite: z.boolean().describe("delete_invites: also block future invites from those groups"),
    page: z.number().int().min(0).describe("Page for paged lists (invites, blocked)"),
    count: z.number().int().min(1).max(200).describe("Page size / how many"),
    query: z.string().describe("list: only groups whose name contains this (accent-insensitive)"),
    raw: z.boolean().describe("Return Zalo's full payload instead of the compact view"),
};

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

export const groupTool: ActionToolSpec = {
    name: "zalo_group",
    title: "Zalo Groups",
    intro:
        "Read and manage Zalo groups: list, info and members, create, rename, avatar, settings, members and deputies, " +
        "owner, invite link, join/leave, invitations, dissolve, upgrade to community. Join requests: zalo_list_join_requests " +
        "and zalo_review_join_requests. Notes, polls, reminders: zalo_board. Group messages: zalo_get_history.",
    params,
    actions: {
        list: {
            summary: "Every group this account is in, with name and member count (query filters by name).",
            run: async (ctx, a) => {
                const api = ctx.api();
                const res = await api.getAllGroups();
                const ids = Object.keys(res?.gridVerMap || {});
                const groups: Record<string, unknown>[] = [];
                for (let i = 0; i < ids.length; i += 50) {
                    const info = await api.getGroupInfo(ids.slice(i, i + 50));
                    for (const [id, g] of Object.entries(info?.gridInfoMap || {})) {
                        groups.push({ groupId: id, name: g.name, totalMember: g.totalMember });
                    }
                }
                const q = a.query ? fold(a.query) : null;
                const hits = q ? groups.filter((g) => fold(String(g.name)).includes(q)) : groups;
                return { count: hits.length, total: groups.length, groups: hits.slice(0, a.count || 500) };
            },
        },
        info: {
            summary:
                "Name, description, creator, admins, member ids, settings, pending approvals of one or more groups.",
            needs: ["groupId|groupIds"],
            run: (ctx, a) => groupInfo(ctx.api(), idList(a.groupIds || a.groupId), !!a.raw),
        },
        members: {
            summary: "Members of a group with display names (admins and creator marked).",
            needs: ["groupId"],
            run: async (ctx, a) => {
                const api = ctx.api();
                const g = (await api.getGroupInfo(a.groupId))?.gridInfoMap?.[a.groupId];
                if (!g) throw new Error(`group ${a.groupId} not found or not a member`);
                const ids = (Array.isArray(g.memVerList) ? g.memVerList : g.memberIds || []).map(bareId);
                const profiles: Record<string, GroupMemberProfile> = {};
                for (let i = 0; i < ids.length; i += 50) {
                    const res = await api.getGroupMembersInfo(ids.slice(i, i + 50));
                    Object.assign(profiles, res?.profiles || {});
                }
                const admins = new Set(g.adminIds || []);
                const members = ids.map((id) =>
                    clean({
                        userId: id,
                        name: profiles[id]?.displayName || profiles[id]?.zaloName,
                        role: id === g.creatorId ? "owner" : admins.has(id) ? "deputy" : undefined,
                    }),
                );
                return { groupId: a.groupId, name: g.name, totalMember: g.totalMember, count: members.length, members };
            },
        },
        link_info: {
            summary: "The group's invite link and whether it is on.",
            needs: ["groupId"],
            run: (ctx, a) => ctx.api().getGroupLinkDetail(a.groupId),
        },
        link_preview: {
            summary: "What group an invite link leads to, before joining.",
            needs: ["link"],
            run: (ctx, a) => ctx.api().getGroupLinkInfo({ link: a.link, memberPage: 1 }),
        },
        blocked: {
            summary: "Members blocked from the group.",
            needs: ["groupId"],
            run: (ctx, a) => ctx.api().getGroupBlockedMember({ page: a.page ?? 1, count: a.count ?? 50 }, a.groupId),
        },
        invites: {
            summary: "Group invitations waiting for this account.",
            run: (ctx, a) =>
                ctx.api().getGroupInviteBoxList({ mpage: a.page ?? 1, page: 0, invPerPage: a.count ?? 12, mcount: 10 }),
        },
        create: {
            summary: "Create a group with these members (and optional name, avatar image).",
            write: true,
            needs: ["userIds"],
            run: (ctx, a) =>
                ctx.api().createGroup(clean({ name: a.name, members: idList(a.userIds), avatarSource: a.imagePath })),
        },
        rename: {
            summary: "Rename the group.",
            write: true,
            needs: ["groupId", "name"],
            run: (ctx, a) => ctx.api().changeGroupName(a.name, a.groupId),
        },
        set_avatar: {
            summary: "Change the group avatar to an image file.",
            write: true,
            needs: ["groupId", "imagePath"],
            run: (ctx, a) => ctx.api().changeGroupAvatar(a.imagePath, a.groupId),
        },
        update_settings: {
            summary: "Change group settings (who may rename, pin, post, send; approval; history for new members).",
            write: true,
            needs: ["groupId", "settings"],
            run: (ctx, a) => ctx.api().updateGroupSettings(a.settings, a.groupId),
        },
        add_members: {
            summary: "Add people to the group.",
            write: true,
            needs: ["groupId", "userIds"],
            run: (ctx, a) => ctx.api().addUserToGroup(idList(a.userIds), a.groupId),
        },
        remove_members: {
            summary: "Remove people from the group.",
            write: true,
            needs: ["groupId", "userIds"],
            run: (ctx, a) => ctx.api().removeUserFromGroup(idList(a.userIds), a.groupId),
        },
        add_deputies: {
            summary: "Make members deputies (phó nhóm).",
            write: true,
            needs: ["groupId", "userIds"],
            run: (ctx, a) => ctx.api().addGroupDeputy(idList(a.userIds), a.groupId),
        },
        remove_deputies: {
            summary: "Take the deputy role away.",
            write: true,
            needs: ["groupId", "userIds"],
            run: (ctx, a) => ctx.api().removeGroupDeputy(idList(a.userIds), a.groupId),
        },
        transfer_owner: {
            summary: "Give the owner (trưởng nhóm) role to another member. You lose it.",
            write: true,
            needs: ["groupId", "userId"],
            run: (ctx, a) => ctx.api().changeGroupOwner(a.userId, a.groupId),
        },
        block_members: {
            summary: "Remove and block people from the group.",
            write: true,
            needs: ["groupId", "userIds"],
            run: (ctx, a) => ctx.api().addGroupBlockedMember(idList(a.userIds), a.groupId),
        },
        unblock_members: {
            summary: "Unblock people from the group.",
            write: true,
            needs: ["groupId", "userIds"],
            run: (ctx, a) => ctx.api().removeGroupBlockedMember(idList(a.userIds), a.groupId),
        },
        enable_link: {
            summary: "Turn the invite link on (returns it).",
            write: true,
            needs: ["groupId"],
            run: (ctx, a) => ctx.api().enableGroupLink(a.groupId),
        },
        disable_link: {
            summary: "Turn the invite link off.",
            write: true,
            needs: ["groupId"],
            run: (ctx, a) => ctx.api().disableGroupLink(a.groupId),
        },
        join_link: {
            summary: "Join a group by its invite link.",
            write: true,
            needs: ["link"],
            run: (ctx, a) => ctx.api().joinGroupLink(a.link),
        },
        leave: {
            summary: "Leave the group (silent: no notice).",
            write: true,
            needs: ["groupId"],
            run: (ctx, a) => ctx.api().leaveGroup(a.groupId, !!a.silent),
        },
        disperse: {
            summary: "Dissolve the group for everyone (owner only). Cannot be undone.",
            write: true,
            needs: ["groupId"],
            run: (ctx, a) => ctx.api().disperseGroup(a.groupId),
        },
        invite_to_groups: {
            summary: "Invite one person into one or more groups.",
            write: true,
            needs: ["userId", "groupId|groupIds"],
            run: (ctx, a) => ctx.api().inviteUserToGroups(a.userId, idList(a.groupIds || a.groupId)),
        },
        join_invite: {
            summary: "Accept a group invitation (see invites).",
            write: true,
            needs: ["groupId"],
            run: (ctx, a) => ctx.api().joinGroupInviteBox(a.groupId),
        },
        delete_invites: {
            summary: "Decline group invitations (blockFutureInvite to stop more).",
            write: true,
            needs: ["groupId|groupIds"],
            run: (ctx, a) => ctx.api().deleteGroupInviteBox(idList(a.groupIds || a.groupId), !!a.blockFutureInvite),
        },
        upgrade_community: {
            summary: "Upgrade the group to a community (owner only).",
            write: true,
            needs: ["groupId"],
            run: (ctx, a) => ctx.api().upgradeGroupToCommunity(a.groupId),
        },
    },
};
