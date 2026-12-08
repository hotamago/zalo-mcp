/**
 * Messages taken back by their sender ("thu hồi" for everyone, or "xoá" when Zalo reports it the same way).
 * zca-js and the browser relay both emit `undo` with an Undo { data, threadId, isSelf, isGroup }; the message
 * that was taken back is `data.content.globalMsgId` (its own `data.msgId` is the id of the undo action).
 */

import type { TUndo } from "zca-js";
import { threadTypeLabel, type BufferedMessage } from "./message-normalize.ts";

/** A live-buffer entry for a message taken back. */
export interface UndoEntry extends BufferedMessage {
    isSelf: boolean;
    text: null;
    type: "undo";
    attachment: null;
    replyTo: null;
    undo: { targetMsgId: string; targetCliMsgId: string | null };
}

/** What `undo` events carry (zca-js Undo; the relay rebuilds the same shape, fields may be missing). */
export interface UndoLike {
    data?: Partial<Omit<TUndo, "content">> & { content?: Partial<TUndo["content"]> };
    threadId?: string;
    isSelf?: boolean;
    isGroup?: boolean;
}

/**
 * A zca-js `undo` event -> a live-buffer entry, same base fields as a message so every consumer of
 * zalo_get_messages can file it. `null` when the event names no target message.
 * @param undo - the event
 * @param timestamp - receive time in ms (defaults to Date.now())
 */
export function normalizeUndo(undo: UndoLike | null | undefined, timestamp: number = Date.now()): UndoEntry | null {
    const d: NonNullable<UndoLike["data"]> = undo?.data || {};
    const target = d.content?.globalMsgId;
    if (target === null || target === undefined || !undo?.threadId) return null;
    const ts = d.ts !== null && d.ts !== undefined && !Number.isNaN(Number(d.ts)) ? Number(d.ts) : timestamp;
    const cli = d.content?.cliMsgId;
    return {
        id: d.msgId !== null && d.msgId !== undefined ? String(d.msgId) : `u${target}-${ts}`,
        threadId: String(undo.threadId),
        threadType: threadTypeLabel(undo.isGroup ? 1 : 0),
        senderId: d.uidFrom || null,
        senderName: d.dName || null,
        isSelf: undo.isSelf === true,
        text: null,
        timestamp: ts,
        type: "undo",
        attachment: null,
        replyTo: null,
        undo: {
            targetMsgId: String(target),
            targetCliMsgId: cli !== null && cli !== undefined ? String(cli) : null,
        },
    };
}
