/**
 * Keeps one Zalo session alive for as long as Zalo Web still works in the browser.
 *
 * Sources, in the order `auto` tries them at start:
 * - browser: read straight from the browser profile on disk (src/core/browser-session.js);
 * - saved: the credentials saved by the last login (~/.zalo-agent-cli/credentials);
 * - extension: pushed by the companion Chrome extension (src/mcp/browser-sync.js), the only way
 *   where the OS hides the cookies (Windows app-bound encryption).
 *
 * Proactive: every `refreshIntervalMs` the browser store is read again (local, no network); a new
 * session cookie means a new login. Every `probeIntervalMs` one light authenticated call checks the
 * session and `keepAlive` keeps it warm; the cookie jar (which zca-js updates from Set-Cookie) is
 * saved back to disk when it changed.
 *
 * Reactive: a call refused for a dead session (Zalo error 600 "zpw_sek ...", a failed login) runs
 * `recover()`: read the store again, try the saved credentials, then open https://chat.zalo.me in the
 * browser profile and wait until it writes a working session (or the extension pushes one), and the
 * refused call is sent once more (src/core/zalo-client.js). One recovery at a time; parallel callers
 * share it. The browser is opened at most once per `openCooldownMs`.
 */

import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
    EXTENSION_STEPS,
    ZALO_ORIGIN,
    directReadSupport,
    openCommand,
    readBrowserSession,
    desktopEnv,
} from "./browser-session.ts";
import { extractCredentials, getApi, isLoggedIn, isSessionError, loginWithCredentials } from "./zalo-client.ts";
import { loadCredentials, saveCredentials, type LooseCredentials } from "./credentials.ts";
import type { API } from "zca-js";
import { addAccount, getActive, setActive } from "./accounts.ts";

import type { BrowserName } from "./browser-session.ts";
import type { BrowserSessionResult } from "./browser-session.ts";
import type { JarCookie } from "./browser-session.ts";

export type SessionSourceOption = "auto" | "browser" | "extension" | "saved";
export type SessionOrigin = "browser" | "extension" | "saved" | "external";

export interface SessionManagerDeps {
    readBrowser?: (opts: { browser?: BrowserName | "auto"; profile?: string }) => Promise<BrowserSessionResult>;
    login?: (creds: LooseCredentials, proxy: string | null) => Promise<{ api: API; ownId: string | null }>;
    currentApi?: () => API | null;
    persist?: (ownId: string, creds: LooseCredentials, name: string, proxy: string | null) => void;
    loadSaved?: () => { ownId: string; creds: LooseCredentials; proxy: string | null } | null;
    currentCredentials?: () => LooseCredentials | null;
    launch?: (cmd: string, args: string[]) => void;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    probeCall?: (api: API) => Promise<{ name?: string } | void>;
    keepAlive?: (api: API) => Promise<unknown>;
    env?: Record<string, string | undefined>;
    platform?: string;
}

export interface SessionManagerOptions {
    source?: SessionSourceOption;
    browser?: BrowserName | "auto";
    profile?: string;
    openBrowser?: boolean;
    reloginOnChange?: boolean;
    refreshIntervalMs?: number;
    probeIntervalMs?: number;
    recoverTimeoutMs?: number;
    recoverPollMs?: number;
    openCooldownMs?: number;
    minPushReloginMs?: number;
    proxy?: string | null;
    log?: (line: string) => void;
    deps?: SessionManagerDeps;
}

export interface RecoveryStep {
    step: string;
    ok: boolean;
    detail: string;
}

export interface RecoveryResult {
    ok: boolean;
    steps: RecoveryStep[];
    message: string;
}

