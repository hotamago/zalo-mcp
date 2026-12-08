/**
 * Read the Zalo Web session straight from a Chromium-family browser profile on disk: the zalo.me
 * cookies (decrypted), the device id `z_uuid` from Local Storage and a matching user agent.
 *
 * What each OS allows:
 * - Linux: cookies are AES-128-CBC; the key comes from the Secret Service (libsecret, `secret-tool`),
 *   KWallet (`kwallet-query`) or the fixed "peanuts" password (`--password-store=basic`). Readable.
 * - macOS: AES-128-CBC with the "<Browser> Safe Storage" password from the login Keychain
 *   (`security`, may ask once to allow access). Readable.
 * - Windows: v10 cookies use AES-256-GCM with a key protected by DPAPI (readable through
 *   PowerShell); v20 cookies (Chrome 127+) use app-bound encryption that only the browser itself
 *   can undo, and the running browser locks the cookie file. Then the companion extension is needed.
 *
 * Nothing here prints a cookie, a key or the device id.
 */

import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { readLocalStorage } from "./leveldb-lite.ts";
import { codedError } from "../utils/errors.ts";
import type * as Sqlite from "node:sqlite";

export type BrowserName = "chrome" | "chromium" | "brave" | "edge";
export type SupportedPlatform = "linux" | "darwin" | "win32";
export type KeyMethod = "basic" | "libsecret" | "kwallet" | "keychain" | "dpapi" | "plain";

/**
 * tough-cookie JSON, the cookie format zca-js accepts.
 */
export interface JarCookie {
    key: string;
    value: string;
    domain: string;
    path: string;
    hostOnly: boolean;
    secure: boolean;
    httpOnly: boolean;
    expires?: string;
}

/**
 * Credentials zca-js logs in with.
 */
export interface ZaloCredentials {
    imei: string;
    userAgent: string;
    language?: string;
    cookie: JarCookie[] | { cookies: JarCookie[] };
}

export interface BrowserSessionMeta {
    cookies: number;
    sessionCookie: boolean;
    sessionExpires: string | null;
    cookieFile: string;
}

export interface BrowserSessionOk {
    ok: true;
    /** read from a browser jar, so the cookies are always a list */
    creds: ZaloCredentials & { cookie: JarCookie[] };
    browser: BrowserName;
    profile: string;
    method: KeyMethod;
    meta: BrowserSessionMeta;
}

export interface BrowserSessionFail {
    ok: false;
    reason:
        | "unsupported-os"
        | "no-browser"
        | "no-profile"
        | "not-signed-in"
        | "no-device-id"
        | "app-bound"
        | "locked"
        | "keyring"
        | "sqlite-unavailable"
        | "error";
    needsExtension: boolean;
    message: string;
    browser?: BrowserName;
    profile?: string;
}

export type BrowserSessionResult = BrowserSessionOk | BrowserSessionFail;

/**
 * Injectable system access, for tests.
 */
export interface BrowserSessionDeps {
    platform?: SupportedPlatform | string;
    home?: string;
    env?: Record<string, string | undefined>;
    exec?: (cmd: string, args: string[], input?: string) => string;
    readCookieRows?: (file: string) => Promise<CookieRow[]>;
    readZaloLocalStorage?: (dir: string) => Record<string, string | null>;
    scratchDir?: string;
}

export const ZALO_ORIGIN = "https://chat.zalo.me";
export const SESSION_COOKIE = "zpw_sek";

/** One row of the zalo.me cookies, as read from the browser's cookie database. */
export interface CookieRow {
    host_key: string;
    name: string;
    path: string;
    encrypted_value: Uint8Array | null;
    value: string;
    is_secure: number;
    is_httponly: number;
    /** microseconds since 1601-01-01, as text (too large for a JS number) */
    expires_utc: string | null;
    meta_version?: number;
}

/** Where a browser keeps its data on each OS, and its keyring and launch names. */
interface BrowserSpec {
    linux: string[];
    darwin: string[];
    win32: string[];
    secretApp: string;
    keychain: [string, string];
    kwallet: string;
    uaToken: string;
}

