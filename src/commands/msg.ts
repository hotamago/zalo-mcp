/**
 * Message commands — send text, images, files, cards, bank cards, QR transfers,
 * stickers, reactions, delete, forward.
 */

import {
    TextStyle,
    type API,
    type Message,
    type Reactions,
    type SendBankCardPayload,
    type SendCardOptions,
    type SendStickerPayload,
    type StickerBasic,
    type Style,
} from "zca-js";
import { resolve } from "path";
import { getApi } from "../core/zalo-client.ts";
import { success, error, info, output } from "../utils/output.ts";
import { extractMessageText } from "../utils/extract-message-text.ts";
import { isListening, needsLiveConfirm, sendAttachments, UPLOAD_CONFIRM_TIMEOUT_MS } from "../core/send-files.ts";
import type { Command } from "commander";
import { errorMessage } from "../utils/errors.ts";

/** Seconds to wait for the WebSocket when `--listen` opens one. */
const LISTEN_CONNECT_TIMEOUT_S = 15;

/**
 * Open this process's own listener and wait until it is connected.
 * Zalo keeps one Web connection per account, so this disconnects any other session of it
 * (a running `mcp start` exits when evicted). Only for machines with no MCP server running.
 */
function openOwnListener(api: API) {
    return new Promise<void>((res, rej) => {
        const timer = setTimeout(
            () => rej(new Error(`Zalo live connection did not open within ${LISTEN_CONNECT_TIMEOUT_S}s`)),
            LISTEN_CONNECT_TIMEOUT_S * 1000,
        );
        api.listener.once("connected", () => {
            clearTimeout(timer);
            res();
        });
        api.listener.once("closed", (code) => {
            clearTimeout(timer);
            rej(new Error(`Zalo live connection closed (code ${code})`));
        });
        api.listener.start({ retryOnClose: false });
    });
}

/**
 * After a timed-out send, zca-js still holds the upload callback (5-minute timer) and would keep
 * the process alive. Exit shortly unless the event loop is already empty.
 */
function exitSoon() {
    setTimeout(() => process.exit(), 200).unref();
}

/** Shared action of send-image and send-file: same zca-js call, deadline on file uploads. */
async function sendPaths(
    threadId: string,
    paths: string[],
    opts: { timeout: string; listen?: boolean; caption: string; type: string },
) {
    const api = getApi();
    const absPaths = paths.map((p) => resolve(p));
    const timeoutS = Number(opts.timeout);
    const timeoutMs = timeoutS > 0 ? timeoutS * 1000 : UPLOAD_CONFIRM_TIMEOUT_MS;
    const own = Boolean(opts.listen) && absPaths.some(needsLiveConfirm) && !isListening(api);
    if (own) await openOwnListener(api);
    try {
        return await sendAttachments(api, { msg: opts.caption, paths: absPaths }, threadId, Number(opts.type), {
            timeoutMs,
        });
    } finally {
        if (own) api.listener.stop();
    }
}

const LISTEN_HELP =
    "Open a live connection for this send (needed for non-image files). Disconnects any other Zalo Web " +
    "session of this account, including a running MCP server; with one running, use its zalo_send_file tool";

/**
 * TextStyle codes matching zca-js TextStyle enum.
 * Used for --style option and markdown parsing.
 */
type PlainStyle = Exclude<TextStyle, TextStyle.Indent>;
const TEXT_STYLES: Readonly<Record<string, PlainStyle>> = {
    bold: TextStyle.Bold,
    b: TextStyle.Bold,
    italic: TextStyle.Italic,
    i: TextStyle.Italic,
    underline: TextStyle.Underline,
    u: TextStyle.Underline,
    strikethrough: TextStyle.StrikeThrough,
    s: TextStyle.StrikeThrough,
    red: TextStyle.Red,
    orange: TextStyle.Orange,
    yellow: TextStyle.Yellow,
    green: TextStyle.Green,
    small: TextStyle.Small,
    big: TextStyle.Big,
};