export interface SessionStatus {
    loggedIn: boolean;
    ownId: string | null;
    name: string | null;
    sourceOption: SessionSourceOption;
    origin: SessionOrigin | null;
    browser: { browser: string | null; profile: string | null; method: string | null };
    directRead: {
        supported: boolean;
        note: string;
        lastResult: { ok: boolean; reason?: string; message?: string; sessionExpires?: string | null } | null;
    };
    extensionNeeded: boolean;
    extension: { lastPushAt: string | null; pushes: number };
    loginAt: string | null;
    lastProbe: { at: string | null; ok: boolean | null; error: string | null };
    lastRefresh: { at: string | null; changed: boolean | null; error: string | null };
    lastRecovery: { at: string | null; ok: boolean | null; message: string | null } | null;
    recovering: boolean;
    lastBrowserOpen: { at: string | null; command: string | null };
    settings: { refreshIntervalMs: number; probeIntervalMs: number; openBrowser: boolean; recoverTimeoutMs: number };
}

/** Cookies whose change means a different session (analytics cookies change all the time). */
const SESSION_KEYS = new Set(["zpw_sek", "zpsid", "zpdid"]);

/**
 * Cookie list of a credentials object (array, or tough-cookie jar JSON `{cookies: [...]}`).
 */
export function cookieList(creds: LooseCredentials | null | undefined): JarCookie[] {
    const c = creds?.cookie;
    if (Array.isArray(c)) return c as JarCookie[];
    const jar = c && typeof c === "object" ? (c as { cookies?: unknown }).cookies : undefined;
    if (Array.isArray(jar)) return jar as JarCookie[];
    return [];
}

/**
 * Hash of what identifies a session: device id, user agent and the session cookies. Never the values
 * themselves, so it can sit in memory and logs.
 */
export function sessionKey(creds: LooseCredentials | null | undefined): string | null {
    if (!creds?.imei) return null;
    const parts = cookieList(creds)
        .filter((c) => SESSION_KEYS.has(c.key))
        .map((c) => `${c.domain}|${c.key}=${c.value}`)
        .sort();
    if (parts.length === 0) return null;
    return createHash("sha256")
        .update(`${creds.imei}\n${creds.userAgent}\n${parts.join("\n")}`)
        .digest("hex")
        .slice(0, 16);
}

/**
 * Hash of the whole jar, to save it back only when Set-Cookie changed something.
 */
function jarKey(creds: LooseCredentials | null | undefined): string {
    const parts = cookieList(creds)
        .map((c) => `${c.domain}|${c.key}=${c.value}|${c.expires || ""}`)
        .sort();
    return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16);
}

const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);

const msgOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

const defaultDeps: Required<SessionManagerDeps> = {
    readBrowser: (opts) => readBrowserSession(opts),
    login: (creds, proxy) => loginWithCredentials(creds, proxy),
    currentApi: () => (isLoggedIn() ? getApi({ raw: true }) : null),
    persist: (ownId, creds, name, proxy) => {
        saveCredentials(ownId, creds);
        addAccount(ownId, name || ownId, proxy);
        setActive(ownId);
    },
    loadSaved: () => {
        const active = getActive();
        if (!active) return null;
        const creds = loadCredentials(active.ownId);
        return creds ? { ownId: active.ownId, creds, proxy: active.proxy || null } : null;
    },
    currentCredentials: () => {
        try {
            return extractCredentials();
        } catch {
            return null;
        }
    },
    launch: (cmd, args) => {
        const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true, env: desktopEnv() });
        child.on("error", () => {});
        child.unref();
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    probeCall: async (api) => {
        const info = await api.fetchAccountInfo();
        return { name: info?.profile?.displayName || "" };
    },
    keepAlive: (api) => api.keepAlive(),
    env: process.env,
    platform: process.platform,
};

