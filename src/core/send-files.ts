/**
 * Sending attachments with a deadline.
 *
 * zca-js uploads an image and gets its URL back in the HTTP reply. Every other file (xlsx, pdf,
 * docx, zip, mp4...) goes to `asyncfile/upload`, and Zalo only reports the finished file
 * (`file_done`) over the live WebSocket. zca-js waits for that event with no deadline, so a
 * process without an open listener (every one-shot CLI command) hangs forever on a file.
 *
 * Opening a second listener is not a fix either: Zalo keeps one Web connection per account and
 * evicts the older one, and the MCP server exits when it is evicted. So files are sent from the
 * process that already holds the connection (MCP tool `zalo_send_file`), and every send here has
 * a deadline that turns a missing confirmation into a clear error.
 */

import fs from "node:fs";
import { basename, extname, resolve, sep } from "node:path";
import type { API, SendMessageResponse } from "zca-js";
import { CONFIG_DIR } from "./credentials.ts";

/** Extensions zca-js uploads as images or GIFs: their URL comes back in the HTTP reply. */
const NO_CONFIRM_EXTS = new Set(["jpg", "jpeg", "png", "webp", "gif"]);

/** How long to wait for Zalo to confirm a file upload. Callers on a 120 s budget need room to spare. */
export const UPLOAD_CONFIRM_TIMEOUT_MS = 60_000;

/** Files the MCP tool may send must sit here (see `zalo_send_file`). */
export const OUTBOX_DIR = resolve(CONFIG_DIR, "outbox");

/**
 * Whether Zalo confirms this file only over the live connection.
 */
export function needsLiveConfirm(path: string): boolean {
    return !NO_CONFIRM_EXTS.has(extname(String(path)).slice(1).toLowerCase());
}

/**
 * Another place upload confirmations can come from: the owner's Zalo Web tab, whose connection the
 * companion extension relays (src/mcp/frame-relay.js). Returns true while that relay is live.
 */
let liveConfirmSource: (() => boolean) | null = null;

/**
 * Register (or clear with null) the relay as a source of upload confirmations.
 */
export function setLiveConfirmSource(fn: (() => boolean) | null) {
    liveConfirmSource = fn;
}

/**
 * Whether upload confirmations can arrive right now: the listener's WebSocket is open, or the
 * browser relay is live.
 * @param api - zca-js API instance
 */
export function isListening(api: unknown): boolean {
    // zca-js keeps the socket private; read it structurally.
    const listener = (api as { listener?: { ws?: { readyState?: number } | null } } | null)?.listener;
    if (listener?.ws?.readyState === 1) return true;
    try {
        return !!liveConfirmSource?.();
    } catch {
        return false;
    }
}

/**
 * Resolve `paths` and check each is a regular file inside `root`. Throws on the first bad one.
 * @returns absolute paths
 */
export function filesInside(paths: string[], root: string): string[] {
    let base;
    try {
        base = fs.realpathSync(root);
    } catch {
        throw new Error(`${root} does not exist; copy the files to send there first`);
    }
    return paths.map((p) => {
        let full;
        try {
            full = fs.realpathSync(resolve(String(p)));
        } catch {
            throw new Error(`File not found: ${p}`);
        }
        if (full !== base && !full.startsWith(base + sep)) {
            throw new Error(`${basename(String(p))} is outside ${root}; only files placed there can be sent`);
        }
        if (!fs.statSync(full).isFile()) throw new Error(`Not a file: ${p}`);
        return full;
    });
}

// One attachment send at a time per process, so the upload wrapper below knows which send a
// confirmation belongs to.
let queue: Promise<unknown> = Promise.resolve();
let activeSend: { cancelled: boolean } | null = null;
const wrapped = new WeakSet<API>();

/**
 * Wrap `api.uploadAttachment` once so an upload confirmed after its send was cancelled throws
 * instead of letting zca-js go on to post the message. sendMessage calls it as a property of
 * `api`, which is the only hook zca-js leaves.
 */
function guardUploads(api: API) {
    if (wrapped.has(api)) return;
    const original = api.uploadAttachment;
    api.uploadAttachment = async (...args: Parameters<typeof original>) => {
        const send = activeSend;
        const res = await original.apply(api, args);
        if (send?.cancelled) throw new Error("upload confirmed after the deadline; send cancelled");
        return res;
    };
    wrapped.add(api);
}

/**
 * Send files with an optional caption, failing after `timeoutMs` instead of hanging.
 *
 * On timeout the send is cancelled: if Zalo confirms the upload later, the message is NOT sent,
 * so a caller told "failed" never ends up with the file delivered behind its back.
 *
 * @param api - zca-js API instance
 * @param type - 0 = user, 1 = group
 * @returns the sendMessage result
 */
export function sendAttachments(
    api: API,
    content: { msg?: string; paths: string[] },
    threadId: string,
    type: number,
    opts: { timeoutMs?: number } = {},
): Promise<SendMessageResponse> {
    const run = queue.then(() => sendOnce(api, content, threadId, type, opts));
    queue = run.catch(() => {});
    return run;
}

async function sendOnce(
    api: API,
    { msg = "", paths }: { msg?: string; paths: string[] },
    threadId: string,
    type: number,
    { timeoutMs = UPLOAD_CONFIRM_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<SendMessageResponse> {
    const waiting = paths.filter(needsLiveConfirm);
    if (waiting.length && !isListening(api)) {
        throw new Error(
            "Zalo confirms file uploads only over a live connection, and none reaches this process. " +
                "Send files with the MCP tool zalo_send_file while the server either holds the connection " +
                "(mcp start without --no-listen) or relays the browser's (chat.zalo.me open with the session-sync extension).",
        );
    }

    guardUploads(api);
    const send = { cancelled: false };
    activeSend = send;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const sending = api.sendMessage({ msg, attachments: paths }, threadId, type);
    // The race below may settle first; a late rejection must not crash the process.
    sending.catch(() => {});
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            send.cancelled = true;
            const names = (waiting.length ? waiting : paths).map((p: string) => basename(p)).join(", ");
            reject(
                new Error(
                    `Zalo did not confirm the upload of ${names} within ${Math.round(timeoutMs / 1000)}s. ` +
                        "Nothing was sent. Check the connection and try again.",
                ),
            );
        }, timeoutMs);
    });
    try {
        return await Promise.race([sending, deadline]);
    } finally {
        clearTimeout(timer);
        if (activeSend === send) activeSend = null;
    }
}