/**
 * Parse markdown-like syntax from message text into plain text + styles array.
 * Supports: **bold**, *italic*, __underline__, ~~strikethrough~~,
 *           {red:text}, {orange:text}, {green:text}, {yellow:text},
 *           {big:text}, {small:text}
 */
function parseMarkdownStyles(input: string) {
    const styles: Style[] = [];
    let plain = input;

    // Process markdown patterns (order matters: ** before *)
    const patterns: { regex: RegExp; st: PlainStyle | null }[] = [
        { regex: /\*\*(.+?)\*\*/g, st: TextStyle.Bold },
        { regex: /\*(.+?)\*/g, st: TextStyle.Italic },
        { regex: /__(.+?)__/g, st: TextStyle.Underline },
        { regex: /~~(.+?)~~/g, st: TextStyle.StrikeThrough },
        { regex: /\{(red|orange|yellow|green|big|small):(.+?)\}/g, st: null },
    ];

    for (const p of patterns) {
        let match;
        // Re-run from scratch each time since offsets shift
        while ((match = p.regex.exec(plain)) !== null) {
            const fullMatch = match[0];
            const start = match.index;
            let content: string, st: PlainStyle;
            if (p.st === null) {
                // Color/size pattern: {color:text}; the regex only matches names in TEXT_STYLES
                st = TEXT_STYLES[match[1]] as PlainStyle;
                content = match[2];
            } else {
                st = p.st;
                content = match[1];
            }
            // Replace the markdown syntax with plain content
            plain = plain.slice(0, start) + content + plain.slice(start + fullMatch.length);
            styles.push({ start, len: content.length, st });
            // Reset regex since string changed
            p.regex.lastIndex = start + content.length;
        }
    }

    return { plain, styles };
}

/**
 * Parse manual style specs: "start:len:style" → { start, len, st }
 * Style names: bold, italic, underline, strikethrough, red, orange, yellow, green, big, small
 */
function parseStyleSpecs(specs: string[]): Style[] {
    return specs
        .map((spec): Style | null => {
            const [start, len, style] = spec.split(":");
            const st = TEXT_STYLES[style];
            if (!st) return null;
            return { start: Number(start), len: Number(len), st };
        })
        .filter((s): s is Style => s !== null);
}