export class SessionManager extends EventEmitter {
    extensionNeeded: boolean;
    /** newest session the extension pushed while a re-login was rate limited */
    pendingPush: LooseCredentials | null = null;
    timers: ReturnType<typeof setInterval>[];
    loginChain: Promise<unknown> | null;
    recovering: Promise<RecoveryResult> | null;
    ext: { lastPushAt: number | null; pushes: number };
    lastOpen: { at: number | null; command: string | null };
    lastRecovery: SessionStatus["lastRecovery"];
    lastRefresh: SessionStatus["lastRefresh"];
    lastProbe: SessionStatus["lastProbe"];
    loginAt: number | null;
    lastRead: SessionStatus["directRead"]["lastResult"];
    browserInfo: { browser: string | null; profile: string | null; method: string | null };
    savedJarKey: string | null;
    currentKey: string | null;
    name: string | null;
    ownId: string | null;
    origin: SessionOrigin | null;
    deps: Required<SessionManagerDeps>;
    log: (line: string) => void;
    proxy: string | null;
    minPushReloginMs: number;
    openCooldownMs: number;
    recoverPollMs: number;
    recoverTimeoutMs: number;
    probeIntervalMs: number;
    refreshIntervalMs: number;
    reloginOnChange: boolean;
    openBrowser: boolean;
    profileOpt: string;
    browserOpt: BrowserName | "auto";
    sourceOption: SessionSourceOption;
    constructor(opts: SessionManagerOptions = {}) {
        super();
        this.sourceOption = opts.source || "auto";
        this.browserOpt = opts.browser || "auto";
        this.profileOpt = opts.profile || "auto";
        this.openBrowser = opts.openBrowser !== false;
        this.reloginOnChange = opts.reloginOnChange !== false;
        this.refreshIntervalMs = opts.refreshIntervalMs ?? 10 * 60 * 1000;
        this.probeIntervalMs = opts.probeIntervalMs ?? 5 * 60 * 1000;
        this.recoverTimeoutMs = opts.recoverTimeoutMs ?? 120 * 1000;
        this.recoverPollMs = Math.max(200, opts.recoverPollMs ?? 2000);
        this.openCooldownMs = opts.openCooldownMs ?? 5 * 60 * 1000;
        this.minPushReloginMs = opts.minPushReloginMs ?? 5 * 60 * 1000;
        this.proxy = opts.proxy ?? null;
        this.log = opts.log || ((line) => console.error(line));
        this.deps = { ...defaultDeps, ...(opts.deps || {}) };

        this.origin = null;
        this.ownId = null;
        this.name = null;
        this.currentKey = null;
        this.savedJarKey = null;
        this.browserInfo = { browser: null, profile: null, method: null };
        this.lastRead = null;
        this.loginAt = null;
        this.lastProbe = { at: null, ok: null, error: null };
        this.lastRefresh = { at: null, changed: null, error: null };
        this.lastRecovery = null;
        this.lastOpen = { at: null, command: null };
        this.ext = { lastPushAt: null, pushes: 0 };
        this.recovering = null;
        this.loginChain = null;
        this.timers = [];
        this.extensionNeeded = false;
    }

    /** @returns the browser store is a source this manager may read */
    get readsBrowser(): boolean {
        return this.sourceOption === "auto" || this.sourceOption === "browser";
    }

    /**
     * Read the browser store (no network). Records the outcome for diagnostics.
     */
    async readBrowser(): Promise<BrowserSessionResult> {
        let r: BrowserSessionResult;
        try {
            r = await this.deps.readBrowser({ browser: this.browserOpt, profile: this.profileOpt });
        } catch (e) {
            r = { ok: false, reason: "error", needsExtension: false, message: msgOf(e) };
        }
        if (r.ok) {
            this.lastRead = { ok: true, sessionExpires: r.meta?.sessionExpires ?? null };
            this.browserInfo = { browser: r.browser, profile: r.profile, method: r.method };
            this.extensionNeeded = false;
        } else {
            this.lastRead = { ok: false, reason: r.reason, message: r.message };
            if (r.needsExtension) this.extensionNeeded = true;
            if (r.browser)
                this.browserInfo = {
                    ...this.browserInfo,
                    browser: r.browser,
                    profile: r.profile || this.browserInfo.profile,
                };
        }
        return r;
    }

