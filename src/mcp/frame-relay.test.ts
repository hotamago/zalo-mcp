import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import type { API } from "zca-js";
import { FrameRelay, parseFrame } from "./frame-relay.ts";
import { fake } from "../../test/support.ts";

const KEY = randomBytes(16);
const KEY_B64 = KEY.toString("base64");

/**
 * Build a binary frame like Zalo's server: header + JSON body.
 */
function frame(cmd: number, subCmd: number, body: object) {
    const json = Buffer.from(JSON.stringify(body));
    const out = Buffer.alloc(4 + json.length);
    out[0] = 1;
    out.writeUInt16LE(cmd, 1);
    out[3] = subCmd;
    json.copy(out, 4);
    return out.toString("base64");
}

/** Encrypted event body (encrypt type 2: AES-GCM + zlib), as zca-js decodes it. */
function encrypted(payload: Record<string, unknown>) {
    const iv = randomBytes(16);
    const aad = randomBytes(16);
    const c = createCipheriv("aes-128-gcm", KEY, iv);
    c.setAAD(aad);
    const ct = Buffer.concat([
        c.update(deflateSync(Buffer.from(JSON.stringify({ data: payload })))),
        c.final(),
        c.getAuthTag(),
    ]);
    return { encrypt: 2, data: encodeURIComponent(Buffer.concat([iv, aad, ct]).toString("base64")) };
}

const keyFrame = frame(1, 1, { key: KEY_B64 });

function relayWith(ctx = { uid: "999", uploadCallbacks: new Map<string, (d: { fileUrl: string }) => void>() }) {
    let t = 1_000_000;
    // the relay only reads the context (uid, upload callbacks) of the API
    const relay = new FrameRelay({ getApi: () => fake<API>({ getContext: () => ctx }), now: () => t, log: () => {} });
    return { relay, ctx, advance: (ms: number) => (t += ms) };
}

test("parseFrame reads the 4-byte header and JSON body", () => {
    const f = parseFrame(Buffer.from(frame(521, 0, { a: 1 }), "base64"));
    assert.deepEqual(f, { version: 1, cmd: 521, subCmd: 0, body: { a: 1 } });
});

test("DM and group messages are decoded with the connection's key and emitted like the listener", async () => {
    const { relay } = relayWith();
    const got: unknown[] = [];
    relay.on("message", (m) => got.push([m.type, m.threadId, m.isSelf, m.data.content]));
    relay.on("connected", (c) => got.push(["connected", c.conn]));
    const dm = encrypted({ msgs: [{ msgId: "1", uidFrom: "123", idTo: "0", content: "hi mẹ", ts: "1" }] });
    const grp = encrypted({ groupMsgs: [{ msgId: "2", uidFrom: "0", idTo: "g55", content: "nhóm", ts: "2" }] });
    await relay.ingest({
        frames: [
            { conn: "c1", data: keyFrame },
            { conn: "c1", data: frame(501, 0, dm) },
            { conn: "c1", data: frame(521, 0, grp) },
        ],
    });
    assert.deepEqual(got, [
        ["connected", "c1"],
        [0, "123", false, "hi mẹ"],
        [1, "g55", true, "nhóm"],
    ]);
    assert.equal(relay.isLive(), true);
    assert.equal(relay.status().events, 2);
});

test("a key frame sent alongside a batch lets a restarted server decode the frames that follow", async () => {
    const { relay } = relayWith();
    const got: unknown[] = [];
    relay.on("message", (m) => got.push(m.data.msgId));
    const dm = encrypted({ msgs: [{ msgId: "7", uidFrom: "1", idTo: "0", content: "x", ts: "1" }] });
    await relay.ingest({ keyFrames: { c9: keyFrame }, frames: [{ conn: "c9", data: frame(501, 0, dm) }] });
    assert.deepEqual(got, ["7"]);
});

test("without the key the frame is counted as an error, not a crash", async () => {
    const { relay } = relayWith();
    const dm = encrypted({ msgs: [{ msgId: "7", uidFrom: "1", idTo: "0", content: "x", ts: "1" }] });
    await relay.ingest({ frames: [{ conn: "nokey", data: frame(501, 0, dm) }] });
    assert.equal(relay.status().errors, 1);
    assert.equal(relay.isLive(), false);
});

test("file_done confirms a pending zca-js upload, even when it arrives before the callback", async () => {
    const { relay, ctx } = relayWith();
    const confirmed: unknown[] = [];
    ctx.uploadCallbacks.set("f1", (d) => confirmed.push(["f1", d.fileUrl]));
    const control = (fileId: string, url: string) =>
        encrypted({ controls: [{ content: { act_type: "file_done", fileId, data: { url } } }] });
    await relay.ingest({
        keyFrames: { c: keyFrame },
        frames: [
            { conn: "c", data: frame(601, 0, control("f1", "https://u/1")) },
            { conn: "c", data: frame(601, 0, control("f2", "https://u/2")) },
        ],
    });
    assert.deepEqual(confirmed, [["f1", "https://u/1"]]);
    // f2 arrived first; zca-js registers its callback afterwards
    ctx.uploadCallbacks.set("f2", (d) => confirmed.push(["f2", d.fileUrl]));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(confirmed, [
        ["f1", "https://u/1"],
        ["f2", "https://u/2"],
    ]);
});

test("reactions and undo are emitted; cmd 3000 marks the tab as kicked", async () => {
    const { relay } = relayWith();
    const got: unknown[] = [];
    relay.on("reaction", (r) => got.push(["reaction", r.isGroup]));
    relay.on("undo", (u) => got.push(["undo", u.isGroup]));
    relay.on("kicked", () => got.push(["kicked"]));
    const react = encrypted({
        reacts: [
            {
                uidFrom: "1",
                idTo: "0",
                content: JSON.stringify({ rIcon: "/-heart", rType: 0, source: 6, rMsg: [] }),
                msgId: "9",
                ts: "1",
            },
        ],
        reactGroups: [],
    });
    const undo = encrypted({
        groupMsgs: [{ msgId: "3", uidFrom: "1", idTo: "g1", content: { deleteMsg: 1 }, ts: "1" }],
    });
    await relay.ingest({
        keyFrames: { c: keyFrame },
        frames: [
            { conn: "c", data: frame(612, 0, react) },
            { conn: "c", data: frame(521, 0, undo) },
            { conn: "c", data: frame(3000, 0, {}) },
        ],
    });
    assert.deepEqual(got, [["reaction", false], ["undo", true], ["kicked"]]);
    assert.ok(relay.status().kickedAt);
});

test("the relay stops counting as live when the tab goes quiet, and a closed socket drops its key", async () => {
    const { relay, advance } = relayWith();
    await relay.ingest({ keyFrames: { c: keyFrame }, frames: [] });
    assert.equal(relay.isLive(), true);
    advance(4 * 60 * 1000);
    assert.equal(relay.isLive(), false);
    await relay.ingest({ closed: [{ conn: "c", code: 1000 }] });
    assert.equal(relay.status().connections, 0);
});
