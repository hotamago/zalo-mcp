/**
 * Browser credential sync: the companion Chrome extension (extension/) pushes the Zalo Web session
 * (all zalo.me cookies incl. httpOnly, localStorage z_uuid, the tab's userAgent) to this local
 * endpoint whenever it changes and every 15 minutes. Nothing is copied by hand, and a refreshed
 * session in the browser reaches the MCP server without a restart.
 *
 * Why an extension: Chrome on Windows encrypts cookies app-bound (v20); only Chrome itself can
 * read them, so they cannot be decrypted from disk like on Linux.
 *
 * Bound to 127.0.0.1 by default (or a private address such as the Tailscale IP, when the browser runs on
 * another machine) and guarded by a random token kept in ~/.zalo-agent-cli/browser-sync-token
 * (0600) and baked into the extension's config.js by `browser-sync install`.
 */

import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, saveCredentials } from "../core/credentials.js";
import { addAccount, setActive } from "../core/accounts.js";
import { loginWithCredentials, getApi, isLoggedIn } from "../core/zalo-client.js";

export const DEFAULT_SYNC_PORT = 18930;
export const TOKEN_PATH = join(CONFIG_DIR, "browser-sync-token");
const MAX_BODY = 256 * 1024;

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
export function chromeCookiesToJar(cookies) {
    return (cookies || [])
        .filter((c) => c && c.name && typeof c.value === "string" && String(c.domain || "").endsWith("zalo.me"))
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
export function sessionFingerprint({ imei, userAgent, cookie }) {
    const parts = (cookie || []).map((c) => `${c.domain}|${c.key}=${c.value}`).sort();
    return `${imei}\n${userAgent}\n${parts.join("\n")}`;
}

/**
 * Start the sync endpoint.
 * @param {object} opts
 * @param {number} [opts.port]
 * @param {string} [opts.host] - Bind address
 * @param {string} opts.token
 * @param {number} [opts.minReloginMs] - Do not log in again more often than this
 * @param {(info: {ownId: string, relogged: boolean}) => void} [opts.onSession]
 * @param {Function} [opts.login] - injectable for tests (defaults to loginWithCredentials)
 */
export function startBrowserSync({ port = DEFAULT_SYNC_PORT, host = "127.0.0.1", token, minReloginMs = 5 * 60 * 1000, onSession, login }) {
    const doLogin = login || loginWithCredentials;
    let lastFingerprint = null;
    let lastLoginAt = 0;
    let pending = null; // newest creds received while a re-login was rate limited
    let busy = false;

    async function apply(creds) {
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
            const { ownId } = await doLogin(creds);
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
        apply(creds).catch((e) => console.error("[browser-sync] Deferred login failed:", e.message));
    }, 30 * 1000);
    timer.unref();

    const expected = Buffer.from(token);
    const server = createServer((req, res) => {
        const reply = (code, body) => {
            res.writeHead(code, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
        };
        if (req.method !== "POST" || req.url !== "/zalo/session") return reply(404, { error: "not found" });
        const given = Buffer.from(String(req.headers["x-sync-token"] || ""));
        if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
            return reply(401, { error: "bad token" });
        }
        let size = 0;
        const chunks = [];
        req.on("data", (c) => {
            size += c.length;
            if (size > MAX_BODY) req.destroy();
            else chunks.push(c);
        });
        req.on("end", async () => {
            try {
                const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
                const creds = {
                    imei: String(body.z_uuid || body.imei || ""),
                    userAgent: String(body.userAgent || ""),
                    cookie: chromeCookiesToJar(body.cookies),
                    language: body.language || "vi",
                };
                if (!creds.imei || !creds.userAgent || creds.cookie.length === 0) {
                    return reply(400, { error: "need z_uuid, userAgent and zalo.me cookies (open chat.zalo.me once)" });
                }
                reply(200, await apply(creds));
            } catch (e) {
                console.error("[browser-sync] Session rejected:", e.message);
                reply(422, { error: e.message });
            }
        });
    });
    server.on("error", (e) => console.error(`[browser-sync] Cannot listen on ${host}:${port}: ${e.message}`));
    server.listen(port, host, () => console.error(`[browser-sync] Listening on ${host}:${port}`));
    return {
        server,
        close() {
            clearInterval(timer);
            server.close();
        },
    };
}