    /**
     * Log in with credentials and make them the session in use. Logins never overlap.
     */
    async loginWith(
        creds: LooseCredentials,
        origin: SessionOrigin,
        proxy: string | null = this.proxy,
    ): Promise<{ ok: boolean; ownId?: string | null; error?: string }> {
        const run = async () => {
            try {
                const { ownId } = await this.deps.login(creds, proxy);
                this.ownId = ownId || this.ownId;
                this.origin = origin;
                this.currentKey = sessionKey(creds);
                this.loginAt = this.deps.now();
                let name = this.name || "";
                try {
                    const api = this.deps.currentApi();
                    const p = api ? await this.deps.probeCall(api) : null;
                    if (p && p.name) name = p.name;
                    this.lastProbe = { at: iso(this.deps.now()), ok: true, error: null };
                } catch (e) {
                    this.lastProbe = { at: iso(this.deps.now()), ok: false, error: msgOf(e) };
                }
                this.name = name || null;
                this.saveJar(true);
                this.log(
                    `[session] Logged in from ${origin}${this.browserInfo.browser && origin === "browser" ? ` (${this.browserInfo.browser}/${this.browserInfo.profile})` : ""} as ${this.name || this.ownId}`,
                );
                this.emit("session", { ownId: this.ownId, origin });
                return { ok: true, ownId: this.ownId };
            } catch (e) {
                return { ok: false, error: msgOf(e) };
            }
        };
        const prev = this.loginChain || Promise.resolve();
        const next = prev.then(run, run);
        this.loginChain = next.catch(() => {});
        return next;
    }

    /**
     * Save the jar of the session in use when it changed (or always with `force`).
     */
    saveJar(force: boolean = false) {
        if (!this.ownId) return;
        const creds = this.deps.currentCredentials();
        if (!creds) return;
        const k = jarKey(creds);
        if (!force && k === this.savedJarKey) return;
        try {
            this.deps.persist(this.ownId, creds, this.name || "", this.proxy);
            this.savedJarKey = k;
        } catch (e) {
            this.log(`[session] Could not save credentials: ${msgOf(e)}`);
        }
    }

    /**
     * First session: browser store, then saved credentials, then wait for the extension.
     */
    async start(): Promise<SessionStatus> {
        if (this.readsBrowser) {
            const r = await this.readBrowser();
            if (r.ok) {
                const res = await this.loginWith(r.creds, "browser");
                if (res.ok) return this.status();
                this.log(`[session] Browser session refused: ${res.error}`);
            } else if (this.sourceOption === "browser" || r.needsExtension) {
                this.log(`[session] ${r.message}`);
            }
        }
        if (this.sourceOption !== "extension") {
            const saved = this.deps.loadSaved();
            if (saved) {
                if (saved.proxy && !this.proxy) this.proxy = saved.proxy;
                const res = await this.loginWith(saved.creds, "saved", saved.proxy);
                if (res.ok) return this.status();
                this.log(`[session] Saved credentials refused: ${res.error}`);
            }
        }
        if (this.sourceOption === "extension" || this.extensionNeeded) {
            this.log(`[session] Waiting for the browser extension to push the Zalo Web session. ${EXTENSION_STEPS}`);
        } else {
            this.log("[session] Not logged in. Sign in at https://chat.zalo.me in Chrome, or run: javis-zalo login");
        }
        return this.status();
    }

    /**
     * A session someone else put in place (QR login, `login --credentials`), adopted for refresh.
     */
    adoptExternal(ownId: string | null) {
        this.ownId = ownId;
        this.origin = "external";
        this.loginAt = this.deps.now();
        this.currentKey = sessionKey(this.deps.currentCredentials());
    }

