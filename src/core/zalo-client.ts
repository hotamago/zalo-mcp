/**
 * Zalo client wrapper — direct zca-js API calls with proxy support.
 * Manages a single Zalo instance per process. Swap on account switch.
 */

import fs from "fs";
import {
    Zalo,
    LoginQRCallbackEventType,
    type API,
    type Credentials,
    type LoginQRCallbackEvent,
    type Options,
} from "zca-js";
import { HttpsProxyAgent } from "https-proxy-agent";
import { ProxyAgent } from "undici";
import { getActive } from "./accounts.ts";
import { loadCredentials, type LooseCredentials } from "./credentials.ts";
import { info } from "../utils/output.ts";
import type { BrowserSessionResult } from "./browser-session.ts";

/**
 * Read image dimensions from file header bytes (PNG, JPEG, GIF).
 * Returns { width, height, size } or null on failure.
 */
async function readImageMetadata(filePath: string) {
    const stat = await fs.promises.stat(filePath);
    const buf = Buffer.alloc(32);
    const fh = await fs.promises.open(filePath, "r");
    try {
        await fh.read(buf, 0, 32, 0);
    } finally {
        await fh.close();
    }

    let width = 0;
    let height = 0;

    // PNG: bytes 0-3 = 0x89504E47, width at 16, height at 20 (big-endian)
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
        width = buf.readUInt32BE(16);
        height = buf.readUInt32BE(20);
    }
    // GIF: "GIF87a" or "GIF89a", width at 6, height at 8 (little-endian)
    else if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
        width = buf.readUInt16LE(6);
        height = buf.readUInt16LE(8);
    }
    // JPEG: 0xFFD8 — scan segments via file handle to avoid loading entire file
    else if (buf[0] === 0xff && buf[1] === 0xd8) {
        const jfh = await fs.promises.open(filePath, "r");
        try {
            const seg = Buffer.alloc(9); // enough for marker(2) + length(2) + precision(1) + h(2) + w(2)
            let pos = 2; // skip SOI
            while (pos < stat.size - 9) {
                const { bytesRead } = await jfh.read(seg, 0, 4, pos);
                if (bytesRead < 4 || seg[0] !== 0xff) break;
                const marker = seg[1];
                if (
                    (marker >= 0xc0 && marker <= 0xc3) ||
                    (marker >= 0xc5 && marker <= 0xc7) ||
                    (marker >= 0xc9 && marker <= 0xcb) ||
                    (marker >= 0xcd && marker <= 0xcf)
                ) {
                    // Read 5 more bytes: segment length(2) + precision(1) + height(2) + width(2)
                    await jfh.read(seg, 0, 7, pos + 2);
                    height = seg.readUInt16BE(3);
                    width = seg.readUInt16BE(5);
                    break;
                }
                const segLen = seg.readUInt16BE(2);
                pos += 2 + segLen;
            }
        } finally {
            await jfh.close();
        }
    }

    if (width === 0 || height === 0) return null;
    return { width, height, size: stat.size };
}

let _api: API | null = null;
let _ownId: string | null = null;

export type { LooseCredentials };

/** What a login returns. */
export interface LoginResult {
    api: API;
    ownId: string | null;
}

/** The account id of a login that worked (zca-js always knows it then); throws if it is missing. */
export function requireOwnId(result: LoginResult): string {
    if (!result.ownId) throw new Error("Zalo did not return the account id");
    return result.ownId;
}

/**
 * Called when a call is refused for a dead session; resolves true once a working session is in
 * place (src/core/session-manager.js `recover`). Null: no automatic recovery (plain CLI commands).
 */
let _recovery: ((err: unknown) => Promise<boolean>) | null = null;

/** one recovering wrapper per API instance, so identity stays stable */
const _wrappers: WeakMap<API, API> = new WeakMap();

/**
 * Whether an error means the session itself is dead (not a refused action): Zalo error 600
 * ("zpw_sek bị thiếu hoặc không đúng"), a failed cookie login, or an HTTP 401.
 */
export function isSessionError(e: unknown): boolean {
    const err = e as { code?: unknown; message?: unknown } | null | undefined;
    if (!err) return false;
    if (err.code === 600 || err.code === "600") return true;
    const m = String(err.message || err);
    return /zpw_sek|Đăng nhập thất bại|status code 401\b|Not logged in/i.test(m);
}

/**
 * Turn on automatic recovery: a call refused for a dead session waits for `fn` and is sent once
 * more on the new session. Only refusals are retried (nothing was applied); a lost reply is not.
 */
export function setSessionRecovery(fn: ((err: unknown) => Promise<boolean>) | null) {
    _recovery = fn;
}

/**
 * Wrap an API instance so its methods recover from a dead session once.
 */
