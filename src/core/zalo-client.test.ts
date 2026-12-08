import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fake } from "../../test/support.ts";
import type { AutoLoginDeps } from "./zalo-client.ts";

// Keep every read and write of this test out of the real ~/.zalo-agent-cli (CONFIG_DIR is read at import).
process.env.HOME = mkdtempSync(join(tmpdir(), "zalo-zc-"));
const { __setSessionForTests, autoLogin, getApi, isLoggedIn, isSessionError, setSessionRecovery } =
    await import("./zalo-client.ts");
const { saveCredentials } = await import("./credentials.ts");
const { addAccount } = await import("./accounts.ts");

const dead = () => Object.assign(new Error("zpw_sek bị thiếu hoặc không đúng"), { code: 600 });

afterEach(() => {
    setSessionRecovery(null);
    __setSessionForTests(null);
});

test("isSessionError: code 600, failed login and 401 are session errors; refusals are not", () => {
    assert.equal(isSessionError(dead()), true);
    assert.equal(isSessionError(new Error("Đăng nhập thất bại")), true);
    assert.equal(isSessionError(new Error("Request failed with status code 401")), true);
    assert.equal(isSessionError(Object.assign(new Error("Không có quyền"), { code: 166 })), false);
    assert.equal(isSessionError(null), false);
});

test("without recovery getApi returns the instance itself (CLI behaviour unchanged)", () => {
    const api = { x: 1 };
    __setSessionForTests(api);
    assert.equal(getApi(), api);
});

test("a call refused for a dead session is sent once more on the recovered session", async () => {
    const calls: [string, unknown][] = [];
    const oldApi = {
        sendMessage: async (m: unknown) => {
            calls.push(["old", m]);
            throw dead();
        },
        getOwnId: () => "42",
        listener: { ws: null },
    };
    const newApi = {
        sendMessage: async (m: unknown) => {
            calls.push(["new", m]);
            return { msgId: "1" };
        },
    };
    __setSessionForTests(oldApi, "42");
    let recoveries = 0;
    setSessionRecovery(async () => {
        recoveries++;
        __setSessionForTests(newApi, "42");
        return true;
    });
    const api = getApi();
    assert.notEqual(api, oldApi);
    assert.equal(getApi(), api, "one wrapper per instance");
    assert.equal(getApi({ raw: true }), oldApi);
    assert.equal(api.getOwnId(), "42", "sync methods pass through");
    assert.equal(api.listener, oldApi.listener, "properties pass through");
    // the stand-in takes one argument
    assert.deepEqual(await fake<{ sendMessage(m: string): Promise<unknown> }>(api).sendMessage("hi"), { msgId: "1" });
    assert.deepEqual(calls, [
        ["old", "hi"],
        ["new", "hi"],
    ]);
    assert.equal(recoveries, 1);
});

test("other errors, or a failed recovery, reach the caller unchanged and are not retried", async () => {
    let n = 0;
    const refused = Object.assign(new Error("blocked"), { code: 166 });
    __setSessionForTests({
        a: async () => {
            n++;
            throw refused;
        },
        b: async () => {
            n++;
            throw dead();
        },
    });
    setSessionRecovery(async () => false);
    const stand = fake<{ a(): Promise<unknown>; b(): Promise<unknown> }>(getApi());
    await assert.rejects(stand.a(), (e) => e === refused);
    await assert.rejects(stand.b(), (e) => (e as { code?: number }).code === 600);
    assert.equal(n, 2);
});

test("autoLogin: refused saved credentials fall back to the browser session of the same account", async () => {
    const creds = { imei: "i", userAgent: "u", cookie: [{ key: "zpw_sek", value: "old", domain: "chat.zalo.me" }] };
    saveCredentials("42", creds);
    addAccount("42", "Me", null);
    const logins: string[] = [];
    const saved: string[] = [];
    const fakeLogin = async (c: { cookie: { value: string }[]; imei: string; userAgent: string }) => {
        const sek = c.cookie[0].value;
        logins.push(sek);
        if (sek === "old") throw new Error("Đăng nhập thất bại");
        __setSessionForTests(
            { getContext: () => ({ imei: c.imei, cookie: c.cookie, userAgent: c.userAgent, language: "vi" }) },
            sek === "other" ? "77" : "42",
        );
        return { api: {}, ownId: sek === "other" ? "77" : "42" };
    };
    const browser = (sek: string) => async () => ({
        ok: true,
        browser: "chrome",
        profile: "Default",
        method: "basic",
        creds: { ...creds, cookie: [{ key: "zpw_sek", value: sek, domain: "chat.zalo.me" }] },
        meta: {},
    });
    await autoLogin(
        true,
        fake<AutoLoginDeps>({ login: fakeLogin, readBrowser: browser("fresh"), save: (id: string) => saved.push(id) }),
    );
    assert.deepEqual(logins, ["old", "fresh"]);
    assert.deepEqual(saved, ["42"]);
    assert.equal(isLoggedIn(), true);

    // A browser signed into another account is not adopted.
    __setSessionForTests(null);
    logins.length = 0;
    await autoLogin(
        true,
        fake<AutoLoginDeps>({ login: fakeLogin, readBrowser: browser("other"), save: (id: string) => saved.push(id) }),
    );
    assert.deepEqual(logins, ["old", "other"]);
    assert.equal(isLoggedIn(), false);
    assert.deepEqual(saved, ["42"]);

    // Opt-out
    process.env.ZALO_NO_BROWSER_SESSION = "1";
    logins.length = 0;
    await autoLogin(true, fake<AutoLoginDeps>({ login: fakeLogin, readBrowser: browser("fresh") }));
    delete process.env.ZALO_NO_BROWSER_SESSION;
    assert.deepEqual(logins, ["old"]);
});
