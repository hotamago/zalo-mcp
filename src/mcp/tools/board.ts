/**
 * zalo_board: a group's board (notes, pinned messages, polls) and reminders (groups and DMs).
 */

import { ReminderRepeatMode } from "zca-js";
import { z } from "zod";
import { editNote, listBoard, PIN_ACT } from "../../core/group-notes.ts";
import { clean, iso } from "./kit.ts";

import type { ActionToolSpec } from "./action-tool.ts";

/** Reminder repeat modes (Zalo's ReminderRepeatMode). */
export const REPEAT: Readonly<Record<string, ReminderRepeatMode>> = Object.freeze({
    none: ReminderRepeatMode.None,
    daily: ReminderRepeatMode.Daily,
    weekly: ReminderRepeatMode.Weekly,
    monthly: ReminderRepeatMode.Monthly,
});

/**
 * Epoch ms from 'YYYY-MM-DD HH:mm', ISO or epoch.
 */
export function toEpochMs(t: string | number | undefined): number | undefined {
    if (t === undefined || t === null || t === "") return undefined;
    if (typeof t === "number") return t < 1e12 ? t * 1000 : t;
    if (/^\d+$/.test(t)) return toEpochMs(Number(t));
    const ms = Date.parse(String(t).replace(" ", "T"));
    if (Number.isNaN(ms)) throw new Error(`cannot read time "${t}" (use 'YYYY-MM-DD HH:mm', ISO or epoch ms)`);
    return ms;
}

const params: Record<string, z.ZodTypeAny> = {
    groupId: z.string().describe("Group id (board, notes, polls)"),
    threadId: z.string().describe("Thread id for reminders (group id, or user id of a DM)"),
    threadType: z
        .union([z.number().int().min(0).max(1), z.enum(["dm", "user", "group"])])
        .describe("Reminders: 0/'dm' or 1/'group'. Omit to detect"),
    type: z.enum(["all", "note", "pin", "poll"]).describe("board: which items (default all)"),
    noteId: z.string().describe("edit_note: note id from action=board"),
    title: z.string().describe("Note text / reminder title"),
    pin: z.boolean().describe("create_note/edit_note: pin it on top (edit: omitted = leave as is)"),
    pollId: z.number().int().describe("Poll id"),
    question: z.string().describe("create_poll: the question"),
    options: z.array(z.string()).describe("create_poll / add_poll_options: option texts"),
    optionIds: z.array(z.number().int()).describe("vote: option ids to vote for ([] removes your vote)"),
    multiChoice: z.boolean().describe("create_poll: allow several choices"),
    allowAddOption: z.boolean().describe("create_poll: members may add options"),
    hideResultsUntilVoted: z.boolean().describe("create_poll: hide results until one votes"),
    anonymous: z.boolean().describe("create_poll: hide who voted what"),
    expires: z
        .union([z.string(), z.number()])
        .describe("create_poll: closing time ('YYYY-MM-DD HH:mm', ISO or epoch ms)"),
    reminderId: z.string().describe("Reminder id (topicId)"),
    startTime: z.union([z.string(), z.number()]).describe("Reminder time ('YYYY-MM-DD HH:mm' local, ISO or epoch ms)"),
    repeat: z.enum(["none", "daily", "weekly", "monthly"]).describe("Reminder repeat (default none)"),
    emoji: z.string().describe("Reminder emoji (default ⏰)"),
    page: z.number().int().min(1).describe("Page for reminders list"),
    count: z.number().int().min(1).max(50).describe("Page size"),
};

