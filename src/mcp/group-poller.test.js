import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GroupPoller } from "./group-poller.js";
import { normalizeBrowserCredentials } from "../core/zalo-client.js";

const msg = (id, ts) => ({ threadId: "G1", type: 1, isSelf: false, data: { msgId: id, ts: String(ts), content: `m${id}` } });

function poller(pages, seen, seeded) {
    const dir = mkdtempSync(join(tmpdir(), "poll-"));
    let call = 0;
    return new GroupPoller({
        api: () => ({ getGroupChatHistory: async () => ({ groupMsgs: pages[call++] }) }),
        groupIds: ["G1"],
        intervalMs: 1000,
        count: 3,
        statePath: join(dir, "state.json"),
        onSeed: (raws) => seeded.push(...raws.map((r) => r.data.msgId)),
        onMessage: (raw, gap) => seen.push([raw.data.msgId, gap]),
    });
}

test("first poll seeds history only, later polls deliver only newer messages in order", async () => {
    const seen = [];
    const seeded = [];
    const p = poller([[msg("2", 20), msg("1", 10)], [msg("3", 30), msg("2", 20)]], seen, seeded);
    await p.pollAll();
    assert.deepEqual(seeded, ["1", "2"]);
    assert.deepEqual(seen, []);
    await p.pollAll();
    assert.deepEqual(seen, [["3", false]]);
});

test("a full page of new messages is flagged as a possible gap", async () => {
    const seen = [];
    const p = poller([[msg("1", 10)], [msg("4", 40), msg("3", 30), msg("2", 20)]], seen, []);
    await p.pollAll();
    await p.pollAll();
    assert.deepEqual(seen, [["2", true], ["3", true], ["4", true]]);
});

test("last seen timestamp survives a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "poll-"));
    const make = (page, seen) =>
        new GroupPoller({
            api: () => ({ getGroupChatHistory: async () => ({ groupMsgs: page }) }),
            groupIds: ["G1"], intervalMs: 1000, count: 30, statePath: join(dir, "s.json"),
            onSeed: () => {}, onMessage: (raw) => seen.push(raw.data.msgId),
        });
    await make([msg("1", 10)], []).pollAll();
    const seen = [];
    await make([msg("2", 20), msg("1", 10)], seen).pollAll();
    assert.deepEqual(seen, ["2"]);
});

test("browser credentials: cookie header string and z_uuid are normalized", () => {
    const out = normalizeBrowserCredentials({ z_uuid: "abc", userAgent: "UA", cookie: "Cookie: zpsid=x=1; zpw_sek=y ; bad" });
    assert.equal(out.imei, "abc");
    assert.equal(out.z_uuid, undefined);
    assert.deepEqual(out.cookie.map((c) => [c.key, c.value, c.domain]), [["zpsid", "x=1", "zalo.me"], ["zpw_sek", "y", "zalo.me"]]);
    const arr = [{ name: "a", value: "b", domain: ".zalo.me" }];
    assert.equal(normalizeBrowserCredentials({ imei: "i", cookie: arr }).cookie, arr);
});
