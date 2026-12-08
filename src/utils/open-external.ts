/**
 * Open a URL or file with the system's default handler, without a shell.
 *
 * Arguments go to the process as an array, so a URL or file name containing
 * quotes, `&`, `|`, `;` or `$()` is passed through as data and never parsed
 * as a command. On Windows, `explorer.exe` is used instead of the cmd.exe
 * builtin `start`, which would need a shell.
 */

import { spawn, type SpawnOptions } from "node:child_process";
import { platform } from "node:os";
import { errorMessage } from "./errors.ts";

/** The part of a spawned child this module uses (a ChildProcess, or a test double). */
export interface SpawnedLike {
    on(event: "error", listener: (err: Error) => void): unknown;
    on(event: "exit", listener: (code: number | null) => void): unknown;
    unref?: () => void;
}

/** `child_process.spawn`, or a test double with the same call shape. */
export type SpawnLike = (command: string, args: string[], options: SpawnOptions) => SpawnedLike;

/**
 * Pick the opener command for a platform.
 * @param os - Value of os.platform(); defaults to the current one
 */
export function openerFor(os: string = platform()): string {
    if (os === "darwin") return "open";
    if (os === "win32") return "explorer.exe";
    return "xdg-open";
}

/**
 * Open `target` (URL or path) in the default app. Fire-and-forget: failures are logged to stderr.
 * @param deps - injectable for tests
 */
export function openExternal(
    target: string,
    { spawnFn = spawn as SpawnLike, os = platform() }: { spawnFn?: SpawnLike; os?: string } = {},
) {
    try {
        const child = spawnFn(openerFor(os), [String(target)], {
            detached: true,
            stdio: "ignore",
            shell: false,
            windowsHide: true,
        });
        child.on("error", (err: Error) => console.error(`[open] Failed to open ${target}: ${err.message}`));
        child.unref?.();
    } catch (err) {
        console.error(`[open] Failed to open ${target}: ${errorMessage(err)}`);
    }
}

/**
 * Check whether an executable is on PATH, without a shell.
 */
export function hasExecutable(
    name: string,
    { spawnFn = spawn as SpawnLike, os = platform() }: { spawnFn?: SpawnLike; os?: string } = {},
): Promise<boolean> {
    if (!/^[A-Za-z0-9._-]+$/.test(String(name))) return Promise.resolve(false);
    const finder = os === "win32" ? "where" : "which";
    return new Promise((resolve) => {
        try {
            const child = spawnFn(finder, [String(name)], { stdio: "ignore", shell: false, windowsHide: true });
            child.on("error", () => resolve(false));
            child.on("exit", (code: number | null) => resolve(code === 0));
        } catch {
            resolve(false);
        }
    });
}
