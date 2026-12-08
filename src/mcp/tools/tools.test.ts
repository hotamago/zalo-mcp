import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearSession } from "../../core/zalo-client.ts";
import { stageInOutbox } from "../mcp-tools.ts";
import { describeActions, makeContext, missingArgs, runAction, type ActionToolSpec } from "./action-tool.ts";
import { ACTION_TOOLS } from "./index.ts";
import { BLOCKED_METHODS, isReadMethod, listMethods, methodSignature } from "./api-call.ts";
import { buildMentions, quoteOf } from "./messages.ts";
import { connectionStatus } from "./status.ts";
import {
    describeError,
    ok,
    parseThreadType,
    resolveThreadType,
    MAX_RESULT_CHARS,
    type NameCacheLike,
    type ToolConfig,
} from "./kit.ts";
import type { McpConfig } from "../mcp-config.ts";
import type { HistoryMessage } from "../message-normalize.ts";
import { toEpochMs } from "./board.ts";
import { fake, must, parse } from "../../../test/support.ts";
import { mcpTools } from "../../../test/tools.ts";

/** A stand-in api that records a write on itself. */
type Changed = { changed?: boolean };

/** The zod shape of a registered tool's input. */
const shapeOf = (spec: ToolConfig<unknown, unknown>) => (spec.inputSchema as { shape: Record<string, unknown> }).shape;

/** zca-js stand-in that records every call and answers with `answers[method]` or {}. */
function recordingApi(answers: Record<string, unknown> = {}) {
    const calls: [string | symbol, unknown[]][] = [];
    const api = new Proxy(
        {},
        {
            get(_t, prop) {
                if (prop === "then") return undefined;
                return async (...args: unknown[]) => {
                    calls.push([prop, args]);
                    const a = typeof prop === "string" ? answers[prop] : undefined;
                    return typeof a === "function" ? a(...args) : (a ?? {});
                };
            },
            has: () => true,
        },
    );
    return { api, calls };
}

/** Every handler registered by registerTools, by name. */
function allTools(
    api: object,
    config: Partial<McpConfig> = {},
    extra: { buffer?: object; nameCache?: object | null; historyStore?: object | null } = {},
) {
    return mcpTools(api, { config, ...extra });
}

describe("kit", () => {
    it("parses thread types given as numbers or words", () => {
        assert.equal(parseThreadType(0), 0);
        assert.equal(parseThreadType("group"), 1);
        assert.equal(parseThreadType("dm"), 0);
        assert.equal(parseThreadType(undefined), null);
    });

    it("detects the thread type from the name cache, else DM", () => {
        const nameCache = fake<NameCacheLike>({
            get: (id: string) => (id === "g1" ? { name: "Nhà", type: "group" } : null),
        });
        assert.equal(resolveThreadType("g1", undefined, { nameCache }), 1);
        assert.equal(resolveThreadType("u1", undefined, { nameCache }), 0);
        assert.equal(resolveThreadType("g1", 0, { nameCache }), 0, "explicit wins");
    });

    it("gives every error a remediation", () => {
        assert.match(
            describeError(new Error("Not logged in. Run: javis-zalo login")).remediation,
            /zalo_check_connection/,
        );
        assert.match(describeError(Object.assign(new Error("x"), { code: 600 })).remediation, /session is dead/);
        assert.match(describeError(new Error("fetch failed")).remediation, /Network/);
        assert.match(
            describeError(Object.assign(new Error("Không có quyền"), { code: 166 })).remediation,
            /owner or a deputy/,
        );
        assert.ok(describeError(new TypeError("boom")).remediation.length > 0);
    });

    it("serialises BigInt and cuts huge results with a note", () => {
        assert.equal(parse(ok({ n: 10n })).n, "10");
        const big = ok({ s: "x".repeat(MAX_RESULT_CHARS + 10) });
        assert.match(big.content[0].text, /truncated/);
    });
});

