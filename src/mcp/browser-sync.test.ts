import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RelayBatch } from "./frame-relay.ts";
import { fake, must } from "../../test/support.ts";

// Keep every write of this test out of the real ~/.zalo-agent-cli (CONFIG_DIR is read at import).
const home = mkdtempSync(join(tmpdir(), "zalo-home-"));
process.env.HOME = home;
const { chromeCookiesToJar, sessionFingerprint, startBrowserSync } = await import("./browser-sync.ts");

const chromeCookie = (name: string, value: string, domain = ".zalo.me") => ({
    name,
    value,
    domain,
    path: "/",
    httpOnly: true,
    hostOnly: false,
    secure: true,
    expirationDate: 2000000000,
});

test("chrome cookies become a zca-js jar; other domains are dropped", () => {
    const jar = chromeCookiesToJar([
        chromeCookie("zpsid", "a"),
        chromeCookie("x", "y", ".evil.com"),
        chromeCookie("zpw_sek", "b", "chat.zalo.me"),
    ]);
    assert.deepEqual(
        jar.map((c: { key: unknown; domain: unknown }) => [c.key, c.domain]),
        [
            ["zpsid", "zalo.me"],
            ["zpw_sek", "chat.zalo.me"],
        ],
    );
    assert.equal(jar[0].expires, new Date(2000000000 * 1000).toISOString());
});

test("fingerprint ignores cookie order but not values", () => {
    const a = {
        imei: "i",
        userAgent: "u",
        cookie: chromeCookiesToJar([chromeCookie("a", "1"), chromeCookie("b", "2")]),
    };
    const b = {
        imei: "i",
        userAgent: "u",
        cookie: chromeCookiesToJar([chromeCookie("b", "2"), chromeCookie("a", "1")]),
    };
    const c = {
        imei: "i",
        userAgent: "u",
        cookie: chromeCookiesToJar([chromeCookie("b", "3"), chromeCookie("a", "1")]),
    };
    assert.equal(sessionFingerprint(a), sessionFingerprint(b));
    assert.notEqual(sessionFingerprint(a), sessionFingerprint(c));
});

test("endpoint: token required, bad bodies rejected, a session is logged in and saved 0600", async () => {
    const logins: { imei: string; cookie: { key: string }[] }[] = [];
    const port = 18000 + Math.floor(Math.random() * 1000);
    const sync = startBrowserSync({
        port,
        token: "t0k",
        login: async (creds: { imei: string; cookie: { key: string }[] }) => {
            logins.push(creds);
            return { ownId: "42" };
        },
    });
    await new Promise((r) => sync.server.once("listening", r));
    const post = (
        body: {
            z_uuid?: string;
            userAgent?: string;
            cookies?:
                | never[]
                | {
                      name: unknown;
                      value: unknown;
                      domain: string;
                      path: string;
                      httpOnly: boolean;
                      hostOnly: boolean;
                      secure: boolean;
                      expirationDate: number;
                  }[];
        },
        token = "t0k",
        path = "/zalo/session",
    ) =>
        fetch(`http://127.0.0.1:${port}${path}`, {
            method: "POST",
            headers: { "x-sync-token": token },
            body: JSON.stringify(body),
        });
    try {
        assert.equal((await post({}, "nope")).status, 401);
        assert.equal((await post({}, "t0k", "/other")).status, 404);
        assert.equal((await post({ z_uuid: "z", userAgent: "u", cookies: [] })).status, 400);
        const res = await post({ z_uuid: "z", userAgent: "UA", cookies: [chromeCookie("zpw_sek", "s")] });
        assert.equal(res.status, 200);
        assert.equal(logins.length, 1);
        assert.equal(logins[0].imei, "z");
        assert.equal(logins[0].cookie[0].key, "zpw_sek");
        const saved = join(home, ".zalo-agent-cli", "credentials", "cred_42.json");
        assert.ok(existsSync(saved), "credentials written under the test HOME");
        assert.equal(statSync(saved).mode & 0o777, 0o600);
    } finally {
        sync.close();
        rmSync(home, { recursive: true, force: true });
    }
});

test("frames route: 404 without a relay, batches handed over with a relay; ping; pushes go to accept()", async () => {
    const port = 19000 + Math.floor(Math.random() * 1000);
    const batches: { keyFrames: { c: unknown } }[] | RelayBatch[] = [];
    const accepted: unknown[] = [];
    const sync = startBrowserSync({
        port,
        token: "t0k",
        onFrames: async (b) => {
            batches.push(fake(b));
            return { accepted: (b.frames || []).length };
        },
        accept: async (creds) => {
            accepted.push(creds.imei);
            return { changed: true };
        },
        login: async () => {
            throw new Error("must not log in itself when accept is given");
        },
    });
    const plain = startBrowserSync({ port: port + 1, token: "t0k", login: async () => ({ ownId: "1" }) });
    await Promise.all([sync, plain].map((x) => new Promise((r) => x.server.once("listening", r))));
    const call = (
        p: number,
        path: string,
        body: {
            frames?: never[] | { conn: string; data: string }[];
            keyFrames?: { c: string };
            z_uuid?: string;
            userAgent?: string;
            cookies?: {
                name: unknown;
                value: unknown;
                domain: string;
                path: string;
                httpOnly: boolean;
                hostOnly: boolean;
                secure: boolean;
                expirationDate: number;
            }[];
        } | null,
        method = "POST",
        token = "t0k",
    ) =>
        fetch(`http://127.0.0.1:${p}${path}`, {
            method,
            headers: { "x-sync-token": token },
            ...(body ? { body: JSON.stringify(body) } : {}),
        });
    try {
        assert.equal((await call(port + 1, "/zalo/frames", { frames: [] })).status, 404);
        assert.equal((await call(port, "/zalo/frames", { frames: [] }, "POST", "bad")).status, 401);
        const res = await call(port, "/zalo/frames", { frames: [{ conn: "c", data: "AQ==" }], keyFrames: { c: "x" } });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { accepted: 1 });
        assert.equal(must(batches[0].keyFrames).c, "x");
        const ping = await call(port, "/zalo/ping", null, "GET");
        assert.deepEqual(await ping.json(), { ok: true, relay: true });
        const pushed = await call(port, "/zalo/session", {
            z_uuid: "dev",
            userAgent: "UA",
            cookies: [chromeCookie("zpw_sek", "s")],
        });
        assert.equal(pushed.status, 200);
        assert.deepEqual(accepted, ["dev"]);
    } finally {
        sync.close();
        plain.close();
    }
});