/** Browser folder (under the per-OS base), keyring names and launch names. */
const BROWSERS: Record<BrowserName, BrowserSpec> = {
    chrome: {
        linux: [".config", "google-chrome"],
        darwin: ["Library", "Application Support", "Google", "Chrome"],
        win32: ["Google", "Chrome", "User Data"],
        secretApp: "chrome",
        keychain: ["Chrome Safe Storage", "Chrome"],
        kwallet: "Chrome Keys",
        uaToken: "Chrome",
    },
    chromium: {
        linux: [".config", "chromium"],
        darwin: ["Library", "Application Support", "Chromium"],
        win32: ["Chromium", "User Data"],
        secretApp: "chromium",
        keychain: ["Chromium Safe Storage", "Chromium"],
        kwallet: "Chromium Keys",
        uaToken: "Chrome",
    },
    brave: {
        linux: [".config", "BraveSoftware", "Brave-Browser"],
        darwin: ["Library", "Application Support", "BraveSoftware", "Brave-Browser"],
        win32: ["BraveSoftware", "Brave-Browser", "User Data"],
        secretApp: "brave",
        keychain: ["Brave Safe Storage", "Brave"],
        kwallet: "Brave Keys",
        uaToken: "Chrome",
    },
    edge: {
        linux: [".config", "microsoft-edge"],
        darwin: ["Library", "Application Support", "Microsoft Edge"],
        win32: ["Microsoft", "Edge", "User Data"],
        secretApp: "microsoft-edge",
        keychain: ["Microsoft Edge Safe Storage", "Microsoft Edge"],
        kwallet: "Microsoft Edge Keys",
        uaToken: "Edg",
    },
};

export const BROWSER_NAMES = Object.keys(BROWSERS) as BrowserName[];

/** Whether a name is one of the supported browsers. */
export function isBrowserName(name: unknown): name is BrowserName {
    return typeof name === "string" && Object.hasOwn(BROWSERS, name);
}

/** Install steps for the companion extension, shown whenever it is the only way. */
export const EXTENSION_STEPS =
    "Install the session-sync extension once: run `javis-zalo mcp extension --out <folder>`, open " +
    "chrome://extensions, turn on Developer mode, click Load unpacked and pick <folder>; then open (or reload) " +
    "https://chat.zalo.me in that browser profile. Start the server with `mcp start --browser-sync`.";

function sys(deps: BrowserSessionDeps = {}): Required<Pick<BrowserSessionDeps, "platform" | "home" | "env" | "exec">> {
    return {
        platform: deps.platform || process.platform,
        home: deps.home || homedir(),
        env: deps.env || process.env,
        exec:
            deps.exec ||
            ((cmd, args, input) =>
                execFileSync(cmd, args, {
                    input,
                    env: desktopEnv(),
                    stdio: ["pipe", "pipe", "ignore"],
                    timeout: 15000,
                    windowsHide: true,
                }).toString()),
    };
}

/** Variables that tie a process to the user's desktop session (keyring bus, display). */
const DESKTOP_VARS = ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"];

export interface DesktopEnvDeps {
    platform?: string;
    env?: NodeJS.ProcessEnv;
    uid?: number;
    exists?: (path: string) => boolean;
    listPids?: () => string[];
    readProc?: (pid: string) => { uid: number; comm: string; environ: string } | null;
}

/**
 * The environment for helpers that must reach the user's desktop session: `secret-tool` needs the session bus to
 * read the keyring, and opening the browser needs the display. MCP clients, services and cron often start this
 * server with a filtered environment (the MCP SDK passes only HOME, PATH, SHELL, TERM, USER, LOGNAME), and then
 * the keyring lookup fails and every cookie decrypts as garbage. On Linux, missing variables are filled from the
 * user's runtime folder (`/run/user/<uid>/bus`) and from a running desktop process of the same user (the browser
 * or the shell). Elsewhere, or when nothing is missing, the environment is returned unchanged.
 */