function recovering(api: API): API {
    const hit = _wrappers.get(api);
    if (hit) return hit;
    const proxy = new Proxy(api, {
        get(target, prop, receiver) {
            const value: unknown = Reflect.get(target, prop, receiver);
            if (typeof value !== "function" || prop === "constructor") return value;
            return function (...args: unknown[]) {
                const result: unknown = value.apply(target, args);
                if (!(result instanceof Promise)) return result;
                return result.catch(async (e: unknown) => {
                    if (!_recovery || !isSessionError(e)) throw e;
                    let ok = false;
                    try {
                        ok = await _recovery(e);
                    } catch {
                        ok = false;
                    }
                    const retry: unknown = _api ? Reflect.get(_api, prop) : undefined;
                    if (!ok || typeof retry !== "function") throw e;
                    return retry.apply(_api, args);
                });
            };
        },
    });
    _wrappers.set(api, proxy);
    return proxy;
}

let _statusProvider: (() => unknown) | null = null;

/**
 * Who answers `getSessionStatus()` (the MCP server registers its session report here).
 */
export function setSessionStatusProvider(fn: (() => unknown) | null) {
    _statusProvider = fn;
}

/**
 * Report of the session layer (source, last refresh/probe/recovery, live events, fixes), or null
 * outside the MCP server. Read by zalo_check_connection.
 */
export async function getSessionStatus(): Promise<unknown> {
    return _statusProvider ? await _statusProvider() : null;
}

/**
 * Get the current API instance or throw. With recovery on (MCP server), the instance is wrapped so
 * a call refused for a dead session is retried once after the session is recovered.
 * @param opts - raw: the zca-js instance itself, unwrapped
 */
export function getApi(opts: { raw?: boolean } = {}): API {
    if (!_api) throw new Error("Not logged in. Run: javis-zalo login");
    if (opts.raw || !_recovery) return _api;
    return recovering(_api);
}

/** Get current owner ID. */
export function getOwnId(): string | null {
    return _ownId;
}

/** Check if logged in. */
export function isLoggedIn() {
    return _api !== null;
}

/**
 * Create a proxy-aware fetch that uses undici ProxyAgent dispatcher.
 * Native Node.js fetch ignores the `agent` option — must use `dispatcher`.
 */
function createProxyFetch(proxyUrl: string): typeof fetch {
    const dispatcher = new ProxyAgent(proxyUrl);
    // undici's own Dispatcher type and the one bundled with Node's fetch types are separate declarations.
    return (url, init = {}) => fetch(url, { ...init, dispatcher } as unknown as RequestInit);
}

/** Listener options applied to every Zalo instance created after the call (see setSelfListen). */
let _selfListen = false;

/**
 * Also receive events caused by this account. zca-js drops them by default, which includes a
 * "join" group event when THIS account added someone (the event's sourceId is us). The MCP
 * server turns it on and filters its own messages itself; plain CLI commands keep the default.
 */
export function setSelfListen(on: boolean) {
    _selfListen = !!on;
}

/** Create a Zalo instance with optional proxy. Suppress logs in JSON mode. */
function createZalo(proxyUrl: string | null) {
    const opts: Partial<Options> = {
        // Suppress zca-js internal INFO logs when --json to keep stdout clean
        logging: !process.env.ZALO_JSON_MODE,
        imageMetadataGetter: readImageMetadata,
        selfListen: _selfListen,
    };
    if (proxyUrl) {
        // HttpsProxyAgent for WebSocket (ws lib), ProxyAgent dispatcher for HTTP fetch
        opts.agent = new HttpsProxyAgent(proxyUrl);
        opts.polyfill = createProxyFetch(proxyUrl);
    }
    return new Zalo(opts);
}

/** Set the active API + ownId (used after login). */
function setSession(api: API | null, ownId: string | null) {
    _api = api;
    _ownId = ownId;
}

/**
 * Tests only: put an API instance in place as if a (re-)login had just happened.
 */
export function __setSessionForTests(api: object | null, ownId: string | null = null) {
    setSession(api as API | null, ownId);
}

/** Clear current session. */
export function clearSession() {
    _api = null;
    _ownId = null;
}

/**
 * Accept credentials copied by hand from a logged-in Zalo Web tab:
 * - `cookie` as the raw `Cookie:` request header string ("a=1; b=2") -> cookie array for zca-js
 * - `z_uuid` (the localStorage key Zalo Web keeps it under) as an alias of `imei`
 * Already-normalized credentials pass through unchanged.
 */
