/**
 * zalo_message: things done to a message that exists (react, recall, delete, forward, report, download its file).
 * zalo_send: content other than plain text and files (sticker, link preview, contact card, bank card, voice, video).
 * Plus helpers shared with zalo_send_message: message lookup, quote and mention building.
 */

import { z } from "zod";
import { downloadMedia, openFile } from "../media-downloader.ts";
import { reactToMessage, REACTIONS } from "../reactions.ts";
import { clean, idList } from "./kit.ts";
import { preview } from "./action-tool.ts";

import type { ActionArgs, ActionToolSpec, ToolContext } from "./action-tool.ts";
import type { AttachmentRef } from "../message-normalize.ts";
import type { CursorMessage } from "../message-buffer.ts";
import type { NameCacheLike } from "./kit.ts";
import type { API, Mention, SendMessageQuote } from "zca-js";

/** A message found in the live buffer or the history store. */
export interface KnownMessage {
    msgId: string;
    cliMsgId?: string | null;
    threadId: string;
    threadType?: "dm" | "group" | string;
    senderId: string | null;
    senderName?: string | null;
    text?: string | null;
    type?: string;
    timestamp?: number;
    attachment?: (AttachmentRef & { localPath?: string }) | null;
}

/**
 * Find a message by id in the live buffer, then in the history store (one thread, or every thread).
 */
export function findMessage(ctx: ToolContext, msgId: string, threadId?: string): KnownMessage | null {
    const key = String(msgId);
    const fromBuffer = (m: CursorMessage): KnownMessage => ({ ...m, msgId: String(m.id) });
    if (threadId) {
        const live = ctx.buffer?.find?.(threadId, key);
        if (live) return fromBuffer(live);
        const old = ctx.historyStore?.find?.(threadId, key);
        if (old) return old;
        return null;
    }
    const all = ctx.buffer?.read?.(undefined, 0, 100000)?.messages || [];
    const live = all.find((m) => String(m.id) === key);
    if (live) return fromBuffer(live);
    for (const tid of ctx.historyStore?.threadIds?.() || []) {
        const old = ctx.historyStore?.find(tid, key);
        if (old) return old;
    }
    return null;
}

/**
 * The message, or an error telling how to get it known.
 */
export function requireMessage(ctx: ToolContext, msgId: string, threadId?: string): KnownMessage {
    const m = findMessage(ctx, msgId, threadId);
    if (!m) {
        throw new Error(
            `message ${msgId} is not in the live buffer or captured history; read the chat first with zalo_get_history ` +
                "(groups: source=server) so the server knows it, then call again",
        );
    }
    return m;
}

/**
 * Stop local reads from returning a message that is now gone from Zalo.
 */
function forget(ctx: ToolContext, threadId: string, msgId: string | number): void {
    ctx.historyStore?.remove?.(String(threadId), msgId);
}

/**
 * Quote object zca-js sendMessage needs to reply to a message.
 */
export function quoteOf(m: KnownMessage): SendMessageQuote {
    const isText = !m.type || m.type === "text";
    return {
        content: isText
            ? m.text || ""
            : {
                  title: m.attachment?.description || m.text || "",
                  href: m.attachment?.url || "",
                  thumb: m.attachment?.url || "",
              },
        // not text: m.type is set
        msgType: isText ? "webchat" : ((m.attachment?.type || m.type) as string),
        propertyExt: undefined,
        uidFrom: m.senderId || "0",
        msgId: String(m.msgId),
        cliMsgId: String(m.cliMsgId ?? ""),
        // zca-js types ts as a string (as Zalo sends it); this has always sent a number, which Zalo accepts
        ts: (Number(m.timestamp) || Date.now()) as unknown as string,
        ttl: 0,
    };
}

/**
 * Mentions with positions. An entry without `pos` is placed at the first "@name" in the text (name given, or the
 * cached display name). userId "-1" means @All.
 */
export function buildMentions(
    text: string,
    mentions: { userId: string; pos?: number; len?: number; name?: string }[],
    nameCache?: NameCacheLike | null,
): Mention[] {
    return (mentions || []).map((m) => {
        if (Number.isInteger(m.pos) && Number.isInteger(m.len))
            return { uid: String(m.userId), pos: m.pos as number, len: m.len as number };
        const name = m.name || (m.userId === "-1" ? "All" : nameCache?.get?.(String(m.userId))?.name);
        if (!name)
            throw new Error(`mention of ${m.userId}: give its name (as written after @ in the text) or pos and len`);
        const tag = name.startsWith("@") ? name : `@${name}`;
        const pos = text.indexOf(tag);
        if (pos < 0)
            throw new Error(`mention of ${m.userId}: "${tag}" is not in the text; write it there or give pos and len`);
        return { uid: String(m.userId), pos, len: tag.length };
    });
}

