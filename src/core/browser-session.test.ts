import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    browserUserAgent,
    clearKeyCache,
    directReadSupport,
    openCommand,
    readBrowserSession,
    userDataDir,
    type BrowserSessionFail,
    type BrowserSessionResult,
} from "./browser-session.ts";
import type { CipherKey, BinaryLike } from "crypto";

/** The failure of a read the test expects to fail. */
function failure(r: BrowserSessionResult): BrowserSessionFail {
    if (r.ok) throw new Error("expected the read to fail");
    return r;
}

const IMEI = "11111111-2222-3333-4444-555555555555-0123456789abcdef0123456789abcdef";
const CHROME_EPOCH_US = (ms: string | number | bigint | boolean) => String((BigInt(ms) + 11644473600000n) * 1000n);

/** Linux/macOS cookie: "v1x" + AES-128-CBC(sha256(host) + value). */
function cbc(
    prefix: string,
    password: BinaryLike,
    iterations: number,
    host: BinaryLike,
    value: string,
    withHash = true,
) {
    const key = pbkdf2Sync(password, "saltysalt", iterations, 16, "sha1");
    const c = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
    const plain = Buffer.concat([
        withHash ? createHash("sha256").update(host).digest() : Buffer.alloc(0),
        Buffer.from(value),
    ]);
    return Buffer.concat([Buffer.from(prefix), c.update(plain), c.final()]);
}

/** Windows v10 cookie: "v10" + nonce(12) + AES-256-GCM(sha256(host) + value) + tag. */
function gcm(key: NonSharedBuffer | CipherKey, host: BinaryLike, value: string) {
    const nonce = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, nonce);
    const ct = Buffer.concat([
        c.update(Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from(value)])),
        c.final(),
    ]);
    return Buffer.concat([Buffer.from("v10"), nonce, ct, c.getAuthTag()]);
}

const row = (name: string, host: string, encrypted: Buffer<ArrayBuffer>, extra = {}) => ({
    host_key: host,
    name,
    path: "/",
    encrypted_value: encrypted,
    value: "",
    is_secure: 1,
    is_httponly: 1,
    expires_utc: CHROME_EPOCH_US(Date.UTC(2027, 2, 8)),
    meta_version: 24,
    ...extra,
});

/**
 * Fake browser data dir with the given profiles; each gets an empty cookie file (rows come from the
 * injected reader) and a "Last Version".
 */
function fakeDataDir(base: string, profiles: string[]) {
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "Last Version"), "158.0.8127.107");
    writeFileSync(
        join(base, "Local State"),
        JSON.stringify({ profile: { info_cache: Object.fromEntries(profiles.map((p: unknown) => [p, {}])) } }),
    );
    for (const p of profiles) {
        mkdirSync(join(base, p), { recursive: true });
        writeFileSync(join(base, p, "Cookies"), "");
    }
}

beforeEach(() => clearKeyCache());

test("Linux: v11 cookies decrypted with the libsecret password, z_uuid and UA attached", async () => {
    const home = mkdtempSync(join(tmpdir(), "bs-"));
    fakeDataDir(join(home, ".config", "google-chrome"), ["Default"]);
    const calls: string[] = [];
    const r = await readBrowserSession(
        { browser: "chrome" },
        {
            platform: "linux",
            home,
            env: {},
            exec: (cmd, args) => {
                calls.push([cmd, ...args].join(" "));
                if (cmd === "secret-tool") return "s3cret\n";
                throw new Error("no");
            },
            readCookieRows: async () => [
                row("zpw_sek", "chat.zalo.me", cbc("v11", "s3cret", 1, "chat.zalo.me", "SEK")),
                row("zpsid", ".zalo.me", cbc("v11", "s3cret", 1, ".zalo.me", "PSID"), { expires_utc: "0" }),
            ],
            readZaloLocalStorage: () => ({ z_uuid: IMEI, sh_z_uuid: null, zlang: null }),
        },
    );
    assert.equal(r.ok, true);
    assert.equal(r.method, "libsecret");
    assert.equal(r.profile, "Default");
    assert.deepEqual(calls, ["secret-tool lookup application chrome"]);
    assert.equal(r.creds.imei, IMEI);
    assert.match(r.creds.userAgent, /X11; Linux x86_64.*Chrome\/158\.0\.0\.0/);
    const jar = Object.fromEntries(r.creds.cookie.map((c) => [c.key, c]));
    assert.equal(jar.zpw_sek.value, "SEK");
    assert.equal(jar.zpw_sek.hostOnly, true);
    assert.equal(jar.zpsid.domain, "zalo.me");
    assert.equal(jar.zpsid.hostOnly, false);
    assert.equal(jar.zpsid.expires, undefined, "session cookie has no expiry");
    assert.equal(r.meta.sessionExpires, "2027-03-08T00:00:00.000Z");
});

