/**
 * Download Zalo media (images, audio, video) to local filesystem, organized by thread name.
 * Folder structure: {downloadDir}/{threadName}/{date}_{time}_{sender}_{msgId}.{ext}
 * Cross-platform: opens media with the system viewer (open/xdg-open/explorer).
 */

import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { openExternal } from "../utils/open-external.ts";
import { CONFIG_DIR } from "../core/credentials.ts";
import type { AttachmentRef } from "./message-normalize.ts";
import { errorMessage } from "../utils/errors.ts";

/** What a download reads of a buffered or history message. */
export interface MediaMessage {
    id?: string;
    msgId?: string;
    threadId: string;
    threadType?: string;
    senderId: string | null;
    senderName?: string | null;
    timestamp?: number;
    type?: string;
    attachment?: (AttachmentRef & { localPath?: string }) | null;
}

/** Default download directory when not configured */
const DEFAULT_DIR = join(CONFIG_DIR, "media");

/** Characters unsafe for filesystem paths — stripped from folder/file names */
const UNSAFE_CHARS = /[/\\:*?"<>|]/g;

/** Message types that have downloadable attachments */
const DOWNLOADABLE_TYPES = new Set(["image", "video", "audio", "voice", "gif", "file"]);

/** Zalo message types (msgType) and the media kind each one is. */
const ZALO_MEDIA_KIND: Record<string, string> = {
    "chat.photo": "image",
    "chat.doodle": "image",
    "chat.gif": "gif",
    "chat.video.msg": "video",
    "chat.voice": "voice",
    "share.file": "file",
};

/**
 * Hosts Zalo serves message files from. A download, and every redirect it goes through, may only reach these
 * (a file link bounces through several of them); anything else, localhost included, is refused.
 */
export const ZALO_MEDIA_HOSTS = Object.freeze(["zalo.me", "zaloapp.com", "zadn.vn", "zdn.vn", "dlfl.vn", "flchat.vn"]);

/** Statuses that carry a Location to follow. */
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Media kind of a normalized type: a kind name as is, or Zalo's msgType mapped.
 */
export function mediaKind(type: string | null | undefined): string | null {
    if (!type) return null;
    if (DOWNLOADABLE_TYPES.has(type)) return type;
    return ZALO_MEDIA_KIND[type] || null;
}

/**
 * Whether a URL points at a Zalo media host (http/https, host or a subdomain of one of them).
 * @param extraHosts - more allowed hosts (config media.allowedHosts)
 */
export function isZaloMediaUrl(url: string, extraHosts: string[] = []): boolean {
    let u;
    try {
        u = new URL(url);
    } catch {
        return false;
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const host = u.hostname.toLowerCase();
    return [...ZALO_MEDIA_HOSTS, ...extraHosts].some((h) => host === h || host.endsWith(`.${h}`));
}

/**
 * GET a Zalo media URL, following redirects by hand so each hop is checked against the allowed hosts.
 * @returns the final 2xx response
 */
export async function fetchZaloMedia(
    url: string,
    opts: { fetchImpl?: typeof fetch; maxRedirects?: number; extraHosts?: string[] } = {},
): Promise<Response> {
    const fetchImpl = opts.fetchImpl || fetch;
    const maxRedirects = opts.maxRedirects ?? 10;
    let current = url;
    for (let hop = 0; hop <= maxRedirects; hop++) {
        if (!isZaloMediaUrl(current, opts.extraHosts)) {
            let host = current;
            try {
                host = new URL(current).hostname;
            } catch {}
            throw new Error(
                `refusing to download from ${host}: not a Zalo media host (${ZALO_MEDIA_HOSTS.join(", ")}; add more in mcp-config media.allowedHosts)`,
            );
        }
        const res = await fetchImpl(current, { redirect: "manual" });
        if (REDIRECTS.has(res.status)) {
            const loc = res.headers.get("location");
            if (!loc) throw new Error(`Download failed: HTTP ${res.status} without a Location`);
            current = new URL(loc, current).toString();
            continue;
        }
        if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
        return res;
    }
    throw new Error(`Download failed: more than ${maxRedirects} redirects`);
}

/** Extension lookup by content-type prefix */
const CONTENT_TYPE_MAP: Record<string, string> = {
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/png": "png",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/mp4": "m4a",
    "audio/aac": "aac",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
};

/** Fallback extension by message type when URL and content-type give no clue */
const TYPE_DEFAULT_EXT: Record<string, string> = {
    image: "jpg",
    audio: "mp3",
    voice: "mp3",
    video: "mp4",
    gif: "gif",
    file: "bin",
};

/**
 * Sanitize a string for use as a filesystem name.
 */
function sanitize(name: string | null | undefined): string {
    return (name || "unknown").replace(UNSAFE_CHARS, "_").trim() || "unknown";
}

/**
 * Guess file extension from URL, content-type, or message type.
 * @param msgType - Normalized message type (image, audio, video, etc.)
 */
function guessExtension(url: string, contentType: string, msgType: string): string {
    // Try content-type first
    if (contentType) {
        const ct = contentType.split(";")[0].trim().toLowerCase();
        if (CONTENT_TYPE_MAP[ct]) return CONTENT_TYPE_MAP[ct];
    }
    // Try URL path extension
    const urlMatch = url.match(/\.(jpeg|jpg|png|gif|webp|bmp|mp3|m4a|aac|ogg|wav|mp4|webm|mov)(\?|$)/i);
    if (urlMatch) return urlMatch[1] === "jpeg" ? "jpg" : urlMatch[1].toLowerCase();
    // Fallback by message type
    return TYPE_DEFAULT_EXT[msgType] || "bin";
}

/**
 * Check if a message type is downloadable media.
 * @param type - Normalized message type
 */
export function isDownloadableMedia(type: string): boolean {
    // Live messages carry Zalo's msgType ("chat.photo"...), so map it; before, nothing ever matched.
    return mediaKind(type) !== null;
}

/**
 * Build the folder name for a thread.
 * Groups: thread display name. DMs: "DM_{senderName}".
 * @param message - Normalized message
 * @param threadName - Resolved thread name from cache
 */
function buildFolderName(message: MediaMessage, threadName: string | null | undefined): string {
    if (message.threadType === "group") {
        return sanitize(threadName || message.threadId);
    }
    return sanitize(`DM_${threadName || message.senderName || message.senderId}`);
}

/**
 * Build a descriptive filename from message metadata.
 * Format: {YYYY-MM-DD}_{HH-mm}_{sender}_{msgId}.{ext}
 * @param ext - File extension
 */
function buildFileName(message: MediaMessage, ext: string): string {
    const d = new Date(message.timestamp ?? NaN); // no time: Invalid Date, as before
    const date = d.toISOString().slice(0, 10); // YYYY-MM-DD
    const time = `${String(d.getHours()).padStart(2, "0")}-${String(d.getMinutes()).padStart(2, "0")}`;
    const sender = sanitize(message.senderName || message.senderId);
    const msgId = String(message.id || message.msgId || "noId").slice(-8); // last 8 chars for brevity
    // A shared file keeps its own name (Toán.xlsx), shortened, after the usual prefix.
    const title = message.attachment?.description;
    const stem =
        title && /\.[A-Za-z0-9]{1,8}$/.test(title)
            ? sanitize(title.replace(/\.[A-Za-z0-9]{1,8}$/, "")).slice(0, 80)
            : null;
    return `${date}_${time}_${sender}_${stem ? `${stem}_` : ""}${msgId}.${ext}`;
}

/**
 * Open a file with the system's default viewer (cross-platform).
 * Exported for use by MCP tools.
 */
export function openFile(filePath: string) {
    openExternal(filePath);
}

/**
 * Auto-download media in background when a message arrives.
 * Non-blocking — fires and forgets. Mutates message.attachment.localPath on success.
 * @param message - Normalized message (will be mutated with localPath)
 * @param options.downloadDir - Base download directory
 * @param options.threadName - Thread display name from cache
 */
export function autoDownloadMedia(
    message: MediaMessage,
    options: { downloadDir?: string; threadName?: string | null } = {},
) {
    const attachment = message.attachment;
    if (!attachment?.url) return;
    downloadMedia(message, { ...options, autoOpen: false }).then(
        (result) => {
            attachment.localPath = result.path;
            console.error(`[media-dl] Saved: ${result.path}`);
        },
        (err) => {
            console.error(`[media-dl] Auto-download failed: ${errorMessage(err)}`);
        },
    );
}

/**
 * Download media from URL and save to organized local folder.
 * @param message - Normalized message with attachment.url
 * @param options.downloadDir - Base download directory
 * @param options.autoOpen - Open media with system viewer after download
 * @param options.threadName - Thread display name from cache
 * @param options.allowedHosts - Extra media hosts besides Zalo's (config media.allowedHosts)
 * @param options.fetchImpl - For tests
 */
export async function downloadMedia(
    message: MediaMessage,
    options: {
        downloadDir?: string;
        autoOpen?: boolean;
        threadName?: string | null;
        allowedHosts?: string[];
        fetchImpl?: typeof fetch;
    } = {},
): Promise<{ success: boolean; path: string; folder: string; fileName: string; mediaType: string }> {
    const url = message.attachment?.url;
    if (!url) throw new Error("Message has no attachment URL");

    const baseDir = options.downloadDir || DEFAULT_DIR;
    const folder = buildFolderName(message, options.threadName);
    const folderPath = join(baseDir, folder);
    mkdirSync(folderPath, { recursive: true });

    const response = await fetchZaloMedia(url, { fetchImpl: options.fetchImpl, extraHosts: options.allowedHosts });

    const contentType = response.headers.get("content-type") || "";
    const msgType = mediaKind(message.type) || "file";
    // A file's own extension (from its title) beats the generic one.
    const titleExt = /\.([A-Za-z0-9]{1,8})$/.exec(message.attachment?.description || "")?.[1]?.toLowerCase();
    const ext = msgType === "file" && titleExt ? titleExt : guessExtension(url, contentType, msgType);
    const fileName = buildFileName(message, ext);
    const filePath = join(folderPath, fileName);

    const buffer = Buffer.from(await response.arrayBuffer());
    writeFileSync(filePath, buffer);

    if (options.autoOpen) {
        openFile(filePath);
    }

    return { success: true, path: filePath, folder, fileName, mediaType: msgType };
}