describe("action tools", () => {
    const spec: ActionToolSpec = {
        name: "t",
        title: "T",
        intro: "test",
        params: {},
        actions: {
            look: { summary: "read", needs: ["a|b"], run: async (_ctx, a) => ({ got: a.a ?? a.b }) },
            // the stand-in api records the write on itself
            change: {
                summary: "write",
                write: true,
                needs: ["id"],
                run: async (ctx) => (fake<Changed>(ctx.api()).changed = true),
            },
            boom: { summary: "fails", run: async () => Promise.reject(new Error("fetch failed")) },
        },
    };

    it("lists actions and marks writes", () => {
        const d = describeActions(spec);
        assert.match(d, /- change ✎: write\. Needs: id\./);
        assert.match(d, /Needs: a or b/);
    });

    it("names missing arguments, either-or included", () => {
        assert.deepEqual(missingArgs(spec.actions.look, {}), ["a|b"]);
        assert.deepEqual(missingArgs(spec.actions.look, { b: "x" }), []);
    });

    it("refuses an unknown action with the valid ones", async () => {
        const r = await runAction(spec, makeContext(fake({ api: () => ({}) })), { action: "nope" });
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /look, change, boom/);
    });

    it("a write without confirmation returns a draft and calls nothing", async () => {
        const api: Changed = {};
        const r = await runAction(spec, makeContext(fake({ api: () => api })), { action: "change", id: "9" });
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /CHƯA THỰC HIỆN/);
        assert.equal(api.changed, undefined);
    });

    it("a confirmed write runs; confirmWrites=false runs without asking", async () => {
        const api: Changed = {};
        await runAction(spec, makeContext(fake({ api: () => api })), {
            action: "change",
            id: "9",
            is_user_confirm: true,
        });
        assert.equal(api.changed, true);
        const api2: Changed = {};
        await runAction(spec, makeContext(fake({ api: () => api2, config: { confirmWrites: false } })), {
            action: "change",
            id: "9",
        });
        assert.equal(api2.changed, true);
    });

    it("an error comes back with a fix line", async () => {
        const r = await runAction(spec, makeContext(fake({ api: () => ({}) })), { action: "boom" });
        assert.match(r.content[0].text, /Fix: Network/);
    });
});

describe("domain tool tables", () => {
    /** Dummy value for a required argument. */
    function dummy(name: string) {
        if (/Ids$|^options$|^phones$|^labels$|^photoPaths$|^optionIds$|^toThreadIds$/.test(name)) {
            if (name === "optionIds" || name === "itemIds") return [1];
            if (name === "labels") return [{ id: 1 }];
            return ["1"];
        }
        if (
            /^(pollId|itemId|version|accountId|bankBin|value|createTime|stickerId|stickerCateId|stickerType)$/.test(
                name,
            )
        )
            return 1;
        if (/^(enable|active|pin)$/.test(name)) return true;
        if (name === "settings") return { joinAppr: true };
        if (name === "ttl") return "1d";
        if (name === "setting") return "show_online_status";
        if (name === "language") return "VI";
        if (name === "gender") return "male";
        if (name === "reason") return "fraud";
        if (name === "dob") return "2000-01-01";
        if (name === "reaction") return "like";
        return "1";
    }

    for (const tool of ACTION_TOOLS) {
        it(`${tool.name}: every action calls zca-js, writes only after confirmation`, async () => {
            for (const [action, spec] of Object.entries(tool.actions)) {
                const args: Record<string, unknown> = { action };
                for (const n of spec.needs || []) args[n.split("|")[0]] = dummy(n.split("|")[0]);
                // a message-based action needs the message to be known
                const known = {
                    msgId: "1",
                    cliMsgId: "c1",
                    threadId: "1",
                    senderId: "u1",
                    text: "hi",
                    type: "text",
                    timestamp: 1,
                    attachment: { type: "share.file", url: "https://dlfl.vn/x", description: "a.xlsx" },
                };
                const historyStore = {
                    find: () => known,
                    threadIds: () => ["1"],
                    query: () => ({ messages: [known] }),
                };
                const answers = {
                    getGroupInfo: {
                        gridInfoMap: { 1: { name: "G", memVerList: ["1_0"], adminIds: [], creatorId: "1" } },
                    },
                    searchSticker: [{ sticker_id: 1, cate_id: 1, type: 1 }],
                    getStickersDetail: [{ id: 1, cateId: 1, type: 1 }],
                    getAllFriends: [],
                };
                const { api, calls } = recordingApi(answers);
                const ctx = makeContext(fake({ api: () => api, historyStore }));
                if (spec.write) {
                    const drafted = await runAction(tool, ctx, args);
                    assert.match(drafted.content[0].text, /CHƯA THỰC HIỆN/, `${tool.name}.${action} must draft first`);
                    assert.equal(calls.length, 0, `${tool.name}.${action} called Zalo before confirmation`);
                }
                if (action === "download") continue; // network; covered in media-downloader tests
                const r = await runAction(tool, ctx, { ...args, is_user_confirm: true });
                assert.ok(calls.length > 0, `${tool.name}.${action} made no Zalo call: ${r.content[0].text}`);
                assert.ok(!/is not a function/.test(r.content[0].text), `${tool.name}.${action}: ${r.content[0].text}`);
            }
        });
    }

    it("group members come back with names and roles", async () => {
        const { api } = recordingApi({
            getGroupInfo: {
                gridInfoMap: {
                    g: { name: "Nhà", totalMember: 2, memVerList: ["1_0", "2_0"], adminIds: ["2"], creatorId: "1" },
                },
            },
            getGroupMembersInfo: { profiles: { 1: { displayName: "Mẹ" }, 2: { displayName: "Bố" } } },
        });
        const tool = must(ACTION_TOOLS.find((t) => t.name === "zalo_group"));
        const r = parse(
            await runAction(tool, makeContext(fake({ api: () => api })), { action: "members", groupId: "g" }),
        );
        assert.deepEqual(r.members, [
            { userId: "1", name: "Mẹ", role: "owner" },
            { userId: "2", name: "Bố", role: "deputy" },
        ]);
    });

    it("mute sends Zalo's duration code to the detected thread type", async () => {
        const { api, calls } = recordingApi();
        const nameCache = { get: () => ({ name: "Nhà", type: "group" }) };
        const tool = must(ACTION_TOOLS.find((t) => t.name === "zalo_conversations"));
        await runAction(tool, makeContext(fake({ api: () => api, nameCache })), {
            action: "mute",
            threadId: "g",
            duration: "1h",
            is_user_confirm: true,
        });
        assert.deepEqual(calls[0], ["setMute", [{ action: 1, duration: 3600 }, "g", 1]]);
    });

    it("board times accept local dates", () => {
        assert.equal(toEpochMs(1700000000), 1700000000000);
        assert.equal(typeof toEpochMs("2026-12-09 07:30"), "number");
        assert.throws(() => toEpochMs("tomorrow-ish"));
    });
});