test("Linux basic store (v10, 'peanuts') and pre-v24 values without the host hash", async () => {
    const home = mkdtempSync(join(tmpdir(), "bs-"));
    fakeDataDir(join(home, ".config", "chromium"), ["Default"]);
    const r = await readBrowserSession(
        { browser: "chromium" },
        {
            platform: "linux",
            home,
            env: {},
            exec: () => {
                throw new Error("no keyring");
            },
            readCookieRows: async () => [
                row("zpw_sek", "chat.zalo.me", cbc("v10", "peanuts", 1, "chat.zalo.me", "SEK", false), {
                    meta_version: 18,
                }),
            ],
            readZaloLocalStorage: () => ({ z_uuid: null, sh_z_uuid: IMEI, zlang: "en" }),
        },
    );
    assert.equal(r.ok, true);
    assert.equal(r.method, "basic");
    assert.equal(r.creds.cookie[0].value, "SEK");
    assert.equal(r.creds.imei, IMEI, "falls back to sh_z_uuid");
    assert.equal(r.creds.language, "en");
});

test("auto profile: the signed-in profile whose cookies changed last wins; not-signed-in profiles are skipped", async () => {
    const home = mkdtempSync(join(tmpdir(), "bs-"));
    const base = join(home, ".config", "google-chrome");
    fakeDataDir(base, ["Default", "Profile 1", "Profile 2"]);
    utimesSync(join(base, "Default", "Cookies"), new Date(1000), new Date(1000));
    utimesSync(join(base, "Profile 2", "Cookies"), new Date(5000), new Date(5000));
    utimesSync(join(base, "Profile 1", "Cookies"), new Date(9000), new Date(9000));
    const r = await readBrowserSession(
        { browser: "chrome" },
        {
            platform: "linux",
            home,
            env: {},
            exec: () => "pw",
            readCookieRows: async (file) =>
                file.includes("Profile 1")
                    ? [row("_ga", ".zalo.me", cbc("v11", "pw", 1, ".zalo.me", "x"))]
                    : [
                          row(
                              "zpw_sek",
                              "chat.zalo.me",
                              cbc("v11", "pw", 1, "chat.zalo.me", file.includes("Profile 2") ? "P2" : "D"),
                          ),
                      ],
            readZaloLocalStorage: () => ({ z_uuid: IMEI }),
        },
    );
    assert.equal(r.ok, true);
    assert.equal(r.profile, "Profile 2");
    assert.equal(r.creds.cookie[0].value, "P2");
});

test("not signed in, no device id, and an undecryptable session cookie give actionable failures", async () => {
    const home = mkdtempSync(join(tmpdir(), "bs-"));
    fakeDataDir(join(home, ".config", "google-chrome"), ["Default"]);
    const base = { platform: "linux", home, env: {}, exec: () => "pw" };
    const none = await readBrowserSession({ browser: "chrome" }, { ...base, readCookieRows: async () => [] });
    assert.equal(none.ok, false);
    assert.equal(none.reason, "not-signed-in");
    assert.match(none.message, /chat\.zalo\.me/);

    const noId = await readBrowserSession(
        { browser: "chrome" },
        {
            ...base,
            readCookieRows: async () => [row("zpw_sek", "chat.zalo.me", cbc("v11", "pw", 1, "chat.zalo.me", "S"))],
            readZaloLocalStorage: () => ({}),
        },
    );
    assert.equal(failure(noId).reason, "no-device-id");

    clearKeyCache();
    const wrongKey = await readBrowserSession(
        { browser: "chrome" },
        {
            ...base,
            readCookieRows: async () => [row("zpw_sek", "chat.zalo.me", cbc("v11", "other", 1, "chat.zalo.me", "S"))],
            readZaloLocalStorage: () => ({ z_uuid: IMEI }),
        },
    );
    assert.equal(wrongKey.ok, false);
    assert.equal(wrongKey.reason, "keyring");
    assert.equal(wrongKey.needsExtension, false);
    assert.match(wrongKey.message, /secret-tool lookup application chrome/);
});