export function desktopEnv(deps: DesktopEnvDeps = {}): NodeJS.ProcessEnv {
    const platform = deps.platform || process.platform;
    const base = deps.env || process.env;
    if (platform !== "linux" || DESKTOP_VARS.every((k) => base[k])) return base;
    const env = { ...base };
    const uid = deps.uid ?? (typeof process.getuid === "function" ? process.getuid() : -1);
    const exists = deps.exists || existsSync;
    const runtime = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
    if (!env.XDG_RUNTIME_DIR && exists(runtime)) env.XDG_RUNTIME_DIR = runtime;
    if (!env.DBUS_SESSION_BUS_ADDRESS && exists(join(runtime, "bus")))
        env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${join(runtime, "bus")}`;
    if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
        const listPids = deps.listPids || (() => readdirSync("/proc").filter((d) => /^\d+$/.test(d)));
        const readProc =
            deps.readProc ||
            ((pid) => {
                try {
                    const st = statSync(`/proc/${pid}`);
                    return {
                        uid: st.uid,
                        comm: readFileSync(`/proc/${pid}/comm`, "utf-8").trim(),
                        environ: readFileSync(`/proc/${pid}/environ`, "latin1"),
                    };
                } catch {
                    return null;
                }
            });
        const desktop = /^(chrome|chromium|brave|msedge|gnome-shell|plasmashell|xfce4-session|kwin_wayland|kwin_x11)$/;
        try {
            for (const pid of listPids()) {
                const p = readProc(pid);
                if (!p || p.uid !== uid || !desktop.test(p.comm)) continue;
                const vars = Object.fromEntries(
                    p.environ
                        .split("\0")
                        .map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)])
                        .filter(([k]) => DESKTOP_VARS.includes(k)),
                );
                if (!vars.DISPLAY && !vars.WAYLAND_DISPLAY) continue;
                for (const k of DESKTOP_VARS) if (!env[k] && vars[k]) env[k] = vars[k];
                break;
            }
        } catch {
            // /proc unreadable: keep what we have
        }
    }
    return env;
}

/**
 * User data folder of a browser on this OS, or null when the OS is not supported.
 */
export function userDataDir(browser: BrowserName, deps: BrowserSessionDeps = {}): string | null {
    const { platform, home, env } = sys(deps);
    const spec = BROWSERS[browser];
    if (!spec) return null;
    if (platform === "linux") {
        const base = env.XDG_CONFIG_HOME || join(home, ".config");
        return join(base, ...spec.linux.slice(1));
    }
    if (platform === "darwin") return join(home, ...spec.darwin);
    if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), ...spec.win32);
    return null;
}

/**
 * Cookie database of a profile: "Network/Cookies" (Windows, newer builds) or "Cookies".
 */
export function cookieFileOf(profileDir: string): string | null {
    const candidates = [join(profileDir, "Network", "Cookies"), join(profileDir, "Cookies")].filter((p) =>
        existsSync(p),
    );
    if (candidates.length === 0) return null;
    return candidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

/**
 * Profile folders of a browser ("Default", "Profile 1", ...), from Local State plus a folder scan.
 */
export function listProfiles(dataDir: string): string[] {
    const names = new Set<string>();
    try {
        const state = JSON.parse(readFileSync(join(dataDir, "Local State"), "utf-8"));
        for (const k of Object.keys(state?.profile?.info_cache || {})) names.add(k);
    } catch {
        // no Local State: fall back to the scan
    }
    try {
        for (const d of readdirSync(dataDir)) if (d === "Default" || /^Profile \d+$/.test(d)) names.add(d);
    } catch {
        // folder missing
    }
    return [...names].filter((n) => existsSync(join(dataDir, n)));
}

/**
 * Read the zalo.me rows of a cookie database through node:sqlite (Node 22.5+), from a private copy
 * so the browser's lock and journal are not touched.
 */
async function readCookieRowsSqlite(file: string, scratchDir: string | undefined): Promise<CookieRow[]> {
    let DatabaseSync: typeof Sqlite.DatabaseSync;
    try {
        ({ DatabaseSync } = await import("node:sqlite"));
    } catch {
        throw codedError("node:sqlite is not available (Node.js 22.5 or newer is needed)", "SQLITE_UNAVAILABLE");
    }
    const tmp = mkdtempSync(join(scratchDir || tmpdir(), "zalo-ck-"));
    try {
        for (const suffix of ["", "-journal", "-wal"]) {
            if (existsSync(file + suffix)) copyFileSync(file + suffix, join(tmp, "Cookies" + suffix));
        }
        const db = new DatabaseSync(join(tmp, "Cookies"), { readOnly: true });
        try {
            const meta = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
                { value?: unknown } | undefined;
            const rows = db
                .prepare(
                    "SELECT host_key, name, path, encrypted_value, value, is_secure, is_httponly, " +
                        "CAST(expires_utc AS TEXT) AS expires_utc FROM cookies WHERE host_key LIKE '%zalo.me'",
                )
                .all() as unknown as CookieRow[];
            const version = Number(meta?.value || 0);
            return rows.map((r) => ({ ...r, meta_version: version }));
        } finally {
            db.close();
        }
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}

/** key cache per browser+platform */
const keyCache: Map<string, { key: Buffer; method: KeyMethod }> = new Map();

/** Forget cached cookie keys (tests; or after the keyring changed). */
export function clearKeyCache() {
    keyCache.clear();
}

/**
 * PBKDF2 key of the Linux/macOS cookie scheme.
 */
function cbcKey(password: string, iterations: number): Buffer {
    return pbkdf2Sync(password, "saltysalt", iterations, 16, "sha1");
}

/**
 * AES-128-CBC decrypt (Linux/macOS v10/v11).
 * @param data - without the 3-byte prefix
 */
function cbcDecrypt(key: Buffer, data: Buffer): Buffer {
    const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
    return Buffer.concat([d.update(data), d.final()]);
}

/**
 * Linux keyring password for v11 cookies: Secret Service first, then KWallet.
 */
function linuxKeyringPassword(
    browser: BrowserName,
    s: ReturnType<typeof sys>,
): { password: string; method: KeyMethod } | null {
    const spec = BROWSERS[browser];
    try {
        const out = s.exec("secret-tool", ["lookup", "application", spec.secretApp]).replace(/\n$/, "");
        if (out) return { password: out, method: "libsecret" };
    } catch {
        // not available or locked
    }
    for (const wallet of ["kdewallet"]) {
        try {
            const out = s
                .exec("kwallet-query", ["-r", `${spec.keychain[0]}`, "-f", spec.kwallet, wallet])
                .replace(/\n$/, "");
            if (out && !/failed|not found/i.test(out)) return { password: out, method: "kwallet" };
        } catch {
            // not KDE
        }
    }
    return null;
}

/**
 * Windows: the AES-256 key from Local State, unprotected with DPAPI through PowerShell.
 */
function windowsMasterKey(dataDir: string, s: ReturnType<typeof sys>): Buffer {
    const state = JSON.parse(readFileSync(join(dataDir, "Local State"), "utf-8"));
    const b64 = state?.os_crypt?.encrypted_key;
    if (!b64) throw new Error("Local State has no os_crypt.encrypted_key");
    const raw = Buffer.from(b64, "base64");
    if (raw.subarray(0, 5).toString("latin1") !== "DPAPI") throw new Error("unexpected key format");
    const script =
        "Add-Type -AssemblyName System.Security;" +
        "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());" +
        "[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))";
    const out = s.exec(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        raw.subarray(5).toString("base64"),
    );
    const key = Buffer.from(out.trim(), "base64");
    if (key.length !== 32) throw new Error("DPAPI returned an unexpected key");
    return key;
}

/**
 * Decrypt one encrypted cookie value.
 * @param host - host_key of the row (for the v24 domain-hash prefix)
 */
function decryptValue(
    enc: Buffer,
    host: string,
    metaVersion: number,
    keyFor: (prefix: string) => { key: Buffer; method: KeyMethod },
    platform: SupportedPlatform | string,
): { value: string; method: KeyMethod } {
    const prefix = enc.subarray(0, 3).toString("latin1");
    let plain: Buffer;
    let method: KeyMethod;
    if (platform === "win32") {
        if (prefix === "v20") throw codedError("app-bound cookie encryption (v20)", "APP_BOUND");
        if (prefix !== "v10") throw new Error(`unknown cookie format ${JSON.stringify(prefix)}`);
        const { key } = keyFor("v10");
        const nonce = enc.subarray(3, 15);
        const tag = enc.subarray(enc.length - 16);
        const d = createDecipheriv("aes-256-gcm", key, nonce);
        d.setAuthTag(tag);
        plain = Buffer.concat([d.update(enc.subarray(15, enc.length - 16)), d.final()]);
        method = "dpapi";
    } else {
        if (prefix !== "v10" && prefix !== "v11") throw new Error(`unknown cookie format ${JSON.stringify(prefix)}`);
        const k = keyFor(prefix);
        plain = cbcDecrypt(k.key, enc.subarray(3));
        method = k.method;
    }
    // Since cookie DB version 24 the plaintext starts with SHA-256(host_key). A mismatch means a wrong
    // key whose padding happened to look valid (about 1 in 256), not a usable value.
    if (metaVersion >= 24) {
        if (plain.length < 32 || !plain.subarray(0, 32).equals(createHash("sha256").update(host).digest())) {
            throw new Error("wrong cookie key (domain hash mismatch)");
        }
        plain = plain.subarray(32);
    }
    return { value: plain.toString("utf8"), method };
}

/**
 * Chrome's expires_utc (microseconds since 1601-01-01, as text) to ISO, or undefined.
 */
function chromeTimeToIso(v: string | number | null | undefined): string | undefined {
    if (v === null || v === undefined) return undefined;
    let micros;
    try {
        micros = BigInt(String(v));
    } catch {
        return undefined;
    }
    if (micros <= 0n) return undefined;
    const ms = Number(micros / 1000n) - 11644473600000;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/**
 * Browser major version, for a user agent like the browser's own (reduced UA: "<major>.0.0.0").
 */
function browserMajor(dataDir: string): string {
    try {
        const v = readFileSync(join(dataDir, "Last Version"), "utf-8").trim();
        const m = v.match(/^(\d+)\./);
        if (m) return m[1];
    } catch {
        // older builds have no "Last Version"
    }
    try {
        const state = JSON.parse(readFileSync(join(dataDir, "Local State"), "utf-8"));
        const v = state?.user_experience_metrics?.stability?.stats_version || "";
        const m = String(v).match(/^(\d+)\./);
        if (m) return m[1];
    } catch {
        // ignore
    }
    return "140";
}

/**
 * The user agent the browser sends (UA reduction keeps only the major version).
 */
export function browserUserAgent(browser: BrowserName, platform: SupportedPlatform | string, major: string): string {
    const os =
        platform === "win32"
            ? "Windows NT 10.0; Win64; x64"
            : platform === "darwin"
              ? "Macintosh; Intel Mac OS X 10_15_7"
              : "X11; Linux x86_64";
    const base = `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
    return browser === "edge" ? `${base} Edg/${major}.0.0.0` : base;
}

