import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { __setSessionForTests, clearSession } from "../../core/zalo-client.ts";
import { __clearSelfCache, isSelfAlias, ownCloudId, resolveSelf, type CloudApi } from "./self-chat.ts";
import { fake } from "../../../test/support.ts";
import { mcpTools } from "../../../test/tools.ts";
import type { HistoryMessage } from "../message-normalize.ts";

/** zca-js stand-in: the own cloud chat has id "cloud9"; the account's user id is "me1". */
function cloudApi(sent: unknown[] = []) {
    return {
        getCloudMessage: async (id: string, _last?: string | null, opts: { isOA?: boolean } = {}) => {
            if (id !== "me1" || !opts.isOA) throw Object.assign(new Error("Successful."), { code: 10002 });
            return {
                groupMsgs: [
                    {
                        threadId: "cloud9",
                        type: 1,
                        data: { msgId: "5", cliMsgId: "c5", idTo: "cloud9", uidFrom: "0", ts: "1000", content: "note" },
                    },
                ],
                hasMore: 0,
                lastMsgId: "5",
                isOld: 0,
            };
        },
        sendMessage: async (c: unknown, t: string, ty: number) => (sent.push([c, t, ty]), { message: { msgId: "m1" } }),
    };
}

describe("own cloud chat (Cloud của tôi)", () => {
    afterEach(() => {
        clearSession();
        __clearSelfCache();
    });

    it("recognises the aliases only", () => {
        assert.equal(isSelfAlias("self"), true);
        assert.equal(isSelfAlias(" Me "), true);
        assert.equal(isSelfAlias("123"), false);
        assert.equal(isSelfAlias(undefined), false);
    });

    it("finds the cloud chat id once and caches it", async () => {
        let calls = 0;
        const api = cloudApi();
        const wrapped = fake<CloudApi>({
            ...api,
            getCloudMessage: (...a: Parameters<typeof api.getCloudMessage>) => (calls++, api.getCloudMessage(...a)),
        });
        __setSessionForTests(wrapped, "me1");
        assert.equal(await ownCloudId(wrapped), "cloud9");
        assert.equal(await resolveSelf(wrapped, "self"), "cloud9");
        assert.equal(await resolveSelf(wrapped, "42"), "42");
        assert.equal(calls, 1);
    });

    it("an empty cloud chat explains what to do", async () => {
        const api = fake<CloudApi>({ getCloudMessage: async () => ({ groupMsgs: [] }) });
        __setSessionForTests(api, "me1");
        await assert.rejects(ownCloudId(api), /send anything to it once/);
    });

    it("send_message and get_history accept threadId 'self'", async () => {
        const sent: unknown[] = [];
        const api = cloudApi(sent);
        __setSessionForTests(api, "me1");
        const stored: HistoryMessage[] = [];
        const historyStore = {
            ingest: (_t: string, msgs: HistoryMessage[]) => stored.push(...msgs),
            query: ({ threadId }: { threadId: string }) => ({
                messages: stored.filter((m) => m.threadId === threadId),
                cursor: null,
                hasMore: false,
            }),
            find: () => null,
            threadIds: () => ["cloud9"],
        };
        const h = mcpTools(api, { historyStore }).handlers;
        const draft = await h.zalo_send_message({ threadId: "self", text: "ghi chú" });
        assert.match(draft.content[0].text, /Cloud của tôi|cloud9/);
        assert.equal(sent.length, 0);
        await h.zalo_send_message({ threadId: "self", text: "ghi chú", is_user_confirm: true });
        assert.deepEqual(sent[0], ["ghi chú", "cloud9", 0]);
        const r = JSON.parse((await h.zalo_get_history({ threadId: "self", limit: 10 })).content[0].text);
        assert.equal(r.threadId, "cloud9");
        assert.deepEqual(
            r.messages.map((m: { text: unknown }) => m.text),
            ["note"],
        );
    });
});