test("macOS: Keychain password, 1003 PBKDF2 iterations", async () => {
    const home = mkdtempSync(join(tmpdir(), "bs-"));
    fakeDataDir(join(home, "Library", "Application Support", "Google", "Chrome"), ["Default"]);
    const calls: unknown[] = [];
    const r = await readBrowserSession(
        { browser: "chrome" },
        {
            platform: "darwin",
            home,
            env: {},
            exec: (cmd, args) => {
                calls.push([cmd, ...args]);
                return "keychain-pw\n";
            },
            readCookieRows: async () => [
                row("zpw_sek", "chat.zalo.me", cbc("v10", "keychain-pw", 1003, "chat.zalo.me", "MAC")),
            ],
            readZaloLocalStorage: () => ({ z_uuid: IMEI }),
        },
    );
    assert.equal(r.ok, true);
    assert.equal(r.method, "keychain");
    assert.equal(r.creds.cookie[0].value, "MAC");
    assert.deepEqual(calls[0], [
        "security",
        "find-generic-password",
        "-w",
        "-s",
        "Chrome Safe Storage",
        "-a",
        "Chrome",
    ]);
    assert.match(r.creds.userAgent, /Macintosh/);
});

test("Windows: v10 cookies through DPAPI; v20 (app-bound) and a locked file say the extension is needed", async () => {
    const home = mkdtempSync(join(tmpdir(), "bs-"));
    const base = join(home, "AppData", "Local", "Google", "Chrome", "User Data");
    fakeDataDir(base, ["Default"]);
    const master = randomBytes(32);
    const protectedKey = Buffer.from("protected-blob");
    writeFileSync(
        join(base, "Local State"),
        JSON.stringify({
            profile: { info_cache: { Default: {} } },
            os_crypt: { encrypted_key: Buffer.concat([Buffer.from("DPAPI"), protectedKey]).toString("base64") },
        }),
    );
    const deps = {
        platform: "win32",
        home,
        env: {},
        exec: (cmd: unknown, args: unknown, input: unknown) => {
            assert.equal(cmd, "powershell");
            assert.equal(input, protectedKey.toString("base64"));
            return master.toString("base64");
        },
        readZaloLocalStorage: () => ({ z_uuid: IMEI }),
    };
    const v10 = await readBrowserSession(
        { browser: "chrome" },
        { ...deps, readCookieRows: async () => [row("zpw_sek", "chat.zalo.me", gcm(master, "chat.zalo.me", "WIN"))] },
    );
    assert.equal(v10.ok, true);
    assert.equal(v10.method, "dpapi");
    assert.equal(v10.creds.cookie[0].value, "WIN");
    assert.match(v10.creds.userAgent, /Windows NT 10\.0/);

    const v20 = await readBrowserSession(
        { browser: "chrome" },
        {
            ...deps,
            readCookieRows: async () => [
                row("zpw_sek", "chat.zalo.me", Buffer.concat([Buffer.from("v20"), randomBytes(40)])),
            ],
        },
    );
    assert.equal(v20.ok, false);
    assert.equal(v20.reason, "app-bound");
    assert.equal(v20.needsExtension, true);
    assert.match(v20.message, /Load unpacked/);

    const locked = await readBrowserSession(
        { browser: "chrome" },
        {
            ...deps,
            readCookieRows: async () => {
                throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
            },
        },
    );
    assert.equal(failure(locked).reason, "locked");
    assert.equal(failure(locked).needsExtension, true);
});

test("unsupported OS points to the extension; paths, UA and open command per OS", () => {
    assert.equal(directReadSupport({ platform: "freebsd" }).supported, false);
    assert.equal(
        userDataDir("brave", { platform: "linux", home: "/h", env: { XDG_CONFIG_HOME: "/x" } }),
        "/x/BraveSoftware/Brave-Browser",
    );
    assert.equal(
        userDataDir("edge", { platform: "win32", home: "C:/U", env: { LOCALAPPDATA: "C:/L" } }),
        join("C:/L", "Microsoft", "Edge", "User Data"),
    );
    assert.match(browserUserAgent("edge", "win32", "150"), /Edg\/150\.0\.0\.0$/);
    assert.deepEqual(openCommand("chrome", "Profile 2", "https://chat.zalo.me", { platform: "linux", env: {} }), {
        cmd: "google-chrome",
        args: ["--profile-directory=Profile 2", "https://chat.zalo.me"],
    });
    assert.equal(openCommand("chrome", null, "https://chat.zalo.me", { platform: "darwin", env: {} }).cmd, "open");
    assert.deepEqual(
        openCommand("chrome", null, "u", {
            platform: "linux",
            env: { ZALO_BROWSER_OPEN_COMMAND: "flatpak run com.google.Chrome" },
        }),
        {
            cmd: "flatpak",
            args: ["run", "com.google.Chrome", "u"],
        },
    );
});

test("unsupported OS result", async () => {
    const r = await readBrowserSession({}, { platform: "aix", home: "/nope", env: {} });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "unsupported-os");
    assert.equal(r.needsExtension, true);
});