/**
 * Whether this OS can read the browser session from disk at all (before trying).
 */
export function directReadSupport(deps: BrowserSessionDeps = {}): { supported: boolean; note: string } {
    const { platform } = sys(deps);
    if (platform === "linux")
        return {
            supported: true,
            note: "Linux: cookies decrypted with the keyring password (libsecret/KWallet) or the basic store key",
        };
    if (platform === "darwin")
        return {
            supported: true,
            note: "macOS: cookies decrypted with the Keychain 'Safe Storage' password (macOS may ask once)",
        };
    if (platform === "win32") {
        return {
            supported: true,
            note: "Windows: only v10 cookies (DPAPI) can be read; Chrome 127+ uses app-bound v20 cookies and locks the file, which needs the extension",
        };
    }
    return { supported: false, note: `${platform}: no known way to read the browser's cookies` };
}

/**
 * The zalo.me rows of a profile that hold the session cookie, without decrypting anything.
 */
async function zaloRows(
    profileDir: string,
    deps: BrowserSessionDeps,
): Promise<{ file: string; rows: CookieRow[] } | null> {
    const file = cookieFileOf(profileDir);
    if (!file) return null;
    const rows = await (deps.readCookieRows ? deps.readCookieRows(file) : readCookieRowsSqlite(file, deps.scratchDir));
    return { file, rows };
}

