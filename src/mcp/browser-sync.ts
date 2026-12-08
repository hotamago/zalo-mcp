/**
 * Browser credential sync: the companion Chrome extension (extension/) pushes the Zalo Web session
 * (all zalo.me cookies incl. httpOnly, localStorage z_uuid, the tab's userAgent) to this local
 * endpoint whenever it changes and every 15 minutes. Nothing is copied by hand, and a refreshed
 * session in the browser reaches the MCP server without a restart.
 *
 * Why an extension: Chrome on Windows encrypts cookies app-bound (v20); only Chrome itself can
 * read them, so they cannot be decrypted from disk like on Linux and macOS (src/core/browser-session.js
 * reads those directly; the extension is optional there). The extension also relays the frames of the
 * Zalo Web tab's own connection (POST /zalo/frames, src/mcp/frame-relay.js): that is how the server
 * gets DMs and upload confirmations without opening a second connection, on every OS.
 *
 * Bound to 127.0.0.1 by default (or a private address such as the Tailscale IP, when the browser runs on
 * another machine) and guarded by a random token kept in ~/.zalo-agent-cli/browser-sync-token
 * (0600) and baked into the extension's config.js by `mcp extension --out <folder>`.
 */

import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, saveCredentials } from "../core/credentials.ts";
import { addAccount, setActive } from "../core/accounts.ts";
import { loginWithCredentials, getApi, isLoggedIn } from "../core/zalo-client.ts";
import { errorMessage } from "../utils/errors.ts";
import type { JarCookie, ZaloCredentials } from "../core/browser-session.ts";
import type { RelayBatch } from "./frame-relay.ts";
import type { Server } from "node:http";

/** A cookie as chrome.cookies.getAll returns it. */
export interface ChromeCookie {
    name?: string;
    value?: unknown;
    domain?: string;
    path?: string;
    hostOnly?: boolean;
    secure?: boolean;
    httpOnly?: boolean;
    expirationDate?: number;
}

/** A session the extension posted, as zca-js credentials. */
export type PushedCredentials = ZaloCredentials & { cookie: JarCookie[] };

export const DEFAULT_SYNC_PORT = 18930;
export const TOKEN_PATH = join(CONFIG_DIR, "browser-sync-token");
const MAX_BODY = 256 * 1024;
/** Relayed frame batches can carry a page of old messages. */
const MAX_FRAMES_BODY = 8 * 1024 * 1024;

export function loadOrCreateToken() {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    if (existsSync(TOKEN_PATH)) {
        const t = readFileSync(TOKEN_PATH, "utf-8").trim();
        if (t) return t;
    }
    const t = randomBytes(24).toString("hex");
    writeFileSync(TOKEN_PATH, t, { mode: 0o600 });
    return t;
}

/** Chrome cookie objects -> tough-cookie JSON accepted by zca-js. */
export function chromeCookiesToJar(cookies: ChromeCookie[] | null | undefined): JarCookie[] {
    return (cookies || [])
        .filter(
            (c): c is ChromeCookie & { name: string; value: string } =>
                !!c && !!c.name && typeof c.value === "string" && String(c.domain || "").endsWith("zalo.me"),
        )
        .map((c) => ({
            key: c.name,
            value: c.value,
            domain: String(c.domain).replace(/^\./, ""),
            path: c.path || "/",
            hostOnly: !!c.hostOnly,
            secure: !!c.secure,
            httpOnly: !!c.httpOnly,
            ...(c.expirationDate ? { expires: new Date(c.expirationDate * 1000).toISOString() } : {}),
        }));
}

/** Stable fingerprint of a session: changes only when a cookie value, the imei or the UA changes. */
export function sessionFingerprint({
    imei,
    userAgent,
    cookie,
}: {
    imei: string;
    userAgent: string;
    cookie: JarCookie[] | null;
}) {
    const parts = (cookie || []).map((c) => `${c.domain}|${c.key}=${c.value}`).sort();
    return `${imei}\n${userAgent}\n${parts.join("\n")}`;
}

/**
 * Start the sync endpoint.
 *
 * Routes (all need the `x-sync-token` header):
 * - POST /zalo/session: the browser session (cookies, z_uuid, user agent);
 * - POST /zalo/frames: frames of the Zalo Web tab's own connection (src/mcp/frame-relay.js);
 * - GET /zalo/ping: liveness, for the extension.
 *
 * @param opts.host - Bind address
 * @param opts.minReloginMs - Do not log in again more often than this
 * @param opts.login - injectable for tests (defaults to loginWithCredentials)
 * @param opts.accept - hand pushed sessions to the session manager instead of logging in here
 * @param opts.onFrames - relayed frames; without it /zalo/frames answers 404
 */