export function registerMsgCommands(program: Command) {
    const msg = program.command("msg").description("Send and manage messages");

    msg.command("send <threadId> <message>")
        .description("Send a text message with optional formatting")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option(
            "--mention <specs...>",
            "Mention users in group message. Format: pos:userId:len (e.g. 0:USER_ID:5). Use userId=-1 for @All.",
        )
        .option("--style <specs...>", "Text styles. Format: start:len:style (e.g. 0:5:bold 6:5:italic)")
        .option("--md", "Parse markdown-like formatting: **bold** *italic* __underline__ ~~strike~~ {red:text}")
        .option(
            "--react <icon>",
            "Auto-react to sent message. Codes: :> (haha), /-heart (heart), /-strong (like), :o (wow), :-(( (cry), :-h (angry)",
        )
        .action(
            async (
                threadId: string,
                message: string,
                opts: { type: string; mention?: string[]; style?: string[]; md?: boolean; react?: string },
            ) => {
                try {
                    // Parse mention specs: "pos:uid:len" → { pos, uid, len }
                    const mentions = (opts.mention || []).map((spec: string) => {
                        const [pos, uid, len] = spec.split(":");
                        return { pos: Number(pos), uid, len: Number(len) };
                    });

                    // Parse text styles
                    let styles: Style[] = [];
                    let finalMsg = message;

                    if (opts.md) {
                        // Markdown-like parsing: **bold** *italic* __underline__ ~~strike~~
                        const parsed = parseMarkdownStyles(message);
                        finalMsg = parsed.plain;
                        styles = parsed.styles;
                    }

                    if (opts.style) {
                        // Manual style specs: start:len:style
                        styles = styles.concat(parseStyleSpecs(opts.style));
                    }

                    // Build message content
                    const hasExtras = mentions.length > 0 || styles.length > 0;
                    const msgContent = hasExtras
                        ? {
                              msg: finalMsg,
                              ...(mentions.length > 0 && { mentions }),
                              ...(styles.length > 0 && { styles }),
                          }
                        : finalMsg;

                    const cliMsgId = String(Date.now());
                    const sent = await getApi().sendMessage(msgContent, threadId, Number(opts.type));
                    // the client id rides along in --json output, so `msg undo` can use it
                    const result = Object.assign(sent, { cliMsgId });
                    output(result, program.opts().json, () => success("Message sent"));

                    // Auto-react if --react flag provided
                    if (opts.react && result.message?.msgId) {
                        const dest = {
                            data: { msgId: String(result.message.msgId), cliMsgId },
                            threadId,
                            type: Number(opts.type),
                        };
                        // zca-js sends any icon string as is; REACTIONS in the MCP tools maps names to codes
                        await getApi().addReaction(opts.react as Reactions, dest);
                        success(`Auto-reacted with '${opts.react}'`);
                    }
                } catch (e) {
                    error(errorMessage(e));
                }
            },
        );

    msg.command("send-image <threadId> <paths...>")
        .description("Send one or more images")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-m, --caption <text>", "Caption text", "")
        .option("--timeout <seconds>", "Give up when Zalo has not confirmed a file upload by then", "60")
        .option("--listen", LISTEN_HELP)
        .action(
            async (
                threadId: string,
                paths: string[],
                opts: { type: string; caption: string; timeout: string; listen?: boolean },
            ) => {
                try {
                    const result = await sendPaths(threadId, paths, opts);
                    output(result, program.opts().json, () => success(`Image(s) sent to ${threadId}`));
                } catch (e) {
                    error(errorMessage(e));
                    exitSoon();
                }
            },
        );

    msg.command("send-file <threadId> <paths...>")
        .description("Send files (docx, pdf, zip, etc.)")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-m, --caption <text>", "Caption text", "")
        .option("--timeout <seconds>", "Give up when Zalo has not confirmed the upload by then", "60")
        .option("--listen", LISTEN_HELP)
        .action(
            async (
                threadId: string,
                paths: string[],
                opts: { type: string; caption: string; timeout: string; listen?: boolean },
            ) => {
                try {
                    const result = await sendPaths(threadId, paths, opts);
                    output(result, program.opts().json, () => success(`File(s) sent to ${threadId}`));
                } catch (e) {
                    error(errorMessage(e));
                    exitSoon();
                }
            },
        );

    msg.command("send-card <threadId> <userId>")
        .description("Send a contact card (danh thiếp)")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("--phone <num>", "Phone number (auto-fetched if omitted)")
        .action(async (threadId: string, userId: string, opts: { type: string; phone?: string }) => {
            try {
                const api = getApi();
                let phone = opts.phone;
                if (!phone) {
                    const userInfo = await api.getUserInfo(userId);
                    const profiles = userInfo?.changed_profiles || {};
                    phone = profiles[userId]?.phoneNumber || "";
                    if (phone) info(`Auto-detected phone: ${phone}`);
                }
                const cardOpts: SendCardOptions = { userId };
                if (phone) cardOpts.phoneNumber = phone;
                const result = await api.sendCard(cardOpts, threadId, Number(opts.type));
                output(result, program.opts().json, () => success("Card sent"));
            } catch (e) {
                error(errorMessage(e));
            }
        });

    msg.command("send-bank <threadId> <accountNumber>")
        .description("Send a bank card (số tài khoản)")
        .requiredOption("-b, --bank <name>", "Bank name (ocb, vcb, bidv) or BIN code")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-n, --name <holder>", "Account holder name")
        .action(
            async (threadId: string, accountNumber: string, opts: { bank: string; type: string; name?: string }) => {
                try {
                    const { resolveBankBin, BIN_TO_DISPLAY } = await import("../utils/bank-helpers.ts");
                    const bin = resolveBankBin(opts.bank);
                    if (!bin) {
                        error(`Unknown bank: '${opts.bank}'`);
                        return;
                    }
                    info(`Bank: ${BIN_TO_DISPLAY[bin] || bin} (BIN ${bin})`);

                    const payload: SendBankCardPayload = { binBank: bin, numAccBank: accountNumber };
                    if (opts.name) payload.nameAccBank = opts.name;
                    const result = await getApi().sendBankCard(payload, threadId, Number(opts.type));
                    output(result, program.opts().json, () =>
                        success(`Bank card sent: ${BIN_TO_DISPLAY[bin]} / ${accountNumber}`),
                    );
                } catch (e) {
                    error(errorMessage(e));
                }
            },
        );

    msg.command("send-qr-transfer <threadId> <accountNumber>")
        .description("Generate VietQR and send as image")
        .requiredOption("-b, --bank <name>", "Bank name or BIN code")
        .option("-a, --amount <n>", "Transfer amount in VND", parseInt)
        .option("-m, --content <text>", "Transfer content (max 50 chars)")
        .option("--template <tpl>", "QR style: compact, print, qronly", "compact")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .action(
            async (
                threadId: string,
                accountNumber: string,
                opts: { bank: string; amount?: number; content?: string; template: string; type: string },
            ) => {
                try {
                    const { resolveBankBin, BIN_TO_DISPLAY, generateQrTransferImage } =
                        await import("../utils/bank-helpers.ts");
                    const bin = resolveBankBin(opts.bank);
                    if (!bin) {
                        error(`Unknown bank: '${opts.bank}'`);
                        return;
                    }
                    if (opts.content && opts.content.length > 50) {
                        error(`Content too long (${opts.content.length} chars). VietQR max is 50.`);
                        return;
                    }
                    info(
                        `Generating QR: ${BIN_TO_DISPLAY[bin]} / ${accountNumber}${opts.amount ? ` / ${opts.amount.toLocaleString()}đ` : ""}`,
                    );

                    const qrPath = await generateQrTransferImage(
                        bin,
                        accountNumber,
                        opts.amount,
                        opts.content,
                        opts.template,
                    );
                    if (!qrPath) {
                        error("Failed to generate QR image");
                        return;
                    }

                    const caption = [
                        `QR chuyển khoản ${BIN_TO_DISPLAY[bin]} - ${accountNumber}`,
                        opts.amount ? `${opts.amount.toLocaleString()}đ` : null,
                        opts.content || null,
                    ]
                        .filter(Boolean)
                        .join(" - ");

                    const result = await getApi().sendMessage(
                        { msg: caption, attachments: [qrPath] },
                        threadId,
                        Number(opts.type),
                    );

                    // Cleanup temp file
                    try {
                        (await import("fs")).unlinkSync(qrPath);
                    } catch {}

                    output(result, program.opts().json, () => success(`QR transfer sent to ${threadId}`));
                } catch (e) {
                    error(errorMessage(e));
                }
            },
        );

    msg.command("sticker <threadId> <keyword>")
        .description("Search and send a sticker")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .action(async (threadId: string, keyword: string, opts: { type: string }) => {
            try {
                const api = getApi();
                const search = await api.searchSticker(keyword);
                const first = search?.[0];
                if (!first) {
                    error("No sticker found");
                    return;
                }
                // sendSticker expects {id, cateId, type} object
                // older zca-js answered camelCase fields; 2.x answers sticker_id / cate_id
                const legacy = first as Partial<StickerBasic> & { stickerId?: number; id?: number; cateId?: number };
                const stickerObj: SendStickerPayload = {
                    id: (legacy.sticker_id || legacy.stickerId || legacy.id) as number,
                    cateId: (legacy.cate_id || legacy.cateId) as number,
                    type: legacy.type || 7,
                };
                const result = await api.sendSticker(stickerObj, threadId, Number(opts.type));
                output(result, program.opts().json, () => success("Sticker sent"));
            } catch (e) {
                error(errorMessage(e));
            }
        });

    msg.command("send-voice <threadId> <voiceUrl>")
        .description("Send a voice message from URL")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("--ttl <ms>", "Time to live in milliseconds", parseInt, 0)
        .action(async (threadId: string, voiceUrl: string, opts: { type: string; ttl: number }) => {
            try {
                info(`Sending voice: ${voiceUrl}`);
                const result = await getApi().sendVoice({ voiceUrl, ttl: opts.ttl }, threadId, Number(opts.type));
                output(result, program.opts().json, () => success(`Voice sent to ${threadId}`));
            } catch (e) {
                error(`Send voice failed: ${errorMessage(e)}`);
            }
        });

    msg.command("send-link <threadId> <url>")
        .description("Send a link with auto-preview (title, description, thumbnail)")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-m, --caption <text>", "Caption text")
        .action(async (threadId: string, url: string, opts: { type: string; caption?: string }) => {
            try {
                info(`Sending link: ${url}`);
                const result = await getApi().sendLink({ link: url, msg: opts.caption }, threadId, Number(opts.type));
                output(result, program.opts().json, () => success(`Link sent to ${threadId}`));
            } catch (e) {
                error(`Send link failed: ${errorMessage(e)}`);
            }
        });

    msg.command("send-video <threadId> <videoUrl>")
        .description("Send a video from URL")
        .requiredOption("--thumb <url>", "Thumbnail image URL")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-m, --caption <text>", "Caption text", "")
        .option("-d, --duration <ms>", "Video duration in milliseconds", parseInt)
        .option("-W, --width <px>", "Video width", parseInt, 1280)
        .option("-H, --height <px>", "Video height", parseInt, 720)
        .action(
            async (
                threadId: string,
                videoUrl: string,
                opts: {
                    thumb: string;
                    type: string;
                    caption: string;
                    duration?: number;
                    width: number;
                    height: number;
                },
            ) => {
                try {
                    info(`Sending video: ${videoUrl}`);
                    const result = await getApi().sendVideo(
                        {
                            videoUrl,
                            thumbnailUrl: opts.thumb,
                            msg: opts.caption,
                            duration: opts.duration,
                            width: opts.width,
                            height: opts.height,
                        },
                        threadId,
                        Number(opts.type),
                    );
                    output(result, program.opts().json, () => success(`Video sent to ${threadId}`));
                } catch (e) {
                    error(`Send video failed: ${errorMessage(e)}`);
                }
            },
        );

    msg.command("sticker-list <keyword>")
        .description("Search stickers by keyword (returns sticker IDs)")
        .action(async (keyword: string) => {
            try {
                const result = await getApi().getStickers(keyword);
                output(result, program.opts().json, () => {
                    const ids = Array.isArray(result) ? result : [];
                    info(`${ids.length} sticker(s) found for "${keyword}"`);
                    for (const id of ids) console.log(`  ${id}`);
                });
            } catch (e) {
                error(`Sticker search failed: ${errorMessage(e)}`);
            }
        });

    msg.command("sticker-detail <stickerIds...>")
        .description("Get sticker details by IDs")
        .action(async (stickerIds: string[]) => {
            try {
                const ids = stickerIds.map(Number);
                const result = await getApi().getStickersDetail(ids);
                output(result, program.opts().json);
            } catch (e) {
                error(`Sticker detail failed: ${errorMessage(e)}`);
            }
        });

    msg.command("sticker-category <categoryId>")
        .description("Get sticker category details")
        .action(async (categoryId: string) => {
            try {
                const result = await getApi().getStickerCategoryDetail(Number(categoryId));
                output(result, program.opts().json);
            } catch (e) {
                error(`Sticker category failed: ${errorMessage(e)}`);
            }
        });

    msg.command("react <msgId> <threadId> <reaction>")
        .description(
            "React to a message. Reaction codes: :> (haha), /-heart (heart), /-strong (like), :o (wow), :-(( (cry), :-h (angry)",
        )
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-c, --cli-msg-id <id>", "Client message ID (required for reaction to appear, get from listen --json)")
        .action(
            async (msgId: string, threadId: string, reaction: string, opts: { type: string; cliMsgId?: string }) => {
                try {
                    // zca-js addReaction(icon, dest) — dest needs msgId + cliMsgId
                    const dest = {
                        data: { msgId, cliMsgId: opts.cliMsgId || msgId },
                        threadId,
                        type: Number(opts.type),
                    };
                    const result = await getApi().addReaction(reaction as Reactions, dest);
                    output(result, program.opts().json, () => success(`Reacted with '${reaction}'`));
                } catch (e) {
                    error(`React failed: ${errorMessage(e)}`);
                }
            },
        );

    msg.command("delete <msgId> <threadId>")
        .description("Delete a message you sent")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .action(async (msgId: string, threadId: string, opts: { type: string }) => {
            try {
                // Known gap: zca-js 2.x wants deleteMessage({ data: { msgId, cliMsgId, uidFrom }, threadId, type }, onlyMe);
                // this command only takes the message id. Kept as it was; the MCP tool zalo_message (action delete) does it right.
                const legacy = getApi() as unknown as {
                    deleteMessage(msgId: string, threadId: string, type: number): Promise<unknown>;
                };
                const result = await legacy.deleteMessage(msgId, threadId, Number(opts.type));
                output(result, program.opts().json, () => success("Message deleted"));
            } catch (e) {
                error(errorMessage(e));
            }
        });

    msg.command("undo <msgId> <threadId>")
        .description("Recall/undo a message for both sides (like Zalo app recall). Requires cliMsgId.")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .option("-c, --cli-msg-id <id>", "Client message ID (required, get from listen --json or send --json)")
        .action(async (msgId: string, threadId: string, opts: { type: string; cliMsgId?: string }) => {
            try {
                if (!opts.cliMsgId) {
                    error("cliMsgId is required for undo. Get it from: listen --json or send --json output.");
                    return;
                }
                const payload = { msgId, cliMsgId: opts.cliMsgId };
                const result = await getApi().undo(payload, threadId, Number(opts.type));
                output(result, program.opts().json, () => success("Message recalled (undone)"));
            } catch (e) {
                error(`Undo failed: ${errorMessage(e)}`);
            }
        });

    msg.command("forward <msgId> <threadId>")
        .description("Forward a message to another thread")
        .option("-t, --type <n>", "Thread type: 0=User, 1=Group", "0")
        .action(async (msgId: string, threadId: string, opts: { type: string }) => {
            try {
                // Known gap: zca-js 2.x wants forwardMessage({ message, reference }, [threadIds], type), with the
                // message text; this command only takes the message id. Kept as it was; zalo_message (action forward) does it right.
                const legacy = getApi() as unknown as {
                    forwardMessage(msgId: string, threadId: string, type: number): Promise<unknown>;
                };
                const result = await legacy.forwardMessage(msgId, threadId, Number(opts.type));
                output(result, program.opts().json, () => success("Message forwarded"));
            } catch (e) {
                error(errorMessage(e));
            }
        });

    msg.command("history <threadId>")
        .description("Fetch message history from a DM or group conversation via WebSocket")
        .option("-t, --type <n>", "Thread type: 0=User(DM), 1=Group", "0")
        .option("-n, --limit <n>", "Max messages to fetch (fetches in pages until limit)", "50")
        .option("--timeout <ms>", "Timeout in milliseconds waiting for response", "15000")
        .action(async (threadId: string, opts: { type: string; limit: string; timeout: string }) => {
            const jsonMode = program.opts().json;
            const threadType = Number(opts.type);
            const limit = Number(opts.limit);
            const timeout = Number(opts.timeout);
            // Outside the try so the catch can stop the listener (it threw a ReferenceError there before).
            let api: API | null = null;

            try {
                if (!jsonMode && limit > 100) {
                    info(
                        `Warning: fetching up to ${limit} messages. Large history may use significant memory and bandwidth.`,
                    );
                }

                api = getApi();
                const live = api;
                const allMessages: {
                    msgId: string | undefined;
                    threadId: string;
                    senderId: string | null;
                    senderName: string | null;
                    text: string;
                    timestamp: number | null;
                    type: string;
                }[] = [];
                let lastMsgId: string | null = null;
                let done = false;

                // Start listener (required for WebSocket requestOldMessages)
                await new Promise<void>((resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error("Listener connection timeout")), 10000);
                    live.listener.on("connected", () => {
                        clearTimeout(timer);
                        resolve();
                    });
                    live.listener.on("error", (err) => {
                        clearTimeout(timer);
                        reject(err);
                    });
                    live.listener.start({ retryOnClose: false });
                });

                // Fetch pages until limit reached or no more messages
                while (!done && allMessages.length < limit) {
                    const pageMessages = await new Promise<Message[]>((resolve) => {
                        const handler = (messages: Message[]) => {
                            clearTimeout(timer);
                            live.listener.removeListener("old_messages", handler);
                            resolve(messages);
                        };
                        const timer = setTimeout(() => {
                            live.listener.removeListener("old_messages", handler);
                            resolve([]);
                        }, timeout);

                        live.listener.on("old_messages", handler);
                        live.listener.requestOldMessages(threadType, lastMsgId);
                    });

                    if (!pageMessages || pageMessages.length === 0) {
                        done = true;
                        break;
                    }

                    for (const msg of pageMessages) {
                        if (allMessages.length >= limit) break;
                        // API returns messages globally — filter to requested thread
                        const msgThread = String(msg.threadId || "");
                        const msgSender = String(msg.data?.uidFrom || "");
                        const target = String(threadId);
                        if (msgThread !== target && msgSender !== target) continue;
                        allMessages.push({
                            msgId: msg.data?.msgId,
                            threadId: msg.threadId,
                            senderId: msg.data?.uidFrom || null,
                            senderName: msg.data?.dName || null,
                            text:
                                typeof msg.data?.content === "string"
                                    ? msg.data.content
                                    : extractMessageText(msg.data?.content, msg.data?.msgType),
                            timestamp: msg.data?.ts ? Number(msg.data.ts) : null,
                            type: typeof msg.data?.content === "string" ? "text" : msg.data?.msgType || "attachment",
                        });
                    }

                    // Use last message's actionId for pagination
                    const lastMsg = pageMessages[pageMessages.length - 1];
                    const nextId = lastMsg?.data?.actionId || lastMsg?.data?.msgId;
                    if (!nextId || nextId === lastMsgId) {
                        done = true;
                    }
                    lastMsgId = nextId;
                }

                // Sort by timestamp (oldest first)
                allMessages.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

                output(
                    {
                        threadId,
                        threadType: threadType === 0 ? "dm" : "group",
                        count: allMessages.length,
                        messages: allMessages,
                    },
                    jsonMode,
                    () => {
                        success(`${allMessages.length} message(s) from ${threadId}`);
                        for (const m of allMessages) {
                            const date = m.timestamp ? new Date(m.timestamp).toLocaleString() : "?";
                            const name = m.senderName || m.senderId || "?";
                            console.log(`  [${date}] ${name}: ${(m.text || "").slice(0, 200)}`);
                        }
                    },
                );

                // Clean up listener
                live.listener.stop();
                process.exit(0);
            } catch (e) {
                try {
                    api?.listener.stop();
                } catch {}
                error(`History fetch failed: ${errorMessage(e)}`);
                process.exit(1);
            }
        });
}