/**
 * Read the Zalo Web session of a browser profile.
 */
export async function readBrowserSession(
    opts: { browser?: BrowserName | "auto"; profile?: string | "auto" } = {},
    deps: BrowserSessionDeps = {},
): Promise<BrowserSessionResult> {
    const s = sys(deps);
    const support = directReadSupport(deps);
    if (!support.supported) {
        return {
            ok: false,
            reason: "unsupported-os",
            needsExtension: true,
            message: `${support.note}. ${EXTENSION_STEPS}`,
        };
    }
    const browsers: string[] = !opts.browser || opts.browser === "auto" ? BROWSER_NAMES : [opts.browser];
    let lastFail: BrowserSessionFail | null = null;
    const candidates: Array<{
        browser: BrowserName;
        profile: string;
        dataDir: string;
        file: string;
        rows: CookieRow[];
        mtime: number;
    }> = [];
    for (const name of browsers) {
        if (!isBrowserName(name)) {
            return {
                ok: false,
                reason: "no-browser",
                needsExtension: false,
                message: `Unknown browser "${name}"; use one of ${BROWSER_NAMES.join(", ")}`,
            };
        }
        const browser = name;
        const dataDir = userDataDir(browser, deps);
        if (!dataDir || !existsSync(dataDir)) continue;
        const profiles = !opts.profile || opts.profile === "auto" ? listProfiles(dataDir) : [opts.profile];
        for (const profile of profiles) {
            const profileDir = join(dataDir, profile);
            if (!existsSync(profileDir)) {
                lastFail = {
                    ok: false,
                    reason: "no-profile",
                    needsExtension: false,
                    browser,
                    profile,
                    message: `Profile "${profile}" not found in ${dataDir}`,
                };
                continue;
            }
            let found;
            try {
                found = await zaloRows(profileDir, deps);
            } catch (e) {
                const err = e as { code?: unknown; message?: string } | null | undefined;
                if (err?.code === "SQLITE_UNAVAILABLE") {
                    return {
                        ok: false,
                        reason: "sqlite-unavailable",
                        needsExtension: true,
                        browser,
                        profile,
                        message: `${err.message}. Upgrade Node.js, or: ${EXTENSION_STEPS}`,
                    };
                }
                if (s.platform === "win32" && /EBUSY|locked|EPERM/i.test(String(err?.code || err?.message))) {
                    lastFail = {
                        ok: false,
                        reason: "locked",
                        needsExtension: true,
                        browser,
                        profile,
                        message: `The running browser locks its cookie file on Windows. ${EXTENSION_STEPS}`,
                    };
                    continue;
                }
                lastFail = {
                    ok: false,
                    reason: "error",
                    needsExtension: false,
                    browser,
                    profile,
                    message: `Cannot read cookies of ${browser}/${profile}: ${err?.message}`,
                };
                continue;
            }
            if (!found) continue;
            const hasSession = found.rows.some(
                (r) => r.name === SESSION_COOKIE && String(r.host_key).endsWith("zalo.me"),
            );
            if (!hasSession) {
                if (!lastFail) {
                    lastFail = {
                        ok: false,
                        reason: "not-signed-in",
                        needsExtension: false,
                        browser,
                        profile,
                        message: `No Zalo Web session in ${browser}/${profile}: open https://chat.zalo.me there and sign in`,
                    };
                }
                continue;
            }
            candidates.push({
                browser,
                profile,
                dataDir,
                file: found.file,
                rows: found.rows,
                mtime: statSync(found.file).mtimeMs,
            });
        }
    }
    if (candidates.length === 0) {
        return (
            lastFail || {
                ok: false,
                reason: "no-browser",
                needsExtension: false,
                message: `No Chromium-family browser profile found (${browsers.join(", ")}). Sign in at https://chat.zalo.me in Chrome, or log in by QR: javis-zalo login`,
            }
        );
    }
    // Several signed-in profiles: the one whose cookies changed last is the one in use.
    candidates.sort((a, b) => b.mtime - a.mtime);
    const pick = candidates[0];
    return decodeProfile(pick, s, deps);
}

