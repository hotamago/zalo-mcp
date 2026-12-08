import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReport, liveEventsOf, registerSessionTools, setSessionToolDeps } from "./session-tools.ts";
import { fake, toolRecorder } from "../../test/support.ts";
import type { SessionToolsDeps } from "./session-tools.ts";

const status = (o = {}) => ({
    loggedIn: true,
    ownId: "42",
    name: "Test User",
    sourceOption: "auto",
    origin: "browser",
    browser: { browser: "chrome", profile: "Default", method: "libsecret" },
    directRead: { supported: true, note: "Linux", lastResult: { ok: true, sessionExpires: null } },
    extensionNeeded: false,
    extension: { lastPushAt: null, pushes: 0 },
    loginAt: "2026-12-08T00:00:00.000Z",
    lastProbe: { at: "x", ok: true, error: null },
    lastRefresh: { at: null, changed: null, error: null },
    lastRecovery: null,
    recovering: false,
    lastBrowserOpen: { at: null, command: null },
    settings: { refreshIntervalMs: 1, probeIntervalMs: 1, openBrowser: true, recoverTimeoutMs: 1 },
    ...o,
});
const mode = (o = {}) => ({ listen: false, websocketOpen: false, pollGroups: ["g1"], syncServer: null, ...o });
const relay = (live: boolean, extra = {}) => ({
    status: () => ({
        live,
        lastBatchAt: null,
        lastFrameAt: null,
        frames: 0,
        events: 0,
        errors: 0,
        lastError: null,
        connections: live ? 1 : 0,
        kickedAt: null,
        ...extra,
    }),
});

test("live events: websocket > browser relay > group polling > none", () => {
    assert.equal(liveEventsOf(mode({ listen: true, websocketOpen: true }), null).mode, "websocket");
    const r = liveEventsOf(mode(), fake(relay(true)));
    assert.deepEqual([r.mode, r.dms, r.fileSends], ["browser-relay", true, true]);
    const p = liveEventsOf(mode(), fake(relay(false)));
    assert.deepEqual([p.mode, p.dms, p.fileSends], ["group-polling", false, false]);
    assert.equal(liveEventsOf(mode({ pollGroups: [] }), null).mode, "none");
});

test("report: healthy relay has no fixes; polling-only explains how to get DMs without kicking Zalo Web", () => {
    const good = buildReport(fake(status()), mode(), fake(relay(true)));
    assert.equal(good.ok, true);
    assert.deepEqual(good.fixes, []);
    assert.match(
        good.summary,
        /Working: Test User, session from browser chrome\/Default \(libsecret\); live events: browser-relay/,
    );
    const poll = buildReport(fake(status()), mode(), fake(relay(false)));
    assert.match(poll.fixes[0], /Load unpacked/);
});

test("report: not logged in on Windows says to install the extension; a refused session says how to renew", () => {
    const win = buildReport(
        fake(
            status({
                loggedIn: false,
                extensionNeeded: true,
                directRead: {
                    supported: true,
                    note: "w",
                    lastResult: { ok: false, reason: "app-bound", message: "app-bound: install the extension" },
                },
            }),
        ),
        mode(),
        null,
    );
    assert.equal(win.ok, false);
    assert.equal(win.summary, "Not logged in");
    assert.match(win.fixes[0], /app-bound/);
    const refused = buildReport(
        fake(status({ lastProbe: { at: "x", ok: false, error: "zpw_sek bị thiếu" } })),
        mode(),
        fake(relay(true)),
    );
    assert.equal(refused.ok, false);
    assert.match(refused.fixes[0], /zalo_refresh_session with openBrowser: true/);
    const kicked = buildReport(fake(status()), mode(), fake(relay(false, { kickedAt: "t" })));
    assert.ok(kicked.fixes.some((f) => /reload https:\/\/chat\.zalo\.me/.test(f)));
});

test("tools read the manager registered by mcp start; refresh runs recovery only when still dead", async () => {
    const { server, handlers } = toolRecorder();
    registerSessionTools(server, null, { check: true });
    const only = toolRecorder();
    registerSessionTools(only.server);
    assert.deepEqual(
        Object.keys(only.handlers),
        ["zalo_refresh_session"],
        "check tool off by default (domain tools own the name)",
    );
    const calls: string[] = [];
    let alive = false;
    const manager = {
        probe: async () => {
            calls.push("probe");
            return alive ? { ok: true } : { ok: false, error: "dead" };
        },
        refresh: async (o: { force?: boolean }) => {
            calls.push(`refresh:${o.force}`);
            return { changed: false };
        },
        recover: async (_e: unknown, o: { openBrowser?: boolean }) => {
            calls.push(`recover:${o.openBrowser}`);
            alive = true;
            return { ok: true, steps: [], message: "ok" };
        },
        status: () => status({ lastProbe: { at: "x", ok: alive, error: alive ? null : "dead" } }),
    };
    // stand-ins with the members the session tools call
    setSessionToolDeps(fake<SessionToolsDeps>({ manager, relay: relay(true), mode: () => mode() }));
    const check = JSON.parse((await handlers.zalo_check_connection({ probe: true })).content[0].text);
    assert.equal(check.ok, false);
    const res = JSON.parse((await handlers.zalo_refresh_session({ openBrowser: true })).content[0].text);
    assert.equal(res.ok, true);
    assert.deepEqual(calls, ["probe", "refresh:true", "probe", "recover:true", "probe"]);
    setSessionToolDeps({ manager: null, relay: null });
    const none = await handlers.zalo_refresh_session({ openBrowser: false });
    assert.equal(none.isError, true);
});