export const boardTool: ActionToolSpec = {
    name: "zalo_board",
    title: "Zalo Group Board, Polls and Reminders",
    intro:
        "A group's board (bảng tin: notes, pinned messages, polls) and reminders (nhắc hẹn, in groups and DMs): list, " +
        "read, create, edit, vote, lock, share, remove.",
    params,
    actions: {
        board: {
            summary: "Notes, pinned messages and polls of a group (type filters).",
            needs: ["groupId"],
            run: async (ctx, a) => {
                const { items, pages, truncated } = await listBoard(ctx.api(), a.groupId, { type: a.type || "all" });
                return {
                    groupId: a.groupId,
                    count: items.length,
                    pages,
                    truncated,
                    items: items.map(({ raw: _r, ...rest }) => rest),
                };
            },
        },
        poll: {
            summary: "Poll details with options and votes.",
            needs: ["pollId"],
            run: (ctx, a) => ctx.api().getPollDetail(a.pollId),
        },
        reminders: {
            summary: "Reminders of a group or DM.",
            needs: ["threadId"],
            run: async (ctx, a) => {
                const type = ctx.threadType(a.threadId, a.threadType);
                try {
                    return await ctx
                        .api()
                        .getListReminder({ page: a.page ?? 1, count: a.count ?? 20 }, a.threadId, type);
                } catch (e) {
                    // Seen live (Dec 2026): every group tried answers -1 here; DM lists work.
                    if (type !== 1 || (e as { code?: number })?.code !== -1) throw e;
                    throw Object.assign(new Error("Zalo did not return the group's reminder list"), {
                        code: -1,
                        remediation:
                            "Zalo answers code -1 to the group reminder list for every group tried so far (Dec 2026); " +
                            "it is unknown whether that means 'none' or a changed endpoint. DM reminder lists work. " +
                            "Do not tell the user the group has no reminders; say the list could not be read.",
                    });
                }
            },
        },
        reminder: {
            summary: "One group reminder by id (DM reminders: use reminders).",
            needs: ["reminderId"],
            run: (ctx, a) => ctx.api().getReminder(a.reminderId),
        },
        reminder_responses: {
            summary: "Who accepted / declined a group reminder.",
            needs: ["reminderId"],
            run: (ctx, a) => ctx.api().getReminderResponses(a.reminderId),
        },
        create_note: {
            summary: "Create a note on the group board (pin: put it on top).",
            write: true,
            needs: ["groupId", "title"],
            run: (ctx, a) => ctx.api().createNote({ title: a.title, pinAct: !!a.pin }, a.groupId),
        },
        edit_note: {
            summary: "Edit a note's text (pin true/false to pin or unpin, omit to leave the pin alone).",
            write: true,
            needs: ["groupId", "noteId", "title"],
            run: (ctx, a) =>
                editNote(
                    ctx.api(),
                    a.groupId,
                    a.noteId,
                    a.title,
                    a.pin === undefined ? PIN_ACT.keep : a.pin ? PIN_ACT.pin : PIN_ACT.unpin,
                ),
        },
        create_poll: {
            summary: "Create a poll in a group.",
            write: true,
            needs: ["groupId", "question", "options"],
            run: (ctx, a) =>
                ctx.api().createPoll(
                    clean({
                        question: a.question,
                        options: a.options,
                        expiredTime: toEpochMs(a.expires),
                        allowMultiChoices: a.multiChoice,
                        allowAddNewOption: a.allowAddOption,
                        hideVotePreview: a.hideResultsUntilVoted,
                        isAnonymous: a.anonymous,
                    }),
                    a.groupId,
                ),
        },
        vote: {
            summary: "Vote in a poll (optionIds; [] removes your vote).",
            write: true,
            needs: ["pollId"],
            run: (ctx, a) => ctx.api().votePoll(a.pollId, a.optionIds || []),
        },
        add_poll_options: {
            summary: "Add options to a poll.",
            write: true,
            needs: ["pollId", "options"],
            run: (ctx, a) =>
                ctx.api().addPollOptions({
                    pollId: a.pollId,
                    options: a.options.map((content: string) => ({ voted: false, content })),
                    votedOptionIds: [],
                }),
        },
        lock_poll: {
            summary: "Close a poll.",
            write: true,
            needs: ["pollId"],
            run: (ctx, a) => ctx.api().lockPoll(a.pollId),
        },
        share_poll: {
            summary: "Share a poll into the chat again.",
            write: true,
            needs: ["pollId"],
            run: (ctx, a) => ctx.api().sharePoll(a.pollId),
        },
        create_reminder: {
            summary: "Create a reminder in a group or DM.",
            write: true,
            needs: ["threadId", "title"],
            run: async (ctx, a) => {
                const startTime = toEpochMs(a.startTime) ?? Date.now() + 3600_000;
                const r = await ctx.api().createReminder(
                    clean({
                        title: a.title,
                        emoji: a.emoji || "⏰",
                        startTime,
                        repeat: REPEAT[a.repeat || "none"],
                    }),
                    a.threadId,
                    ctx.threadType(a.threadId, a.threadType),
                );
                return { reminder: r, startTimeISO: iso(startTime) };
            },
        },
        edit_reminder: {
            summary: "Edit a reminder (title, time, repeat, emoji).",
            write: true,
            needs: ["threadId", "reminderId", "title"],
            run: (ctx, a) =>
                ctx.api().editReminder(
                    clean({
                        title: a.title,
                        topicId: a.reminderId,
                        emoji: a.emoji,
                        startTime: toEpochMs(a.startTime),
                        repeat: a.repeat ? REPEAT[a.repeat] : undefined,
                    }),
                    a.threadId,
                    ctx.threadType(a.threadId, a.threadType),
                ),
        },
        remove_reminder: {
            summary: "Delete a reminder.",
            write: true,
            needs: ["threadId", "reminderId"],
            run: (ctx, a) =>
                ctx.api().removeReminder(a.reminderId, a.threadId, ctx.threadType(a.threadId, a.threadType)),
        },
    },
};