/**
 * Decrypt the picked profile's cookies and read its device id.
 */
async function decodeProfile(
    pick: { browser: BrowserName; profile: string; dataDir: string; file: string; rows: CookieRow[] },
    s: ReturnType<typeof sys>,
    deps: BrowserSessionDeps,
): Promise<BrowserSessionResult> {
    const { browser, profile, dataDir, file, rows } = pick;
    const cacheId = `${s.platform}:${browser}:${dataDir}`;
    const keyFor = (prefix: string) => {
        const id = `${cacheId}:${prefix}`;
        const hit = keyCache.get(id);
        if (hit) return hit;
        let k: { key: Buffer; method: KeyMethod };
        if (s.platform === "win32") k = { key: windowsMasterKey(dataDir, s), method: "dpapi" };
        else if (s.platform === "darwin") {
            const [service, account] = BROWSERS[browser].keychain;
            const pw = s
                .exec("security", ["find-generic-password", "-w", "-s", service, "-a", account])
                .replace(/\n$/, "");
            k = { key: cbcKey(pw, 1003), method: "keychain" };
        } else if (prefix === "v10") k = { key: cbcKey("peanuts", 1), method: "basic" };
        else {
            const pw = linuxKeyringPassword(browser, s);
            k = pw ? { key: cbcKey(pw.password, 1), method: pw.method } : { key: cbcKey("", 1), method: "basic" };
        }
        keyCache.set(id, k);
        return k;
    };

    const jar: JarCookie[] = [];
    let method: KeyMethod = "plain";
    let sessionExpires = null;
    for (const r of rows) {
        const enc = Buffer.from(r.encrypted_value || []);
        let value = r.value || "";
        if (enc.length) {
            try {
                const d = decryptValue(enc, r.host_key, Number(r.meta_version || 0), keyFor, s.platform);
                value = d.value;
                method = d.method;
            } catch (e) {
                const err = e as { code?: unknown; message?: string } | null | undefined;
                if (err?.code === "APP_BOUND") {
                    return {
                        ok: false,
                        reason: "app-bound",
                        needsExtension: true,
                        browser,
                        profile,
                        message: `${browser} on Windows protects cookies with app-bound encryption (v20); only the browser can read them. ${EXTENSION_STEPS}`,
                    };
                }
                if (r.name !== SESSION_COOKIE) continue; // an unreadable analytics cookie does not matter
                keyCache.delete(`${cacheId}:${enc.subarray(0, 3).toString("latin1")}`);
                const where =
                    s.platform === "darwin"
                        ? "the Keychain (allow access when macOS asks)"
                        : "the keyring (unlock it, or check `secret-tool lookup application " +
                          BROWSERS[browser].secretApp +
                          "`)";
                return {
                    ok: false,
                    reason: "keyring",
                    needsExtension: false,
                    browser,
                    profile,
                    message: `Cannot decrypt the Zalo session cookie of ${browser}/${profile} (${err?.message}). The key comes from ${where}. Or: ${EXTENSION_STEPS}`,
                };
            }
        }
        const host = String(r.host_key);
        const expires = chromeTimeToIso(r.expires_utc);
        if (r.name === SESSION_COOKIE) sessionExpires = expires || null;
        jar.push({
            key: r.name,
            value,
            domain: host.replace(/^\./, ""),
            path: r.path || "/",
            hostOnly: !host.startsWith("."),
            secure: !!r.is_secure,
            httpOnly: !!r.is_httponly,
            ...(expires ? { expires } : {}),
        });
    }

    const ls = (
        deps.readZaloLocalStorage || ((dir) => readLocalStorage(dir, ZALO_ORIGIN, ["z_uuid", "sh_z_uuid", "zlang"]))
    )(join(dataDir, profile, "Local Storage", "leveldb"));
    const imei = ls.z_uuid || ls.sh_z_uuid;
    if (!imei) {
        return {
            ok: false,
            reason: "no-device-id",
            needsExtension: false,
            browser,
            profile,
            message: `Zalo Web's device id (z_uuid) is not in ${browser}/${profile}'s Local Storage yet: open https://chat.zalo.me there once`,
        };
    }
    return {
        ok: true,
        creds: {
            imei,
            userAgent: browserUserAgent(browser, s.platform, browserMajor(dataDir)),
            language: ls.zlang || "vi",
            cookie: jar,
        },
        browser,
        profile,
        method,
        meta: { cookies: jar.length, sessionCookie: true, sessionExpires, cookieFile: file },
    };
}