/** Zalo msgType to the media kind the downloader understands. */
const MEDIA_KIND = {
    "chat.photo": "image",
    "chat.gif": "gif",
    "chat.video.msg": "video",
    "chat.voice": "voice",
    "share.file": "file",
    "chat.doodle": "image",
} as Record<string, string>;

const messageParams: Record<string, z.ZodTypeAny> = {
    threadId: z.string().describe('Thread the message is in ("self" = your own cloud chat)'),
    threadType: z
        .union([z.number().int().min(0).max(1), z.enum(["dm", "user", "group"])])
        .describe("0/'dm' or 1/'group'. Omit to detect"),
    msgId: z.string().describe("Message id (`id` in zalo_get_messages, `msgId` in history)"),
    cliMsgId: z.string().describe("Its cliMsgId; looked up when omitted"),
    reaction: z.string().describe(`react: one of ${Object.keys(REACTIONS).join(", ")}, the emoji, or "none" to remove`),
    forEveryone: z
        .boolean()
        .describe("delete: also for everyone (own messages, or others' as group admin); default only for me"),
    toThreadIds: z.array(z.string()).describe("forward: destination thread ids (all of the same type)"),
    toThreadType: z
        .union([z.number().int().min(0).max(1), z.enum(["dm", "user", "group"])])
        .describe("forward: type of the destinations"),
    reason: z.enum(["sensitive", "annoy", "fraud", "other"]).describe("report: why"),
    content: z.string().describe("report: details (needed for reason=other)"),
    open: z.boolean().describe("download: also open it with the system viewer (default false)"),
};

export const messageTool: ActionToolSpec = {
    name: "zalo_message",
    title: "Act on a Zalo Message",
    intro:
        "Do something with a message that is already in a chat: react, recall (thu hồi, own messages), delete (for you " +
        "or for everyone), forward its text, report it, or download its photo/file/video/voice to disk and get the path. " +
        "The message must be known to the server: from zalo_get_messages or zalo_get_history.",
    params: messageParams,
    actions: {
        download: {
            summary: "Save the message's photo, file, video or voice to disk and return the local path.",
            needs: ["msgId"],
            run: async (ctx, a) => {
                const m = requireMessage(ctx, a.msgId, a.threadId);
                const att = m.attachment;
                if (!att?.url) throw new Error(`message ${a.msgId} (${m.type}) has no downloadable attachment`);
                if (att.localPath) {
                    if (a.open) openFile(att.localPath);
                    return { path: att.localPath, fileName: att.description || null, cached: true };
                }
                const kind = MEDIA_KIND[att.type || m.type || ""] || "file";
                const res = await downloadMedia(
                    { ...m, id: m.msgId, type: kind, attachment: att },
                    {
                        downloadDir: ctx.config?.media?.downloadDir || undefined,
                        autoOpen: !!a.open,
                        threadName: ctx.nameCache?.get?.(m.threadId)?.name || null,
                        allowedHosts: ctx.config?.media?.allowedHosts,
                    },
                );
                return { path: res.path, fileName: att.description || res.fileName, mediaType: kind };
            },
        },
        react: {
            summary: "Put a reaction on the message, or remove yours (reaction=none).",
            write: true,
            needs: ["threadId", "msgId", "reaction"],
            run: (ctx, a) =>
                reactToMessage(
                    ctx.api(),
                    {
                        threadId: a.threadId,
                        threadType: ctx.threadType(a.threadId, a.threadType),
                        msgId: a.msgId,
                        cliMsgId: a.cliMsgId,
                        reaction: a.reaction,
                    },
                    { buffer: ctx.buffer, historyStore: ctx.historyStore },
                ),
        },
        recall: {
            summary: "Recall (thu hồi) one of your own messages for everyone.",
            write: true,
            needs: ["threadId", "msgId"],
            run: async (ctx, a) => {
                const cli = a.cliMsgId || requireMessage(ctx, a.msgId, a.threadId).cliMsgId;
                const r = await ctx
                    .api()
                    .undo({ msgId: a.msgId, cliMsgId: cli }, a.threadId, ctx.threadType(a.threadId, a.threadType));
                forget(ctx, a.threadId, a.msgId);
                return r;
            },
        },
        delete: {
            summary: "Delete a message for you (default) or for everyone.",
            write: true,
            needs: ["threadId", "msgId"],
            run: async (ctx, a) => {
                const m = requireMessage(ctx, a.msgId, a.threadId);
                const r = await ctx.api().deleteMessage(
                    {
                        data: {
                            cliMsgId: String(a.cliMsgId || m.cliMsgId),
                            msgId: String(a.msgId),
                            uidFrom: String(m.senderId),
                        },
                        threadId: a.threadId,
                        type: ctx.threadType(a.threadId, a.threadType),
                    },
                    !a.forEveryone,
                );
                forget(ctx, a.threadId, a.msgId);
                return r;
            },
        },
        forward: {
            summary: "Forward a text message to other chats (photos/files: download, then zalo_send_file).",
            write: true,
            needs: ["msgId", "toThreadIds"],
            draft: (ctx, a) => {
                const m = findMessage(ctx, a.msgId, a.threadId);
                return {
                    target: idList(a.toThreadIds)
                        .map((id) => ctx.label(id, a.toThreadType))
                        .join(", "),
                    details: { message: preview(m?.text ?? `(message ${a.msgId}, not in history yet)`) },
                };
            },
            run: (ctx, a) => {
                const m = requireMessage(ctx, a.msgId, a.threadId);
                if (m.type && m.type !== "text")
                    throw new Error(
                        `only text can be forwarded this way (this one is ${m.type}); download it and send the file`,
                    );
                const ids = idList(a.toThreadIds);
                return ctx.api().forwardMessage(
                    {
                        message: m.text || "",
                        reference: {
                            id: String(m.msgId),
                            ts: Number(m.timestamp) || Date.now(),
                            logSrcType: 1,
                            fwLvl: 1,
                        },
                    },
                    ids,
                    ctx.threadType(ids[0], a.toThreadType),
                );
            },
        },
        report: {
            summary: "Report a chat to Zalo (sensitive, annoy, fraud, other + content).",
            write: true,
            needs: ["threadId", "reason"],
            run: (ctx, a) => {
                const code = { other: 0, sensitive: 1, annoy: 2, fraud: 3 }[a.reason as "other"];
                const opts = code === 0 ? { reason: 0, content: a.content || "" } : { reason: code };
                return ctx.api().sendReport(opts, a.threadId, ctx.threadType(a.threadId, a.threadType));
            },
        },
    },
};