export function normalizeBrowserCredentials(creds: LooseCredentials): Credentials {
    if (!creds || typeof creds !== "object") return creds as Credentials;
    const out: LooseCredentials = { ...creds };
    if (!out.imei && out.z_uuid) out.imei = out.z_uuid;
    delete out.z_uuid;
    if (typeof out.cookie === "string") {
        const header = out.cookie.replace(/^cookie:\s*/i, "").trim();
        out.cookie = header
            .split(";")
            .map((part: string) => part.trim())
            .filter(Boolean)
            .map((part: string) => {
                const eq = part.indexOf("=");
                if (eq <= 0) return null;
                // Domain without a leading dot is host-only in tough-cookie; "zalo.me" with hostOnly false
                // makes the jar send it to chat.zalo.me and every API subdomain, as the browser does.
                return {
                    key: part.slice(0, eq).trim(),
                    value: part.slice(eq + 1).trim(),
                    domain: "zalo.me",
                    path: "/",
                    hostOnly: false,
                };
            })
            .filter((c) => c !== null) as Credentials["cookie"];
    }
    return out as Credentials;
}

/**
 * Login with saved credentials + proxy.
 * @param creds - {imei, cookie, userAgent, language?}
 * @returns - {api, ownId}
 */
export async function loginWithCredentials(
    creds: LooseCredentials,
    proxyUrl: string | null = null,
): Promise<LoginResult> {
    const zalo = createZalo(proxyUrl);
    const api = await zalo.login(normalizeBrowserCredentials(creds));
    const ownId = api.getOwnId?.() || null;
    setSession(api, ownId);
    return { api, ownId };
}

/**
 * Login via QR code with optional proxy.
 * @param onQrGenerated - callback(qrData) when QR is ready
 * @returns - {api, ownId}
 */
export async function loginWithQR(
    proxyUrl: string | null = null,
    onQrGenerated: ((event: LoginQRCallbackEvent) => void) | null = null,
): Promise<LoginResult> {
    const zalo = createZalo(proxyUrl);

    const api = await zalo.loginQR(undefined, (event) => {
        if (event.type === LoginQRCallbackEventType.QRCodeGenerated && onQrGenerated) {
            onQrGenerated(event);
        }
    });

    const ownId = api.getOwnId?.() || null;
    setSession(api, ownId);
    return { api, ownId };
}

/**
 * Extract credentials from current session for saving.
 * @returns - {imei, cookie, userAgent, language}
 */
export function extractCredentials(): LooseCredentials & { imei: string } {
    const api = getApi();
    const ctx = api.getContext();
    return {
        imei: ctx.imei,
        cookie: ctx.cookie,
        userAgent: ctx.userAgent,
        language: ctx.language,
    };
}

/** Injectable parts of autoLogin, for tests. */
export interface AutoLoginDeps {
    readBrowser?: () => Promise<BrowserSessionResult>;
    login?: typeof loginWithCredentials;
    save?: (ownId: string, creds: LooseCredentials) => void | Promise<void>;
}

/**
 * Auto-login before CLI commands: the active account's saved credentials, and when they are missing
 * or refused, the Zalo Web session of the browser profile on disk (src/core/browser-session.ts),
 * which is then saved. The browser session is not used when it belongs to a different account than
 * the active one. `ZALO_NO_BROWSER_SESSION=1` turns the browser fallback off.
 * @param jsonMode - suppress output in JSON mode
 * @param deps - injectable parts, for tests
 */
export async function autoLogin(jsonMode: boolean = false, deps: AutoLoginDeps = {}): Promise<void> {
    if (_api) return; // Already logged in
    const login = deps.login || loginWithCredentials;

    const active = getActive();
    const creds = active ? loadCredentials(active.ownId) : null;
    if (active && creds) {
        try {
            await login(creds, active.proxy || null);
            if (!jsonMode) info(`Auto-login: ${active.name || active.ownId}`);
            return;
        } catch {
            // refused: try the browser below
        }
    }

    if (process.env.ZALO_NO_BROWSER_SESSION) return;
    try {
        const read = deps.readBrowser || (async () => (await import("./browser-session.ts")).readBrowserSession({}));
        const r = await read();
        if (!r.ok) return;
        const { ownId } = await login(r.creds, active?.proxy || null);
        if (active && ownId && String(ownId) !== String(active.ownId)) {
            clearSession(); // another account is signed in there: do not switch accounts silently
            return;
        }
        const save =
            deps.save ||
            (async (id, c) => {
                const { saveCredentials } = await import("./credentials.ts");
                const { addAccount } = await import("./accounts.ts");
                saveCredentials(id, c);
                if (!active) addAccount(id, id, null);
            });
        if (ownId) await save(ownId, extractCredentials());
        if (!jsonMode) info(`Auto-login: session of ${r.browser}/${r.profile}`);
    } catch {
        // Silent failure — user can login manually
    }
}