describe("zalo_send_message extras", () => {
    afterEach(() => clearSession());

    it("builds mentions from @names in the text", () => {
        assert.deepEqual(
            buildMentions("Chào @Mẹ và @All", [
                { userId: "9", name: "Mẹ" },
                { userId: "-1", name: "All" },
            ]),
            [
                { uid: "9", pos: 5, len: 3 },
                { uid: "-1", pos: 12, len: 4 },
            ],
        );
        assert.throws(() => buildMentions("no tag", [{ userId: "9", name: "Mẹ" }]), /not in the text/);
    });

    it("a reply quotes the known message", async () => {
        const known = {
            msgId: "77",
            cliMsgId: "c77",
            threadId: "g",
            senderId: "u5",
            text: "Mẹ hỏi",
            type: "text",
            timestamp: 5,
        };
        const historyStore = {
            find: (t: unknown, id: string) => (id === "77" ? known : null),
            threadIds: () => ["g"],
            query: () => ({ messages: [] }),
        };
        const sent: [{ quote?: unknown; mentions?: unknown }, string, number][] = [];
        const api = {
            sendMessage: async (c: { quote?: unknown; mentions?: unknown }, t: string, ty: number) => (
                sent.push([c, t, ty]),
                { message: { msgId: "m" } }
            ),
        };
        const { handlers } = allTools(
            api,
            {},
            { historyStore, nameCache: { get: () => ({ name: "Nhà", type: "group" }) } },
        );
        const draft = await handlers.zalo_send_message({ threadId: "g", text: "Dạ", replyToMsgId: "77" });
        assert.match(draft.content[0].text, /u5: Mẹ hỏi/);
        assert.equal(sent.length, 0);
        await handlers.zalo_send_message({
            threadId: "g",
            text: "Dạ @Mẹ",
            replyToMsgId: "77",
            mentions: [{ userId: "u5", name: "Mẹ" }],
            is_user_confirm: true,
        });
        const [content, threadId, type] = sent[0];
        assert.equal(threadId, "g");
        assert.equal(type, 1, "group detected from the name cache");
        assert.deepEqual(content.quote, quoteOf(known));
        assert.deepEqual(content.mentions, [{ uid: "u5", pos: 3, len: 3 }]);
    });

    it("send_file drafts with names and sizes, then stages approved files into the outbox", async () => {
        const dir = mkdtempSync(join(tmpdir(), "zmcp-"));
        const src = join(dir, "Toán.xlsx");
        writeFileSync(src, "data");
        const { handlers } = allTools({});
        const d = await handlers.zalo_send_file({ threadId: "1", paths: [src] });
        assert.match(d.content[0].text, /Toán\.xlsx \(4 bytes\)/);
        const outbox = join(dir, "outbox");
        const [staged] = stageInOutbox([src], outbox);
        assert.equal(readFileSync(staged, "utf-8"), "data");
        assert.ok(existsSync(join(outbox, "Toán.xlsx")));
    });

    it("disabledTools hides tools", () => {
        const { handlers } = allTools({}, { disabledTools: ["zalo_call_api", "zalo_business"] });
        assert.equal(handlers.zalo_call_api, undefined);
        assert.equal(handlers.zalo_business, undefined);
        assert.ok(handlers.zalo_group);
    });

    it("every tool that can change something takes is_user_confirm", () => {
        const { specs } = allTools({});
        const writers = [
            "zalo_send_message",
            "zalo_send_file",
            "zalo_add_reaction",
            "zalo_review_join_requests",
            "zalo_call_api",
            ...ACTION_TOOLS.filter((t) => Object.values(t.actions).some((a) => a.write)).map((t) => t.name),
        ];
        for (const name of writers) assert.ok(shapeOf(specs[name]).is_user_confirm, `${name} lacks is_user_confirm`);
        for (const name of ["zalo_get_messages", "zalo_get_history", "zalo_search_threads", "zalo_check_connection"]) {
            assert.equal(shapeOf(specs[name]).is_user_confirm, undefined, `${name} only reads`);
        }
    });
});