export function startBrowserSync({
    port = DEFAULT_SYNC_PORT,
    host = "127.0.0.1",
    token,
    minReloginMs = 5 * 60 * 1000,
    onSession,
    login,
    accept,
    onFrames,
}: {
    port?: number;
    host?: string;
    token: string;
    minReloginMs?: number;
    onSession?: (info: { ownId: string; relogged: boolean }) => void;
    login?: (creds: PushedCredentials) => Promise<{ ownId: string | null }>;
    accept?: (creds: PushedCredentials) => Promise<object>;
    onFrames?: (batch: RelayBatch) => Promise<object>;
}): { server: Server; close: () => void } {
    const doLogin = login || loginWithCredentials;
    let lastFingerprint: string | null = null;
    let lastLoginAt = 0;
    let pending: PushedCredentials | null = null; // newest creds received while a re-login was rate limited
    let busy = false;

    async function apply(creds: PushedCredentials) {
        const fp = sessionFingerprint(creds);
        if (fp === lastFingerprint && isLoggedIn()) return { changed: false };
        const now = Date.now();
        if (isLoggedIn() && now - lastLoginAt < minReloginMs) {
            pending = creds;
            return { changed: true, deferred: true };
        }
        if (busy) {
            pending = creds;
            return { changed: true, deferred: true };
        }
        busy = true;
        try {
            const { ownId: loggedIn } = await doLogin(creds);
            // zca-js answers with the account id after a login that worked
            const ownId = loggedIn as string;
            lastFingerprint = fp;
            lastLoginAt = Date.now();
            saveCredentials(ownId, creds);
            let name = "";
            try {
                name = (await getApi().fetchAccountInfo())?.profile?.displayName || "";
            } catch {}
            addAccount(ownId, name, null);
            setActive(ownId);
            console.error(`[browser-sync] Session from browser applied (${name || ownId})`);
            onSession?.({ ownId, relogged: true });
            return { changed: true, ownId };
        } finally {
            busy = false;
        }
    }

    // Retry a deferred session once the rate limit window passes.
    const timer = setInterval(() => {
        if (!pending || busy) return;
        if (isLoggedIn() && Date.now() - lastLoginAt < minReloginMs) return;
        const creds = pending;
        pending = null;
        apply(creds).catch((e) => console.error("[browser-sync] Deferred login failed:", errorMessage(e)));
    }, 30 * 1000);
    timer.unref();

    const expected = Buffer.from(token);
    const server = createServer((req, res) => {
        const reply = (code: number, body: object) => {
            res.writeHead(code, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
        };
        const route = `${req.method} ${String(req.url).split("?")[0]}`;
        const known = ["POST /zalo/session", "POST /zalo/frames", "GET /zalo/ping"];
        if (!known.includes(route) || (route === "POST /zalo/frames" && !onFrames))
            return reply(404, { error: "not found" });
        const given = Buffer.from(String(req.headers["x-sync-token"] || ""));
        if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
            return reply(401, { error: "bad token" });
        }
        if (route === "GET /zalo/ping") return reply(200, { ok: true, relay: !!onFrames });
        const limit = route === "POST /zalo/frames" ? MAX_FRAMES_BODY : MAX_BODY;
        let size = 0;
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => {
            size += c.length;
            if (size > limit) req.destroy();
            else chunks.push(c);
        });
        req.on("end", async () => {
            if (route === "POST /zalo/frames" && onFrames) {
                try {
                    const batch = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
                    reply(200, await onFrames(batch));
                } catch (e) {
                    reply(422, { error: errorMessage(e) });
                }
                return;
            }
            try {
                const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
                const creds: PushedCredentials = {
                    imei: String(body.z_uuid || body.imei || ""),
                    userAgent: String(body.userAgent || ""),
                    cookie: chromeCookiesToJar(body.cookies),
                    language: body.language || "vi",
                };
                if (!creds.imei || !creds.userAgent || creds.cookie.length === 0) {
                    return reply(400, { error: "need z_uuid, userAgent and zalo.me cookies (open chat.zalo.me once)" });
                }
                reply(200, accept ? await accept(creds) : await apply(creds));
            } catch (e) {
                console.error("[browser-sync] Session rejected:", errorMessage(e));
                reply(422, { error: errorMessage(e) });
            }
        });
    });
    server.on("error", (e) => console.error(`[browser-sync] Cannot listen on ${host}:${port}: ${errorMessage(e)}`));
    server.listen(port, host, () => console.error(`[browser-sync] Listening on ${host}:${port}`));
    return {
        server,
        close() {
            clearInterval(timer);
            server.close();
        },
    };
}
