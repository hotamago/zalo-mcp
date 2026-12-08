/**
 * Per-account credential storage at ~/.zalo-agent-cli/credentials/
 * All credential files use 0600 permissions (owner read/write only).
 */

import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync, chmodSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import type { ContextBase, Credentials } from "zca-js";
import type { JarCookie } from "./browser-session.ts";

/** Every shape a session cookie set arrives in: zca-js forms, a live jar, a browser read, or a raw `Cookie:` header. */
export type SavedCookie =
    Credentials["cookie"] | NonNullable<ContextBase["cookie"]> | JarCookie[] | { cookies: unknown[] } | string;

/**
 * Credentials as saved on disk or copied from a browser: like zca-js `Credentials`, where Zalo Web's
 * `z_uuid` may stand for `imei` and the cookies may come in any `SavedCookie` shape.
 */
export interface LooseCredentials {
    imei?: string;
    z_uuid?: string;
    userAgent: string;
    language?: string;
    cookie: SavedCookie;
}

export const CONFIG_DIR = join(homedir(), ".zalo-agent-cli");
export const CREDENTIALS_DIR = join(CONFIG_DIR, "credentials");

/** Ensure config directories exist. */
function ensureDirs() {
    mkdirSync(CREDENTIALS_DIR, { recursive: true, mode: 0o700 });
    // Folders made by older builds are group/world-readable: tighten them.
    for (const d of [CONFIG_DIR, CREDENTIALS_DIR]) {
        try {
            chmodSync(d, 0o700);
        } catch {}
    }
}

function credPath(ownId: string) {
    return join(CREDENTIALS_DIR, `cred_${ownId}.json`);
}

/**
 * Save credentials for a specific account.
 * @param creds - {imei, cookie, userAgent, language?}
 * @returns File path
 */
export function saveCredentials(ownId: string, creds: LooseCredentials): string {
    ensureDirs();
    const target = credPath(ownId);
    // Created 0600 (no window where the session is readable by others), then chmod for old files.
    writeFileSync(target, JSON.stringify(creds, null, 2), { encoding: "utf-8", mode: 0o600 });
    chmodSync(target, 0o600);
    return target;
}

/**
 * Load credentials for a specific account.
 */
export function loadCredentials(ownId: string): LooseCredentials | null {
    const target = credPath(ownId);
    if (!existsSync(target)) return null;
    try {
        const parsed: unknown = JSON.parse(readFileSync(target, "utf-8"));
        return parsed && typeof parsed === "object" ? (parsed as LooseCredentials) : null;
    } catch {
        return null;
    }
}

/**
 * Delete credentials for a specific account.
 */
export function deleteCredentials(ownId: string): boolean {
    const target = credPath(ownId);
    if (existsSync(target)) {
        unlinkSync(target);
        return true;
    }
    return false;
}
