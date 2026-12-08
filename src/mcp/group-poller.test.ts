import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GroupMessage } from "zca-js";
import { GroupPoller, type PollApi } from "./group-poller.ts";
import { normalizeBrowserCredentials } from "../core/zalo-client.ts";
import { fake } from "../../test/support.ts";

const msg = (id: string, ts: number) =>
    fake<GroupMessage>({
        threadId: "G1",
        type: 1,
        isSelf: false,
        data: { msgId: id, ts: String(ts), content: `m${id}` },
    });

/** One getCloudMessage call as the fake saw it. */
interface CloudCall {
    groupId: string;
    lastMsgId: string | null;
    isOld: boolean | null;
}

/**
 * Fake getCloudMessage: `rounds[i]` is the list of messages the group holds at poll round i (newest
 * first). Pages of `pageSize`, paged back by lastMsgId like the real service.
 */
function cloudApi(rounds: GroupMessage[][], pageSize = 50, calls: CloudCall[] = []) {
    let round = -1;
    return {
        nextRound() {
            round++;
        },
        api: fake<PollApi>({
            getCloudMessage: async (groupId: string, lastMsgId?: string | null, opts?: { isOld?: boolean }) => {
                calls.push({ groupId, lastMsgId: lastMsgId ?? null, isOld: opts?.isOld ?? null });
                const all = rounds[Math.max(0, round)];
                const start = lastMsgId ? all.findIndex((m) => m.data.msgId === lastMsgId) + 1 : 0;
                const groupMsgs = all.slice(start, start + pageSize);
                return {
                    groupMsgs,
                    hasMore: start + pageSize < all.length,
                    lastMsgId: groupMsgs.length ? groupMsgs[groupMsgs.length - 1].data.msgId : lastMsgId,
                    isOld: true,
                };
            },
        }),
    };
}

function poller(
    rounds: GroupMessage[][],
    seen: unknown[],
    seeded: unknown[],
    { pageSize = 50, maxPages = 5, calls = [] as CloudCall[] } = {},
) {
    const dir = mkdtempSync(join(tmpdir(), "poll-"));
    const cloud = cloudApi(rounds, pageSize, calls);
    const p = new GroupPoller({
        api: () => cloud.api,
        groupIds: ["G1"],
        intervalMs: 1000,
        maxPages,
        statePath: join(dir, "state.json"),
        onSeed: (raws) => seeded.push(...raws.map((r) => r.data.msgId)),
        onMessage: (raw, gap) => seen.push([raw.data.msgId, gap]),
    });
    const pollAll = p.pollAll.bind(p);
    p.pollAll = () => {
        cloud.nextRound();
        return pollAll();
    };
    return p;
}

test("first poll seeds history only, later polls deliver only newer messages in order", async () => {
    const seen: unknown[] = [];
    const seeded: unknown[] = [];
    const p = poller(
        [
            [msg("2", 20), msg("1", 10)],
            [msg("3", 30), msg("2", 20), msg("1", 10)],
        ],
        seen,
        fake(seeded),
    );
    await p.pollAll();
    assert.deepEqual(seeded, ["1", "2"]);
    assert.deepEqual(seen, []);
    await p.pollAll();
    assert.deepEqual(seen, [["3", false]]);
});

test("a busy group is paged back until the last seen message, without a gap flag", async () => {
    const seen: unknown[] = [];
    const calls: CloudCall[] = [];
    const p = poller(
        [[msg("1", 10)], [msg("5", 50), msg("4", 40), msg("3", 30), msg("2", 20), msg("1", 10)]],
        seen,
        [],
        { pageSize: 2, calls },
    );
    await p.pollAll();
    await p.pollAll();
    assert.deepEqual(seen, [
        ["2", false],
        ["3", false],
        ["4", false],
        ["5", false],
    ]);
    // second round: newest page, then older pages from the previous page's lastMsgId with isOld
    assert.deepEqual(
        calls.slice(1).map((c) => [c.lastMsgId, c.isOld]),
        [
            [null, null],
            ["4", true],
            ["2", true],
        ],
    );
});