const sendParams: Record<string, z.ZodTypeAny> = {
    threadId: z.string().describe('Destination thread id ("self" = your own cloud chat)'),
    threadType: z
        .union([z.number().int().min(0).max(1), z.enum(["dm", "user", "group"])])
        .describe("0/'dm' or 1/'group'. Omit to detect"),
    keyword: z.string().describe("sticker / search_stickers: find a sticker by keyword (vi or en)"),
    stickerId: z.number().int().describe("sticker: exact sticker id (from search_stickers)"),
    stickerCateId: z.number().int().describe("sticker: its category id"),
    stickerType: z.number().int().describe("sticker: its type"),
    url: z.string().describe("link: the URL; voice/video: the media URL"),
    text: z.string().describe("link / video: text sent with it"),
    userId: z.string().describe("contact_card: whose card to send"),
    phone: z.string().describe("contact_card: phone to show on the card (optional)"),
    bankBin: z.number().int().describe("bank_card: bank BIN (zalo_business action=banks lists them)"),
    accountNumber: z.string().describe("bank_card: account number"),
    accountName: z.string().describe("bank_card: holder name"),
    thumbnailUrl: z.string().describe("video: thumbnail image URL"),
    durationMs: z.number().int().describe("video: length in ms"),
    width: z.number().int().describe("video: width px"),
    height: z.number().int().describe("video: height px"),
    ttlMs: z.number().int().min(0).describe("Self-destruct after this many ms (0 = never)"),
    limit: z.number().int().min(1).max(50).describe("search_stickers: how many"),
};

/** Pick a sticker by id or keyword. */
async function pickSticker(api: API, a: ActionArgs): Promise<{ id: number; cateId: number; type: number }> {
    if (a.stickerId && a.stickerCateId !== undefined && a.stickerType !== undefined) {
        return { id: a.stickerId, cateId: a.stickerCateId, type: a.stickerType };
    }
    if (a.stickerId) {
        const [d] = await api.getStickersDetail(a.stickerId);
        if (!d) throw new Error(`sticker ${a.stickerId} not found`);
        return { id: d.id, cateId: d.cateId, type: d.type };
    }
    const found = await api.searchSticker(a.keyword, 1);
    const s = found?.[0];
    if (!s) throw new Error(`no sticker for "${a.keyword}"; try another keyword (search_stickers)`);
    return { id: s.sticker_id, cateId: s.cate_id, type: s.type };
}