    /**
     * Session pushed by the extension.
     */
    async acceptPushed(
        creds: LooseCredentials,
    ): Promise<{ changed: boolean; deferred?: boolean; ownId?: string | null; error?: string }> {
        this.ext.lastPushAt = this.deps.now();
        this.ext.pushes++;
        const key = sessionKey(creds);
        const working = this.deps.currentApi() !== null && this.lastProbe.ok !== false;
        if (key && key === this.currentKey && working) return { changed: false };
        // A working session is not swapped more often than minPushReloginMs (the browser rotates cookies).
        if (
            working &&
            this.loginAt &&
            this.deps.now() - this.loginAt < this.minPushReloginMs &&
            this.origin === "extension"
        ) {
            this.pendingPush = creds;
            return { changed: true, deferred: true };
        }
        const res = await this.loginWith(creds, "extension");
        if (!res.ok) return { changed: false, error: res.error };
        this.pendingPush = null;
        return { changed: true, ownId: res.ownId };
    }

    /**
     * Read the browser store again; log in when its session differs from the one in use.
     * @param opts - force: log in even if the session looks the same
     */
    async refresh({ force = false }: { force?: boolean } = {}): Promise<{ changed: boolean; error?: string }> {
        const at = iso(this.deps.now());
        if (this.pendingPush && (force || !this.loginAt || this.deps.now() - this.loginAt >= this.minPushReloginMs)) {
            const creds = this.pendingPush;
            this.pendingPush = null;
            const res = await this.loginWith(creds, "extension");
            this.lastRefresh = { at, changed: res.ok, error: res.ok ? null : res.error || null };
            return { changed: res.ok, ...(res.ok ? {} : { error: res.error }) };
        }
        if (!this.readsBrowser) {
            this.saveJar();
            this.lastRefresh = { at, changed: false, error: null };
            return { changed: false };
        }
        const r = await this.readBrowser();
        if (!r.ok) {
            this.saveJar();
            this.lastRefresh = { at, changed: false, error: r.message };
            return { changed: false, error: r.message };
        }
        const key = sessionKey(r.creds);
        const same = key !== null && key === this.currentKey && this.deps.currentApi() !== null;
        if (same && !force) {
            this.saveJar();
            this.lastRefresh = { at, changed: false, error: null };
            return { changed: false };
        }
        if (!force && !this.reloginOnChange && this.deps.currentApi() !== null) {
            this.lastRefresh = { at, changed: false, error: null };
            return { changed: false };
        }
        const res = await this.loginWith(r.creds, "browser");
        this.lastRefresh = { at, changed: res.ok, error: res.ok ? null : res.error || null };
        return res.ok ? { changed: true } : { changed: false, error: res.error };
    }

    /**
     * One light authenticated call (plus keepAlive). Never opens the browser.
     */
    async probe(): Promise<{ ok: boolean; sessionDead?: boolean; error?: string }> {
        const at = iso(this.deps.now());
        const api = this.deps.currentApi();
        if (!api) {
            this.lastProbe = { at, ok: false, error: "not logged in" };
            return { ok: false, sessionDead: true, error: "not logged in" };
        }
        try {
            const p = await this.deps.probeCall(api);
            if (p && p.name) this.name = p.name;
            this.lastProbe = { at, ok: true, error: null };
            try {
                await this.deps.keepAlive(api);
            } catch {
                // keepAlive is best effort
            }
            this.saveJar();
            return { ok: true };
        } catch (e) {
            const dead = isSessionError(e);
            this.lastProbe = { at, ok: false, error: msgOf(e) };
            return { ok: false, sessionDead: dead, error: msgOf(e) };
        }
    }

    /**
     * Bring a dead session back. Single flight: concurrent callers share one run.
     * @param cause - the error that triggered it (for the log)
     */
    recover(cause: unknown, opts: { openBrowser?: boolean } = {}): Promise<RecoveryResult> {
        if (this.recovering) return this.recovering;
        this.recovering = this._recover(cause, opts).finally(() => {
            this.recovering = null;
        });
        return this.recovering;
    }

