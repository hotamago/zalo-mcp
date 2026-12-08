import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { fetchGroupHistory, parseCursor } from "./group-history.ts";
import { fake, must } from "../../test/support.ts";

/** A raw group message as zca-js returns it. */
const raw = (id: number, ts: number) => ({
    threadId: "g",
    type: 1,
    data: {
        msgId: String(id),
        cliMsgId: `c${id}`,
        ts: String(ts),
        uidFrom: id % 2 ? "odd" : "even",
        content: `m${id}`,
    },
});

/**
 * Fake cloud message service over messages 1..total (newest = highest id/ts), 50 per page, newest first.
 * Pages older than `oldFrom` must be asked with isOld=1.
 */
function cloud(total: number, { oldFrom = 0 } = {}) {
    const calls: unknown[][] = [];
    const all = Array.from({ length: total }, (_, i) => raw(i + 1, (i + 1) * 1000));
    return {
        calls,
        api: {
            getCloudMessage: async (_groupId: string, lastMsgId?: string, opts: { isOld?: number | boolean } = {}) => {
                calls.push([lastMsgId ?? null, opts.isOld ?? 0]);
                const below = lastMsgId ? Number(lastMsgId) : total + 1;
                const wantOld = below - 1 <= oldFrom;
                if (lastMsgId && wantOld !== !!opts.isOld)
                    return { groupMsgs: [], hasMore: 1, lastMsgId, isOld: wantOld ? 1 : 0 };
                const page = all
                    .filter((m) => Number(m.data.msgId) < below)
                    .slice(-50)
                    .reverse();
                const oldest = page.at(-1);
                const more = oldest && Number(oldest.data.msgId) > 1 ? 1 : 0;
                return {
                    groupMsgs: page,
                    hasMore: more,
                    lastMsgId: oldest?.data.msgId ?? lastMsgId,
                    isOld: oldest && Number(oldest.data.msgId) - 1 <= oldFrom ? 1 : 0,
                };
            },
        },
    };
}

describe("fetchGroupHistory (cloud message service)", () => {
    it("returns the newest `count`, oldest first, with a cursor to go on", async () => {
        const { api } = cloud(120);
        const r = await fetchGroupHistory(fake(api), "g", { count: 30 });
        assert.equal(r.raws.length, 30);
        assert.equal(r.raws[0].data.msgId, "91");
        assert.equal(must(r.raws.at(-1)).data.msgId, "120");
        assert.equal(r.hasMore, true);
        const next = await fetchGroupHistory(fake(api), "g", { count: 30, cursor: r.cursor });
        assert.equal(must(next.raws.at(-1)).data.msgId, "90", "continues right before the first page");
    });

    it("pages back to `since` across pages", async () => {
        const { api, calls } = cloud(200);
        const r = await fetchGroupHistory(fake(api), "g", { count: 5000, since: 60_000 });
        assert.equal(r.raws[0].data.msgId, "60");
        assert.equal(r.raws.length, 141);
        assert.equal(r.reachedSince, true);
        assert.equal(r.cursor, null);
        assert.ok(calls.length >= 3);
    });

    it("follows the isOld switch the server asks for", async () => {
        const { api, calls } = cloud(120, { oldFrom: 70 });
        const r = await fetchGroupHistory(fake(api), "g", { count: 120 });
        assert.equal(r.raws.length, 120);
        assert.ok(calls.some(([, isOld]) => isOld === 1));
    });

    it("a bare msgId cursor tries recent storage, then old", async () => {
        const { api, calls } = cloud(120, { oldFrom: 70 });
        const r = await fetchGroupHistory(fake(api), "g", { count: 10, cursor: "60" });
        assert.equal(must(r.raws.at(-1)).data.msgId, "59");
        assert.deepEqual(calls.slice(0, 2), [
            ["60", 0],
            ["60", 1],
        ]);
    });

    it("stops on Zalo's -69 'nothing more'", async () => {
        const api = {
            getCloudMessage: async () => {
                throw Object.assign(new Error("stop"), { code: -69 });
            },
        };
        const r = await fetchGroupHistory(fake(api), "g", { count: 10 });
        assert.deepEqual(r.raws, []);
        assert.equal(r.hasMore, false);
    });

    it("counts only messages passing the filter", async () => {
        const { api } = cloud(100);
        const r = await fetchGroupHistory(fake(api), "g", { count: 10, filter: (m) => m.data.uidFrom === "odd" });
        assert.equal(r.raws.length, 10);
        assert.ok(r.raws.every((m) => m.data.uidFrom === "odd"));
    });

    it("falls back to getGroupChatHistory on an old zca-js", async () => {
        const api = { getGroupChatHistory: async () => ({ groupMsgs: [raw(2, 2000), raw(1, 1000)], more: 1 }) };
        const r = await fetchGroupHistory(fake(api), "g", { count: 10 });
        assert.deepEqual(
            r.raws.map((m) => m.data.msgId),
            ["1", "2"],
        );
    });

    it("rejects a malformed cursor", () => {
        assert.deepEqual(parseCursor("123:1"), { msgId: "123", isOld: 1 });
        assert.throws(() => parseCursor("abc"), /bad cursor/);
    });
});
