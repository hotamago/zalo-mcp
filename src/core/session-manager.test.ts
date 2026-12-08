import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fake, must } from "../../test/support.ts";
import type { SessionManagerDeps } from "./session-manager.ts";

// Keep every write out of the real ~/.zalo-agent-cli (CONFIG_DIR is read at import).
process.env.HOME = mkdtempSync(join(tmpdir(), "zalo-sm-"));
const { SessionManager, sessionKey } = await import("./session-manager.ts");

const creds = (sek: string, imei = "dev-1") => ({
    imei,
    userAgent: "UA",
    cookie: [
        { key: "zpw_sek", value: sek, domain: "chat.zalo.me" },
        { key: "_ga", value: String(Math.random()), domain: "zalo.me" },
    ],
});
const okRead = (sek: string) => ({
    ok: true,
    creds: creds(sek),
    browser: "chrome",
    profile: "Default",
    method: "libsecret",
    meta: { cookies: 2, sessionCookie: true, sessionExpires: null, cookieFile: "x" },
});
const sessionDead = () => Object.assign(new Error("zpw_sek bị thiếu hoặc không đúng"), { code: 600 });

/** The fake world's state, which tests read and change. */
interface WorldState {
    browser: { sek: string; ok: boolean };
    valid: Set<string>;
    saved: string | null;
    current: string | null;
    logins: string[];
    launches: string[];
    persisted: number;
    t: number;
    jar: string;
}

interface WorldOptions {
    browserSek?: string;
    browserOk?: boolean;
    valid?: string[];
    saved?: string | null;
    /** runs on every fake sleep, to change the world while the manager waits */
    onSleep?: (state: WorldState) => void;
    /** SessionManager options */
    opts?: Record<string, unknown>;
}

/**
 * A fake world: the browser store holds `browser.sek`; Zalo accepts the sessions in `valid`.
 */
function world(o: WorldOptions = {}) {
    const state: WorldState = {
        browser: { sek: o.browserSek ?? "A", ok: o.browserOk ?? true },
        valid: new Set(o.valid ?? ["A"]),
        saved: o.saved ?? null,
        current: null,
        logins: [],
        launches: [],
        persisted: 0,
        t: 1_000_000,
        jar: "j1",
    };
    const deps = {
        readBrowser: async () =>
            state.browser.ok
                ? okRead(state.browser.sek)
                : { ok: false, reason: "not-signed-in", needsExtension: false, message: "sign in" },
        login: async (c: { cookie: { key: string; value: string }[] }) => {
            const sek = must(c.cookie.find((x) => x.key === "zpw_sek")).value;
            state.logins.push(sek);
            if (!state.valid.has(sek)) throw new Error("Đăng nhập thất bại");
            state.current = sek;
            return { api: {}, ownId: "42" };
        },
        currentApi: () => (state.current ? { sek: state.current } : null),
        persist: () => state.persisted++,
        loadSaved: () => (state.saved ? { ownId: "42", creds: creds(state.saved), proxy: null } : null),
        currentCredentials: () =>
            state.current
                ? {
                      ...creds(state.current),
                      cookie: [
                          { key: "zpw_sek", value: state.current, domain: "chat.zalo.me" },
                          { key: "x", value: state.jar, domain: "zalo.me" },
                      ],
                  }
                : null,
        launch: (cmd: string, args: string[]) => state.launches.push([cmd, ...args].join(" ")),
        now: () => state.t,
        sleep: async (ms: number) => {
            state.t += ms;
            o.onSleep?.(state);
        },
        probeCall: async (api: { sek: string }) => {
            if (!state.valid.has(api.sek)) throw sessionDead();
            return { name: "Test User" };
        },
        keepAlive: async () => {},
        env: {},
        platform: "linux",
    };
    const m = new SessionManager({
        log: () => {},
        recoverTimeoutMs: 10_000,
        recoverPollMs: 1000,
        openCooldownMs: 60_000,
        ...(o.opts || {}),
        // a stand-in world: the "api" it logs in to is { sek }, enough for the manager
        deps: fake<SessionManagerDeps>(deps),
    });
    return { m, state };
}

test("sessionKey ignores analytics cookies and never contains a cookie value", () => {
    const a = must(sessionKey(creds("SECRET")));
    assert.equal(a, sessionKey(creds("SECRET")));
    assert.notEqual(a, sessionKey(creds("OTHER")));
    assert.ok(!a.includes("SECRET"));
    assert.equal(sessionKey({ imei: "i", userAgent: "u", cookie: { cookies: [] } }), null);
});

test("start: browser store first; saved credentials when the browser has no session", async () => {
    const a = world();
    await a.m.start();
    assert.deepEqual(a.state.logins, ["A"]);
    assert.equal(a.m.status().origin, "browser");
    assert.equal(a.m.status().name, "Test User");
    assert.equal(a.m.status().browser.profile, "Default");

    const b = world({ browserOk: false, saved: "S", valid: ["S"] });
    await b.m.start();
    assert.deepEqual(b.state.logins, ["S"]);
    assert.equal(b.m.status().origin, "saved");
});