test("hitting the page bound flags the batch as a possible gap", async () => {
    const seen: unknown[] = [];
    const p = poller(
        [[msg("1", 10)], [msg("5", 50), msg("4", 40), msg("3", 30), msg("2", 20), msg("1", 10)]],
        seen,
        [],
        { pageSize: 1, maxPages: 2 },
    );
    await p.pollAll();
    await p.pollAll();
    assert.deepEqual(seen, [
        ["4", true],
        ["5", true],
    ]);
});

test("server 'nothing more' (-69) ends paging quietly", async () => {
    const seen: unknown[] = [];
    const dir = mkdtempSync(join(tmpdir(), "poll-"));
    let n = 0;
    const p = new GroupPoller({
        api: () =>
            fake<PollApi>({
                getCloudMessage: async (_gid: string, last?: string) => {
                    n++;
                    if (n === 1) return { groupMsgs: [msg("1", 10)], hasMore: false };
                    if (!last) return { groupMsgs: [msg("3", 30)], hasMore: true, lastMsgId: "3", isOld: true };
                    throw Object.assign(new Error("stop"), { code: -69 });
                },
            }),
        groupIds: ["G1"],
        intervalMs: 1000,
        statePath: join(dir, "s.json"),
        onSeed: () => {},
        onMessage: (raw, gap) => seen.push([raw.data.msgId, gap]),
    });
    await p.pollAll();
    await p.pollAll();
    assert.deepEqual(seen, [["3", false]]);
});

test("zca-js without getCloudMessage falls back to getGroupChatHistory", async () => {
    const seen: unknown[] = [];
    const dir = mkdtempSync(join(tmpdir(), "poll-"));
    const pages = [[msg("1", 10)], [msg("4", 40), msg("3", 30), msg("2", 20)]];
    let call = 0;
    const p = new GroupPoller({
        api: () => fake<PollApi>({ getGroupChatHistory: async () => ({ groupMsgs: pages[call++] }) }),
        groupIds: ["G1"],
        intervalMs: 1000,
        count: 3,
        statePath: join(dir, "s.json"),
        onSeed: () => {},
        onMessage: (raw, gap) => seen.push([raw.data.msgId, gap]),
    });
    await p.pollAll();
    await p.pollAll();
    assert.deepEqual(seen, [
        ["2", true],
        ["3", true],
        ["4", true],
    ]);
});

test("last seen timestamp survives a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poll-"));
    const make = (page: GroupMessage[], seen: unknown[]) =>
        new GroupPoller({
            api: () => fake<PollApi>({ getCloudMessage: async () => ({ groupMsgs: page, hasMore: false }) }),
            groupIds: ["G1"],
            intervalMs: 1000,
            statePath: join(dir, "s.json"),
            onSeed: () => {},
            onMessage: (raw) => seen.push(raw.data.msgId),
        });
    await make([msg("1", 10)], []).pollAll();
    const seen: unknown[] = [];
    await make([msg("2", 20), msg("1", 10)], seen).pollAll();
    assert.deepEqual(seen, ["2"]);
});

test("browser credentials: cookie header string and z_uuid are normalized", () => {
    const out = normalizeBrowserCredentials({
        z_uuid: "abc",
        userAgent: "UA",
        cookie: "Cookie: zpsid=x=1; zpw_sek=y ; bad",
    });
    assert.equal(out.imei, "abc");
    assert.equal(fake<{ z_uuid?: string }>(out).z_uuid, undefined);
    assert.deepEqual(
        fake<{ key: string; value: string; domain: string }[]>(out.cookie).map((c) => [c.key, c.value, c.domain]),
        [
            ["zpsid", "x=1", "zalo.me"],
            ["zpw_sek", "y", "zalo.me"],
        ],
    );
    const arr = [{ name: "a", value: "b", domain: ".zalo.me" }];
    assert.equal(normalizeBrowserCredentials(fake({ imei: "i", cookie: arr })).cookie, arr);
});