describe("zalo_get_history for groups", () => {
    afterEach(() => clearSession());

    it("reads Zalo's cloud messages, stores them, answers from history", async () => {
        const raw = (id: string, ts: number, text: string) => ({
            threadId: "g",
            type: 1,
            isSelf: false,
            data: { msgId: id, cliMsgId: `c${id}`, uidFrom: "u", ts: String(ts), content: text, msgType: "webchat" },
        });
        const api = {
            getCloudMessage: async () => ({
                groupMsgs: [raw("2", 2000, "b"), raw("1", 1000, "a")],
                hasMore: 0,
                lastMsgId: "1",
                isOld: 0,
            }),
        };
        const stored: HistoryMessage[] = [];
        const historyStore = {
            ingest: (_t: string, msgs: HistoryMessage[]) => stored.push(...msgs),
            query: () => ({
                messages: stored.slice().sort((a, b) => a.timestamp - b.timestamp),
                cursor: null,
                hasMore: false,
            }),
            find: () => null,
            threadIds: () => ["g"],
        };
        const { handlers } = allTools(
            api,
            {},
            { historyStore, nameCache: { get: () => ({ name: "Nhà", type: "group" }) } },
        );
        const r = parse(await handlers.zalo_get_history({ threadId: "g", limit: 50 }));
        assert.equal(r.threadType, "group");
        assert.deepEqual(
            r.messages.map((m: { text: unknown }) => m.text),
            ["a", "b"],
        );
    });

    it("falls back to captured history with a warning when Zalo is not reached", async () => {
        const api = { getCloudMessage: async () => Promise.reject(new Error("fetch failed")) };
        const historyStore = {
            ingest: () => {},
            query: () => ({ messages: [], cursor: null, hasMore: false }),
            find: () => null,
            threadIds: () => [],
        };
        const { handlers } = allTools(api, {}, { historyStore });
        const r = parse(await handlers.zalo_get_history({ threadId: "g", threadType: 1, limit: 10 }));
        assert.match(r.warning, /not reached/);
    });
});

