/**
 * Pure helpers that normalize raw zca-js message events into the shapes used by the
 * MCP live buffer and history store. Kept dependency-light (only extractMessageText)
 * so the zca-js field mapping can be unit-tested in isolation.
 */

import type { TGroupMessage } from "zca-js";
import { extractMessageText } from "../utils/extract-message-text.ts";

export type ThreadLabel = "dm" | "group";

/**
 * The part of a zca-js Message (UserMessage | GroupMessage) these helpers read. Old messages from
 * getCloudMessage / backfill and test fixtures carry only some fields, hence Partial.
 */
export interface MessageLike {
    type: number;
    threadId: string;
    isSelf?: boolean;
    data: Partial<TGroupMessage>;
}

export interface ReplyTo {
    senderId: string | null;
    senderName: string | null;
    text: string | null;
    msgId: string | null;
}

export interface AttachmentRef {
    type: string | undefined;
    url: string | null;
    description: string | null;
}

/** A message in the live buffer: a normalized Zalo message, or a synthetic one (a member joined a group). */
export interface BufferedMessage {
    id: string;
    cliMsgId?: string | null;
    threadId: string;
    threadType: ThreadLabel;
    senderId: string | null;
    senderName: string | null;
    isSelf?: boolean;
    /** null on a reaction */
    text: string | null;
    timestamp: number;
    type: string;
    attachment: AttachmentRef | null;
    replyTo: ReplyTo | null;
    /** on a reaction (type "reaction") */
    reaction?: {
        name: string | null;
        code: string;
        emoji: string | null;
        removed: boolean;
        targetMsgId: string;
        targetCliMsgId: string | null;
    };
    /** what happened, on synthetic messages */
    event?: Record<string, unknown>;
    /** came back with Zalo's replay after a disconnect */
    recovered?: boolean;
    /** added by the read tools */
    threadName?: string;
}

/** A message in the history store. */
export interface HistoryMessage {
    msgId: string;
    cliMsgId: string | null;
    threadId: string;
    threadType: ThreadLabel;
    senderId: string | null;
    senderName: string | null;
    isSelf: boolean;
    text: string;
    timestamp: number;
    type: string;
    attachment: AttachmentRef | null;
    replyTo: ReplyTo | null;
    mentions: string[] | null;
    /** added by the read tools */
    threadName?: string;
}

/** Map a zca-js thread type (0/1) to the string label used across the buffer/history. */
export function threadTypeLabel(type: number): ThreadLabel {
    return type === 0 ? "dm" : "group";
}

/**
 * Resolve a zca-js message's content into a plain-text string and a type label.
 * Text messages carry a string content; everything else is an object we flatten
 * via extractMessageText (reply/bubble/link/etc.).
 * @param rawContent - msg.data.content
 * @param msgType - msg.data.msgType
 */
export function resolveContent(rawContent: unknown, msgType?: string): { isText: boolean; text: string; type: string } {
    const isText = typeof rawContent === "string";
    return {
        isText,
        text: typeof rawContent === "string" ? rawContent : extractMessageText(rawContent, msgType),
        type: isText ? "text" : msgType || "attachment",
    };
}

/**
 * Extract reply/quote info from a zca-js message (who/what this message replies to).
 * Note: for replies to media (image/sticker/file), `text` may be a serialized non-text
 * payload rather than plain text, mirroring how Zalo stores the quoted content.
 * @param msg - Raw zca-js message event
 */
export function extractReplyTo(msg: { data?: Partial<TGroupMessage> } | null | undefined): ReplyTo | null {
    const q = msg?.data?.quote;
    if (!q) return null;
    return {
        senderId: q.ownerId ?? null,
        senderName: q.fromD ?? null,
        text: q.msg ?? null,
        msgId: q.globalMsgId !== null && q.globalMsgId !== undefined ? String(q.globalMsgId) : null,
    };
}

/**
 * Extract mentioned user IDs from a group message.
 * @param msg - Raw zca-js message event
 * @returns Mentioned uids, or null if none
 */
export function extractMentions(msg: { data?: Partial<TGroupMessage> } | null | undefined): string[] | null {
    const mentions = msg?.data?.mentions;
    return Array.isArray(mentions) && mentions.length > 0 ? mentions.map((m) => m.uid) : null;
}

/**
 * Attachment of a non-text message: its type, download URL and title (file name for files).
 * @param rawContent - msg.data.content
 */
export function attachmentOf(rawContent: unknown, msgType: string | undefined, isText: boolean): AttachmentRef | null {
    if (isText || !rawContent || typeof rawContent !== "object") return null;
    const c = rawContent as { href?: string; title?: string };
    return { type: msgType, url: c.href || null, description: c.title || null };
}

/**
 * Normalize a raw zca-js message event into the live buffer's message shape.
 * @param msg - Raw zca-js message event
 * @param timestamp - Receive time in ms (defaults to Date.now())
 * @returns Normalized message
 */
export function normalizeMessage(
    msg: MessageLike,
    timestamp: number = Date.now(),
): BufferedMessage & { cliMsgId: string | null; isSelf: boolean; text: string } {
    const rawContent = msg.data.content;
    const { isText, text, type } = resolveContent(rawContent, msg.data.msgType);
    return {
        // absent only on malformed events
        id: msg.data.msgId as string,
        // Zalo's client-side id of the same message. Reacting to it needs both ids (zalo_add_reaction).
        cliMsgId: msg.data.cliMsgId !== null && msg.data.cliMsgId !== undefined ? String(msg.data.cliMsgId) : null,
        threadId: msg.threadId,
        threadType: threadTypeLabel(msg.type),
        senderId: msg.data.uidFrom || null,
        senderName: msg.data.dName || null,
        // Sent from THIS account (the owner's phone, staff on the same account, or an agent's own reply).
        // Consumers use it to show hand-typed replies and to drop echoes of what they just sent.
        isSelf: msg.isSelf === true,
        text,
        timestamp,
        type,
        attachment: attachmentOf(rawContent, msg.data.msgType, isText),
        replyTo: extractReplyTo(msg),
    };
}

/**
 * Normalize a raw zca-js message into the HistoryStore shape.
 * Unlike normalizeMessage(), this preserves the real Zalo timestamp (msg.data.ts)
 * so historical messages sort chronologically.
 * @param msg - Raw zca-js message event (live or old_messages backfill)
 * @param fallbackTs - Timestamp used when msg.data.ts is absent (defaults to Date.now())
 * @returns History message
 */
export function toHistoryMessage(
    msg: { type: number; threadId: string; isSelf?: boolean; data?: Partial<TGroupMessage> },
    fallbackTs: number = Date.now(),
): HistoryMessage {
    const rawContent = msg.data?.content;
    const { isText, text, type } = resolveContent(rawContent, msg.data?.msgType);
    return {
        // absent only on malformed events; HistoryStore.ingest drops those
        msgId: msg.data?.msgId as string,
        cliMsgId: msg.data?.cliMsgId !== null && msg.data?.cliMsgId !== undefined ? String(msg.data.cliMsgId) : null,
        threadId: msg.threadId,
        threadType: threadTypeLabel(msg.type),
        senderId: msg.data?.uidFrom || null,
        senderName: msg.data?.dName || null,
        isSelf: msg.isSelf === true,
        text,
        timestamp: msg.data?.ts !== null && msg.data?.ts !== undefined ? Number(msg.data.ts) : fallbackTs,
        type,
        // Photo / file / video / voice: where to download it (zalo_message action=download).
        attachment: attachmentOf(rawContent, msg.data?.msgType, isText),
        replyTo: extractReplyTo(msg),
        mentions: extractMentions(msg),
    };
}
