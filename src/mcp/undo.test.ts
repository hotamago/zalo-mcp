import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeUndo } from "./undo.ts";
import { HistoryStore } from "./history-store.ts";
import { fake, must } from "../../test/support.ts";
import type { HistoryMessage } from "./message-normalize.ts";

const groupUndo = {
    threadId: "g1",
    isGroup: true,
    isSelf: false,
    data: {
        msgId: "900",
        uidFrom: "u2",
        dName: "Mẹ",
        ts: "1765000000000",
        content: { globalMsgId: 123, cliMsgId: 456 },
    },
};

test("normalizeUndo points at the message taken back, not at the undo action", () => {
    const e = must(normalizeUndo(groupUndo));
    assert.equal(e.type, "undo");
    assert.equal(e.id, "900");
    assert.equal(e.threadId, "g1");
    assert.equal(e.threadType, "group");
    assert.equal(e.text, null);
    assert.equal(e.timestamp, 1765000000000);
    assert.deepEqual(e.undo, { targetMsgId: "123", targetCliMsgId: "456" });
});

test("normalizeUndo returns null without a target message or thread", () => {
    assert.equal(normalizeUndo({ threadId: "g1", data: { content: {} } }), null);
    assert.equal(normalizeUndo({ data: { content: { globalMsgId: 1 } } }), null);
    assert.equal(normalizeUndo(null), null);
});

test("an undo removes the target from the history store", () => {
    const store = new HistoryStore(100);
    store.ingest("g1", [
        fake<HistoryMessage>({ msgId: "123", threadId: "g1", text: "nhầm", timestamp: 1 }),
        fake<HistoryMessage>({ msgId: "124", threadId: "g1", text: "giữ", timestamp: 2 }),
    ]);
    const e = must(normalizeUndo(groupUndo));
    assert.equal(store.remove(e.threadId, e.undo.targetMsgId), true);
    assert.equal(store.count("g1"), 1);
});