test("refresh: same session = no login (jar saved only when it changed); new browser session = new login", async () => {
    const { m, state } = world({ valid: ["A", "B"] });
    await m.start();
    const persistedAfterStart = state.persisted;
    assert.deepEqual(await m.refresh(), { changed: false });
    assert.equal(state.persisted, persistedAfterStart, "unchanged jar is not rewritten");
    state.jar = "j2"; // zca-js stored a Set-Cookie update
    await m.refresh();
    assert.equal(state.persisted, persistedAfterStart + 1);
    state.browser.sek = "B";
    assert.deepEqual(await m.refresh(), { changed: true });
    assert.deepEqual(state.logins, ["A", "B"]);
});

test("recover: a newer session already in the browser is used without opening anything", async () => {
    const { m, state } = world({ valid: ["A", "B"] });
    await m.start();
    state.valid.delete("A");
    state.browser.sek = "B";
    const r = await m.recover(sessionDead());
    assert.equal(r.ok, true);
    assert.equal(state.launches.length, 0);
    assert.equal(state.current, "B");
    assert.equal(r.steps[0].step, "browser-store");
});

test("recover: dead session everywhere -> open chat.zalo.me in the profile, wait for the new session", async () => {
    const { m, state } = world({
        valid: ["A"],
        onSleep: (s) => {
            if (s.t >= 1_003_000) {
                s.browser.sek = "NEW";
                s.valid.add("NEW");
            }
        },
    });
    await m.start();
    state.valid.delete("A");
    const r = await m.recover(sessionDead());
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(state.launches, ["google-chrome --profile-directory=Default https://chat.zalo.me"]);
    assert.equal(state.current, "NEW");
    assert.deepEqual(
        r.steps.map((s) => s.step),
        ["browser-store", "open-browser", "wait"],
    );
});

test("recover: times out with what was tried and the fix; a second run inside the cooldown only waits", async () => {
    const { m, state } = world({ valid: ["A"] });
    await m.start();
    state.valid.delete("A");
    const r1 = await m.recover(sessionDead());
    assert.equal(r1.ok, false);
    assert.match(r1.message, /open-browser: opened https:\/\/chat\.zalo\.me/);
    assert.match(r1.message, /sign in/);
    assert.equal(must(m.status().lastRecovery).ok, false);
    const r2 = await m.recover(sessionDead());
    assert.equal(r2.ok, false);
    assert.equal(state.launches.length, 1, "not opened again inside the cooldown");
    assert.match(must(r2.steps.find((s) => s.step === "open-browser")).detail, /only waiting/);
});

test("recover is single-flight: parallel callers share one run", async () => {
    const { m, state } = world({ valid: ["A", "B"] });
    await m.start();
    state.valid.delete("A");
    state.browser.sek = "B";
    const [r1, r2, r3] = await Promise.all([
        m.recover(sessionDead()),
        m.recover(sessionDead()),
        m.recover(sessionDead()),
    ]);
    assert.ok(r1 === r2 && r2 === r3);
    assert.deepEqual(state.logins, ["A", "B"]);
});

test("openBrowser false: never launches; saved credentials are tried when different", async () => {
    const { m, state } = world({ valid: ["A", "S"], saved: "S", opts: { openBrowser: false } });
    await m.start();
    state.valid.delete("A");
    const r = await m.recover(sessionDead());
    assert.equal(r.ok, true);
    assert.equal(state.current, "S");
    assert.equal(state.launches.length, 0);
});

test("extension pushes: same session ignored, new one logged in, rate limited while the session works", async () => {
    const { m, state } = world({
        browserOk: false,
        valid: ["P1", "P2", "P3"],
        opts: { source: "extension", minPushReloginMs: 60_000 },
    });
    await m.start();
    assert.equal(m.status().loggedIn, false);
    assert.equal(m.status().extensionNeeded, true);
    assert.deepEqual(await m.acceptPushed(creds("P1")), { changed: true, ownId: "42" });
    assert.deepEqual(await m.acceptPushed(creds("P1")), { changed: false });
    assert.deepEqual(await m.acceptPushed(creds("P2")), { changed: true, deferred: true });
    assert.equal(state.current, "P1");
    state.t += 61_000;
    assert.deepEqual(await m.refresh(), { changed: true });
    assert.equal(state.current, "P2");
    assert.equal(m.status().extension.pushes, 3);
});

test("probe: a dead session is reported as such; a refused action is not", async () => {
    const { m, state } = world();
    await m.start();
    assert.deepEqual(await m.probe(), { ok: true });
    state.valid.delete("A");
    const p = await m.probe();
    assert.equal(p.ok, false);
    assert.equal(p.sessionDead, true);
    assert.equal(m.status().lastProbe.ok, false);
});

test("timers: a failing periodic probe triggers recovery", async () => {
    const { m, state } = world({ valid: ["A", "B"], opts: { probeIntervalMs: 20, refreshIntervalMs: 0 } });
    await m.start();
    state.valid.delete("A");
    state.browser.sek = "B";
    m.startTimers();
    try {
        for (let i = 0; i < 100 && state.current !== "B"; i++) await new Promise((r) => setTimeout(r, 10));
    } finally {
        m.stopTimers();
    }
    assert.equal(state.current, "B");
});