/**
 * Command that opens a URL in the browser profile, detached. Used when the session is dead and
 * Zalo Web must be loaded (or signed into) again.
 */
export function openCommand(
    browser: BrowserName,
    profile: string | null,
    url: string,
    deps: BrowserSessionDeps = {},
): { cmd: string; args: string[] } {
    const { platform, env } = sys(deps);
    const custom = env.ZALO_BROWSER_OPEN_COMMAND;
    const profileArgs = profile ? [`--profile-directory=${profile}`] : [];
    if (custom) {
        const parts = custom.split(" ").filter(Boolean);
        return { cmd: parts[0], args: [...parts.slice(1), url] };
    }
    if (platform === "darwin") {
        const app = { chrome: "Google Chrome", chromium: "Chromium", brave: "Brave Browser", edge: "Microsoft Edge" }[
            browser
        ];
        return { cmd: "open", args: ["-na", app, "--args", ...profileArgs, url] };
    }
    if (platform === "win32") {
        const exe = { chrome: "chrome", chromium: "chromium", brave: "brave", edge: "msedge" }[browser];
        return { cmd: "cmd", args: ["/c", "start", '""', exe, ...profileArgs, url] };
    }
    const bin = { chrome: "google-chrome", chromium: "chromium", brave: "brave-browser", edge: "microsoft-edge" }[
        browser
    ];
    return { cmd: bin, args: [...profileArgs, url] };
}