    async _recover(cause: unknown, opts: { openBrowser?: boolean }): Promise<RecoveryResult> {
        const steps: RecoveryStep[] = [];
        const deadKey = this.currentKey;
        const startedAt = this.deps.now();
        if (cause) this.log(`[session] Session refused (${msgOf(cause)}); recovering...`);

        const works = async (): Promise<boolean> => (await this.probe()).ok;

        /** @param ok @param message */
        const finish = (ok: boolean, message: string) => {
            this.lastRecovery = { at: iso(this.deps.now()), ok, message };
            this.log(`[session] Recovery ${ok ? "succeeded" : "failed"}: ${message}`);
            this.emit("recovery", { ok, steps });
            return { ok, steps, message };
        };

        /** session keys already logged in with during this run */
        const tried = new Set();

        // 1. The browser may already hold a newer session (Zalo Web renewed it). Even the same session
        //    gets one fresh login: a refusal can come from stale login state, not a dead cookie.
        if (this.readsBrowser) {
            const r = await this.readBrowser();
            if (r.ok) {
                const key = sessionKey(r.creds);
                const same = key === deadKey;
                tried.add(key);
                const res = await this.loginWith(r.creds, "browser");
                const ok = res.ok && (await works());
                steps.push({
                    step: "browser-store",
                    ok,
                    detail: ok
                        ? same
                            ? "logged in again with the browser's session"
                            : "new session read from the browser"
                        : `${same ? "the browser holds the same session and it" : "the browser's session"} was refused: ${res.error || this.lastProbe.error}`,
                });
                if (ok)
                    return finish(
                        true,
                        same
                            ? "logged in again with the browser's session"
                            : "logged in with the newer session the browser holds",
                    );
            } else {
                steps.push({ step: "browser-store", ok: false, detail: r.message });
            }
        }

        // 2. Saved credentials, unless that session was just tried.
        if (this.sourceOption !== "extension") {
            const saved = this.deps.loadSaved();
            const key = saved ? sessionKey(saved.creds) : null;
            if (saved && !tried.has(key)) {
                tried.add(key);
                const res = await this.loginWith(saved.creds, "saved", saved.proxy);
                const ok = res.ok && (await works());
                steps.push({
                    step: "saved",
                    ok,
                    detail: ok
                        ? "saved credentials work"
                        : `saved credentials refused: ${res.error || this.lastProbe.error}`,
                });
                if (ok) return finish(true, "logged in again with the saved credentials");
            }
        }

        // 3. Open Zalo Web so the browser renews the session (or the user signs in), then wait.
        const mayOpen =
            (opts.openBrowser ?? this.openBrowser) &&
            (this.readsBrowser || this.extensionNeeded || this.sourceOption === "extension");
        if (mayOpen) {
            const now = this.deps.now();
            const browser = (this.browserInfo.browser ||
                (this.browserOpt !== "auto" ? this.browserOpt : "chrome")) as BrowserName;
            const profile = this.browserInfo.profile || (this.profileOpt !== "auto" ? this.profileOpt : null);
            if (!this.lastOpen.at || now - this.lastOpen.at >= this.openCooldownMs) {
                const { cmd, args } = openCommand(browser, profile, ZALO_ORIGIN, {
                    env: this.deps.env,
                    platform: this.deps.platform,
                });
                try {
                    this.deps.launch(cmd, args);
                    this.lastOpen = { at: now, command: [cmd, ...args].join(" ") };
                    steps.push({
                        step: "open-browser",
                        ok: true,
                        detail: `opened ${ZALO_ORIGIN} with: ${this.lastOpen.command}`,
                    });
                } catch (e) {
                    steps.push({ step: "open-browser", ok: false, detail: `could not open the browser: ${msgOf(e)}` });
                }
            } else {
                steps.push({
                    step: "open-browser",
                    ok: true,
                    detail: `opened ${Math.round((now - this.lastOpen.at) / 1000)}s ago; only waiting`,
                });
            }
            const deadline = this.deps.now() + this.recoverTimeoutMs;
            while (this.deps.now() < deadline) {
                await this.deps.sleep(this.recoverPollMs);
                // The extension may have pushed (and logged in) meanwhile.
                if (this.loginAt && this.loginAt > startedAt && this.currentKey !== deadKey && (await works())) {
                    steps.push({ step: "wait", ok: true, detail: `new session from ${this.origin}` });
                    return finish(true, `the browser renewed the session (${this.origin})`);
                }
                if (!this.readsBrowser) continue;
                const r = await this.readBrowser();
                if (!r.ok || sessionKey(r.creds) === deadKey) continue;
                const res = await this.loginWith(r.creds, "browser");
                if (res.ok && (await works())) {
                    steps.push({ step: "wait", ok: true, detail: "the browser wrote a new session" });
                    return finish(true, "the browser renewed the session");
                }
            }
            steps.push({
                step: "wait",
                ok: false,
                detail: `no working session within ${Math.round(this.recoverTimeoutMs / 1000)}s`,
            });
        }

        const fix =
            this.extensionNeeded || this.sourceOption === "extension"
                ? `Open https://chat.zalo.me in the browser with the session-sync extension and sign in. ${EXTENSION_STEPS}`
                : `Open https://chat.zalo.me in ${this.browserInfo.browser || "Chrome"}${this.browserInfo.profile ? ` (profile ${this.browserInfo.profile})` : ""} and sign in (scan the QR with the Zalo app); the server picks the new session up by itself.`;
        return finish(false, `${steps.map((s) => `${s.step}: ${s.detail}`).join("; ")}. ${fix}`);
    }