/** Draft of a send: destination and what goes out. */
function sendDraft(ctx: ToolContext, a: ActionArgs): { target: string; details: Record<string, unknown> } {
    const rest = { ...a };
    for (const k of ["action", "threadId", "threadType", "is_user_confirm"]) delete rest[k];
    return { target: ctx.label(a.threadId, a.threadType), details: { kind: a.action, ...rest } };
}

export const sendTool: ActionToolSpec = {
    name: "zalo_send",
    title: "Send Stickers, Links, Cards, Voice, Video",
    intro:
        "Send content other than plain text and files: sticker (by keyword or id), link with preview, contact card, " +
        "bank card (QR to transfer), voice or video by URL. Text with mentions/replies: zalo_send_message. Files and " +
        "photos: zalo_send_file. Polls/notes/reminders: zalo_board.",
    params: sendParams,
    actions: {
        search_stickers: {
            summary: "Find stickers by keyword (ids and preview URLs).",
            needs: ["keyword"],
            run: async (ctx, a) => {
                const api = ctx.api();
                const basic = (await api.searchSticker(a.keyword, a.limit ?? 10)) || [];
                const ids = basic.map((s) => s.sticker_id).filter(Boolean);
                const detail = ids.length ? await api.getStickersDetail(ids).catch(() => []) : [];
                return {
                    count: basic.length,
                    stickers: basic.map((s) => {
                        const d = (detail || []).find((x) => x.id === s.sticker_id);
                        return clean({
                            stickerId: s.sticker_id,
                            stickerCateId: s.cate_id,
                            stickerType: s.type,
                            text: d?.text,
                            url: d?.stickerWebpUrl || d?.stickerUrl,
                        });
                    }),
                };
            },
        },
        sticker: {
            summary: "Send a sticker (keyword picks the best match, or give stickerId).",
            write: true,
            needs: ["threadId", "keyword|stickerId"],
            draft: sendDraft,
            run: async (ctx, a) => {
                const api = ctx.api();
                const s = await pickSticker(api, a);
                const r = await api.sendSticker(s, a.threadId, ctx.threadType(a.threadId, a.threadType));
                return { success: true, sticker: s, msgId: r?.msgId };
            },
        },
        link: {
            summary: "Send a link with its preview card.",
            write: true,
            needs: ["threadId", "url"],
            draft: sendDraft,
            run: (ctx, a) =>
                ctx
                    .api()
                    .sendLink(
                        clean({ link: a.url, msg: a.text, ttl: a.ttlMs }),
                        a.threadId,
                        ctx.threadType(a.threadId, a.threadType),
                    ),
        },
        contact_card: {
            summary: "Send someone's contact card.",
            write: true,
            needs: ["threadId", "userId"],
            draft: sendDraft,
            run: (ctx, a) =>
                ctx
                    .api()
                    .sendCard(
                        clean({ userId: a.userId, phoneNumber: a.phone, ttl: a.ttlMs }),
                        a.threadId,
                        ctx.threadType(a.threadId, a.threadType),
                    ),
        },
        bank_card: {
            summary: "Send a bank account card (the other side sees a transfer QR).",
            write: true,
            needs: ["threadId", "bankBin", "accountNumber"],
            draft: sendDraft,
            run: (ctx, a) =>
                ctx
                    .api()
                    .sendBankCard(
                        clean({ binBank: a.bankBin, numAccBank: a.accountNumber, nameAccBank: a.accountName }),
                        a.threadId,
                        ctx.threadType(a.threadId, a.threadType),
                    ),
        },
        voice: {
            summary: "Send a voice message from an audio URL (m4a/aac).",
            write: true,
            needs: ["threadId", "url"],
            draft: sendDraft,
            run: (ctx, a) =>
                ctx
                    .api()
                    .sendVoice(
                        clean({ voiceUrl: a.url, ttl: a.ttlMs }),
                        a.threadId,
                        ctx.threadType(a.threadId, a.threadType),
                    ),
        },
        video: {
            summary: "Send a video from a URL, with thumbnail.",
            write: true,
            needs: ["threadId", "url", "thumbnailUrl"],
            draft: sendDraft,
            run: (ctx, a) =>
                ctx.api().sendVideo(
                    clean({
                        videoUrl: a.url,
                        thumbnailUrl: a.thumbnailUrl,
                        msg: a.text,
                        duration: a.durationMs,
                        width: a.width,
                        height: a.height,
                        ttl: a.ttlMs,
                    }),
                    a.threadId,
                    ctx.threadType(a.threadId, a.threadType),
                ),
        },
    },
};
