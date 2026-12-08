import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { clearSession } from "../core/zalo-client.ts";
import { fake, parse } from "../../test/support.ts";
import { mcpTools } from "../../test/tools.ts";

/** Formatted text and the typing indicator (1.9.0, Javis report 30/10/2026: customers should not tell a bot from a person). */
const tools = (api: object) => mcpTools(api).handlers;

function fakeApi(calls: unknown[]) {
    return {
        sendMessage: async (content: unknown, threadId: unknown, type: unknown) => (
            calls.push(["send", content, threadId, type]),
            { message: { msgId: "m1" } }
        ),
        sendTypingEvent: async (threadId: unknown, type: unknown) => (
            calls.push(["typing", threadId, type]),
            { status: 0 }
        ),
    };
}

describe("zalo_send_message styles", () => {
    afterEach(() => clearSession());

    it("plain text goes out as a string, as before", async () => {
        const calls: unknown[] = [];
        await tools(fakeApi(fake(calls))).zalo_send_message({
            threadId: "1",
            text: "hi",
            threadType: 0,
            is_user_confirm: true,
        });
        assert.deepEqual(calls, [["send", "hi", "1", 0]]);
    });

    it("styles go out with the text", async () => {
        const calls: unknown[][] = [];
        const styles = [
            { start: 8, len: 5, st: "b" },
            { start: 18, len: 7, st: "c_db342e" },
        ];
        const r = await tools(fakeApi(calls)).zalo_send_message({
            threadId: "1",
            text: "Dạ chai 500ml giá 85.000đ ạ.",
            threadType: 0,
            styles,
            is_user_confirm: true,
        });
        assert.equal(parse(r).messageId, "m1");
        assert.deepEqual(calls[0][1], { msg: "Dạ chai 500ml giá 85.000đ ạ.", styles });
    });

    it("a style past the end of the text is dropped, not sent", async () => {
        const calls: unknown[] = [];
        await tools(fakeApi(fake(calls))).zalo_send_message({
            threadId: "1",
            text: "abc",
            threadType: 1,
            styles: [{ start: 2, len: 5, st: "b" }],
            is_user_confirm: true,
        });
        assert.deepEqual(calls, [["send", "abc", "1", 1]]);
    });
});

describe("zalo_send_typing", () => {
    afterEach(() => clearSession());

    it("shows the indicator in the thread", async () => {
        const calls: unknown[] = [];
        const r = await tools(fakeApi(fake(calls))).zalo_send_typing({ threadId: "42", threadType: 0 });
        assert.equal(parse(r).success, true);
        assert.deepEqual(calls, [["typing", "42", 0]]);
    });

    it("a Zalo error is reported, not thrown", async () => {
        const api = {
            sendTypingEvent: async () => {
                throw new Error("boom");
            },
        };
        const r = await tools(api).zalo_send_typing({ threadId: "42", threadType: 1 });
        assert.equal(r.isError, true);
    });
});