    /**
     * Start the periodic refresh and probe. Timers do not keep the process alive.
     */
    startTimers() {
        this.stopTimers();
        if (this.refreshIntervalMs > 0) {
            const t = setInterval(() => {
                if (this.recovering) return;
                this.refresh().catch((e) => this.log(`[session] Refresh failed: ${msgOf(e)}`));
            }, this.refreshIntervalMs);
            t.unref?.();
            this.timers.push(t);
        }
        if (this.probeIntervalMs > 0) {
            const t = setInterval(async () => {
                if (this.recovering) return;
                const p = await this.probe();
                if (!p.ok && p.sessionDead) await this.recover(new Error(p.error || "session check failed"));
            }, this.probeIntervalMs);
            t.unref?.();
            this.timers.push(t);
        }
    }

    stopTimers() {
        for (const t of this.timers) clearInterval(t);
        this.timers = [];
    }

    status(): SessionStatus {
        const support = directReadSupport();
        return {
            loggedIn: this.deps.currentApi() !== null,
            ownId: this.ownId,
            name: this.name,
            sourceOption: this.sourceOption,
            origin: this.origin,
            browser: { ...this.browserInfo },
            directRead: { supported: support.supported, note: support.note, lastResult: this.lastRead },
            extensionNeeded: this.extensionNeeded || this.sourceOption === "extension",
            extension: { lastPushAt: iso(this.ext.lastPushAt), pushes: this.ext.pushes },
            loginAt: iso(this.loginAt),
            lastProbe: { ...this.lastProbe },
            lastRefresh: { ...this.lastRefresh },
            lastRecovery: this.lastRecovery ? { ...this.lastRecovery } : null,
            recovering: this.recovering !== null,
            lastBrowserOpen: { at: iso(this.lastOpen.at), command: this.lastOpen.command },
            settings: {
                refreshIntervalMs: this.refreshIntervalMs,
                probeIntervalMs: this.probeIntervalMs,
                openBrowser: this.openBrowser,
                recoverTimeoutMs: this.recoverTimeoutMs,
            },
        };
    }
}
