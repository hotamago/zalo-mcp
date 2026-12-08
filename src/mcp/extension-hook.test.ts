import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import type { WithImplicitCoercion } from "buffer";

const hook = readFileSync(new URL("../../extension/page-hook.js", import.meta.url), "utf-8");

/** What the page hook posts to the content script. */
interface Posted {
    __zaloMcp?: boolean;
    kind?: string;
    conn?: string;
    data?: string;
}

/** Minimal page: a WebSocket stand-in that can be fed messages, and postMessage capture. */
function page() {
    const posted: [Posted, string][] = [];
    class FakeWS {
        static OPEN: number;
        listeners: Record<string, ((ev: unknown) => void)[]>;
        protocols: string[] | undefined;
        url: string;
        constructor(url: string, protocols?: string[]) {
            this.url = url;
            this.protocols = protocols;
            this.listeners = {};
        }
        addEventListener(type: string, fn: (ev: unknown) => void) {
            (this.listeners[type] ||= []).push(fn);
        }
        fire(type: string, ev: { data?: string | ArrayBuffer; code?: number }) {
            for (const fn of this.listeners[type] || []) fn(ev);
        }
    }
    FakeWS.OPEN = 1;
    const win = { WebSocket: FakeWS, postMessage: (m: Posted, origin: string) => posted.push([m, origin]) };
    const ctx = {
        window: win,
        location: { origin: "https://chat.zalo.me" },
        btoa: (s: WithImplicitCoercion<string>) => Buffer.from(s, "latin1").toString("base64"),
        ArrayBuffer,
        Blob,
        Uint8Array,
        String,
        Date,
        Object,
    };
    runInNewContext(hook, ctx);
    return { win, posted, FakeWS };
}

test("page hook copies Zalo socket frames, leaves other sockets and the socket itself alone", () => {
    const { win, posted, FakeWS } = page();
    assert.notEqual(win.WebSocket, FakeWS);
    assert.equal(win.WebSocket.OPEN, 1, "static constants kept");
    const ws = new win.WebSocket("wss://ws2-msg.chat.zalo.me/?zpw_ver=1&t=1");
    assert.ok(ws instanceof FakeWS);
    assert.ok(ws instanceof win.WebSocket);
    const frame = new Uint8Array([1, 1, 0, 1, 123, 125]).buffer;
    ws.fire("message", { data: frame });
    ws.fire("message", { data: "text frames are ignored" });
    ws.fire("close", { code: 1000 });
    const other = new win.WebSocket("wss://example.com/socket", ["p"]);
    other.fire("message", { data: frame });
    assert.equal(other.protocols?.[0], "p");
    assert.equal(posted.length, 2);
    const [f, origin] = posted[0];
    assert.equal(origin, "https://chat.zalo.me");
    assert.equal(f.__zaloMcp, true);
    assert.equal(f.kind, "frame");
    assert.deepEqual([...Buffer.from(String(f.data), "base64")], [1, 1, 0, 1, 123, 125]);
    assert.equal(posted[1][0].kind, "close");
    assert.equal(posted[1][0].conn, f.conn);
});

test("page hook installs once", () => {
    const { win } = page();
    const first = win.WebSocket;
    runInNewContext(hook, { window: win, location: { origin: "https://chat.zalo.me" } });
    assert.equal(win.WebSocket, first);
});