describe("zalo_call_api", () => {
    it("classifies reads and blocks session-exposing methods", () => {
        assert.equal(isReadMethod("getStickerCategories"), true);
        assert.equal(isReadMethod("lastOnline"), true);
        assert.equal(isReadMethod("sendMessage"), false);
        assert.ok(BLOCKED_METHODS.includes("getCookie"));
    });

    it("lists methods from zca-js and shows a signature", () => {
        const names = listMethods(null);
        assert.ok(names.includes("getCloudMessage"));
        assert.ok(!names.includes("getCookie"));
        assert.match(fake(methodSignature("getCloudMessage")), /lastMsgId/);
    });

    it("reads run, writes draft first, blocked are refused", async () => {
        const { api, calls } = recordingApi({ getMute: { chatEntries: [] } });
        const { handlers } = allTools(api);
        const call = handlers.zalo_call_api;
        assert.deepEqual(parse(await call({ method: "getMute" })), { chatEntries: [] });
        const d = await call({ method: "removeFriend", args: ["1"] });
        assert.match(d.content[0].text, /CHƯA THỰC HIỆN/);
        assert.equal(calls.filter((c) => c[0] === "removeFriend").length, 0);
        await call({ method: "removeFriend", args: ["1"], is_user_confirm: true });
        assert.deepEqual(calls.at(-1), ["removeFriend", ["1"]]);
        const b = await call({ method: "getCookie" });
        assert.match(b.content[0].text, /not callable/);
    });
});

describe("zalo_check_connection", () => {
    afterEach(() => clearSession());

    it("without a session it says what to do", async () => {
        const r = await connectionStatus(makeContext(fake({ api: () => ({}) })), { probe: false });
        assert.equal(r.loggedIn, false);
        assert.equal(r.working, false);
        assert.match(String((r.fix as string[])[0]), /chat\.zalo\.me/);
    });
});

describe("recall and delete", () => {
    it("a recalled message leaves local history", async () => {
        const known = {
            msgId: "8",
            cliMsgId: "c8",
            threadId: "t",
            senderId: "me",
            text: "x",
            type: "text",
            timestamp: 1,
        };
        const removed: unknown[] = [];
        const historyStore = {
            find: (t: unknown, id: string) => (id === "8" ? known : null),
            threadIds: () => ["t"],
            query: () => ({ messages: [] }),
            remove: (t: unknown, id: unknown) => removed.push([t, id]),
        };
        const { api, calls } = recordingApi();
        const tool = must(ACTION_TOOLS.find((t) => t.name === "zalo_message"));
        const ctx = makeContext(fake({ api: () => api, historyStore }));
        await runAction(tool, ctx, {
            action: "recall",
            threadId: "t",
            threadType: 0,
            msgId: "8",
            is_user_confirm: true,
        });
        assert.deepEqual(calls[0], ["undo", [{ msgId: "8", cliMsgId: "c8" }, "t", 0]]);
        await runAction(tool, ctx, {
            action: "delete",
            threadId: "t",
            threadType: 0,
            msgId: "8",
            is_user_confirm: true,
        });
        assert.deepEqual(removed, [
            ["t", "8"],
            ["t", "8"],
        ]);
    });

    it("a failed recall keeps the message", async () => {
        const removed: unknown[] = [];
        const historyStore = {
            find: () => ({ msgId: "8", cliMsgId: "c8", senderId: "me" }),
            threadIds: () => ["t"],
            query: () => ({ messages: [] }),
            remove: (t: unknown, id: unknown) => removed.push([t, id]),
        };
        const api = {
            undo: async () => Promise.reject(Object.assign(new Error("Quá thời gian thu hồi"), { code: 114 })),
        };
        const tool = must(ACTION_TOOLS.find((t) => t.name === "zalo_message"));
        const r = await runAction(tool, makeContext(fake({ api: () => api, historyStore })), {
            action: "recall",
            threadId: "t",
            threadType: 0,
            msgId: "8",
            is_user_confirm: true,
        });
        assert.equal(r.isError, true);
        assert.deepEqual(removed, []);
    });
});

describe("group reminders", () => {
    it("a -1 from the group reminder list says the list could not be read, not that it is empty", async () => {
        const api = { getListReminder: async () => Promise.reject(Object.assign(new Error("null"), { code: -1 })) };
        const tool = must(ACTION_TOOLS.find((t) => t.name === "zalo_board"));
        const r = await runAction(tool, makeContext(fake({ api: () => api })), {
            action: "reminders",
            threadId: "g",
            threadType: 1,
        });
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /could not be read/);
    });
});
