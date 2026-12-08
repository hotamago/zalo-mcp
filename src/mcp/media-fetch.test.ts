import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadMedia, fetchZaloMedia, isDownloadableMedia, isZaloMediaUrl, mediaKind } from "./media-downloader.ts";
import { toHistoryMessage } from "./message-normalize.ts";
import { fake } from "../../test/support.ts";

/** One canned answer: a redirect, or a body with an optional content type. */
interface Route {
    status: number;
    location?: string;
    body?: string;
    type?: string;
}

/** fetch stand-in: a map of URL -> canned answer. */
function fakeFetch(routes: Record<string, Route>, seen: [unknown, unknown][] = []): typeof fetch {
    return async (url, init) => {
        seen.push([url, init?.redirect]);
        const r = routes[String(url)];
        if (!r) throw new Error(`unexpected fetch ${String(url)}`);
        return new Response(r.body ?? null, {
            status: r.status,
            headers: { ...(r.location && { location: r.location }), ...(r.type && { "content-type": r.type }) },
        });
    };
}

describe("Zalo media downloads", () => {
    it("knows Zalo's message types", () => {
        assert.equal(mediaKind("chat.photo"), "image");
        assert.equal(mediaKind("share.file"), "file");
        assert.equal(isDownloadableMedia("chat.voice"), true);
        assert.equal(isDownloadableMedia("webchat"), false);
    });

    it("allows only Zalo hosts", () => {
        assert.equal(isZaloMediaUrl("https://f21-zpc.zdn.vn/a.jpg"), true);
        assert.equal(isZaloMediaUrl("https://dl.dlfl.vn/x"), true);
        assert.equal(isZaloMediaUrl("http://127.0.0.1/x"), false);
        assert.equal(isZaloMediaUrl("https://evilzdn.vn/x"), false);
        assert.equal(isZaloMediaUrl("file:///etc/passwd"), false);
        assert.equal(isZaloMediaUrl("https://cdn.example.com/x", ["example.com"]), true);
    });

    it("follows redirects between Zalo hosts, by hand", async () => {
        const seen: [unknown, unknown][] = [];
        const res = await fetchZaloMedia("https://dl.zadn.vn/f", {
            fetchImpl: fakeFetch(
                {
                    "https://dl.zadn.vn/f": { status: 302, location: "https://s.dlfl.vn/f2" },
                    "https://s.dlfl.vn/f2": { status: 301, location: "/f3" },
                    "https://s.dlfl.vn/f3": { status: 200, body: "ok" },
                },
                seen,
            ),
        });
        assert.equal(await res.text(), "ok");
        assert.ok(seen.every(([, mode]) => mode === "manual"));
    });

    it("refuses a redirect that leaves Zalo", async () => {
        await assert.rejects(
            fetchZaloMedia("https://dl.zadn.vn/f", {
                fetchImpl: fakeFetch({
                    "https://dl.zadn.vn/f": { status: 302, location: "http://169.254.169.254/latest" },
                }),
            }),
            /refusing to download from 169\.254\.169\.254/,
        );
    });

    it("saves a shared file under its own name and extension", async () => {
        const dir = mkdtempSync(join(tmpdir(), "zmedia-"));
        const msg = {
            id: "123456789",
            threadId: "g",
            threadType: "group",
            senderName: "Mẹ",
            timestamp: Date.UTC(2026, 11, 6, 4, 48),
            type: "share.file",
            attachment: { type: "share.file", url: "https://dlfl.vn/abc", description: "Toán.xlsx" },
        };
        const r = await downloadMedia(fake(msg), {
            downloadDir: dir,
            threadName: "Nhà",
            fetchImpl: fakeFetch({
                "https://dlfl.vn/abc": { status: 200, body: "xlsx-bytes", type: "application/octet-stream" },
            }),
        });
        assert.match(r.fileName, /_Mẹ_Toán_23456789\.xlsx$/);
        assert.equal(readFileSync(r.path, "utf-8"), "xlsx-bytes");
    });

    it("history messages keep the attachment, so files can be fetched later", () => {
        const m = toHistoryMessage({
            threadId: "g",
            type: 1,
            data: {
                msgId: "1",
                cliMsgId: "2",
                uidFrom: "u",
                ts: "5",
                msgType: "share.file",
                content: { title: "Toán.xlsx", href: "https://dlfl.vn/x" },
            },
        });
        assert.deepEqual(m.attachment, { type: "share.file", url: "https://dlfl.vn/x", description: "Toán.xlsx" });
        const t = toHistoryMessage({ threadId: "g", type: 1, data: { msgId: "1", ts: "5", content: "hi" } });
        assert.equal(t.attachment, null);
    });
});
