/**
 * zalo_call_api: call any zca-js API method by name. The other tools cover what people do every day in a shaped,
 * checked way; this one guarantees nothing a Zalo user can do is out of reach, including methods a future zca-js adds.
 */

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { confirmField, confirmRequired, draft, fail, failFrom, ok } from "./kit.ts";
import { preview } from "./action-tool.ts";

import type { ToolContext } from "./action-tool.ts";
import type { ToolResult, ToolServer } from "./kit.ts";

/** Never callable here: they hand out the session itself (cookies, keys) or replace it. */
export const BLOCKED_METHODS: readonly string[] = Object.freeze([
    "login",
    "loginQR",
    "getCookie",
    "getContext",
    "custom",
    "listen",
]);

/** Read-only methods whose names do not start with get/fetch/search/find. */
const EXTRA_READS = new Set(["lastOnline", "parseLink", "scanURL", "decryptGlobalID", "encryptGlobalID", "keepAlive"]);

/**
 * Whether a method only reads (no confirmation needed).
 */
export function isReadMethod(name: string): boolean {
    return /^(get|fetch|search|find)[A-Z]/.test(name) || EXTRA_READS.has(name);
}

/**
 * zca-js dist folder (for the .d.ts signatures).
 */
function zcaDist(): string | null {
    try {
        return dirname(fileURLToPath(import.meta.resolve("zca-js")));
    } catch {
        return null;
    }
}

/**
 * Method names: from the live API instance when there is one, else from zca-js's apis folder.
 */
export function listMethods(api: unknown): string[] {
    let names: string[] = [];
    if (api && typeof api === "object") {
        names = Object.keys(api).filter((k) => typeof Reflect.get(api, k) === "function");
    }
    if (!names.length) {
        const dist = zcaDist();
        if (dist) {
            try {
                names = readdirSync(join(dist, "apis"))
                    .filter((f) => f.endsWith(".js"))
                    .map((f) => f.slice(0, -3));
            } catch {
                names = [];
            }
        }
    }
    return [...new Set(names)].filter((n) => !BLOCKED_METHODS.includes(n)).sort();
}

/**
 * Signature and payload types of one method, read from zca-js's .d.ts (comments stripped, shortened).
 */
export function methodSignature(name: string): string | null {
    const dist = zcaDist();
    if (!dist || !/^[A-Za-z]+$/.test(name)) return null;
    try {
        const src = readFileSync(join(dist, "apis", `${name}.d.ts`), "utf-8")
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/^import .*$/gm, "")
            .replace(/import\("\.\.\/context\.js"\)\.ContextBase, api: import\("\.\.\/apis\.js"\)\.API/g, "ctx, api")
            .replace(/\n\s*\n/g, "\n")
            .trim();
        return src.length > 4000 ? `${src.slice(0, 4000)}…` : src;
    } catch {
        return null;
    }
}

/**
 * Register zalo_call_api.
 */
export function registerApiCallTool(server: ToolServer, ctx: ToolContext): void {
    server.registerTool(
        "zalo_call_api",
        {
            title: "Call Any Zalo API",
            description:
                "Escape hatch: call any zca-js API method by name with positional JSON arguments, for anything the other " +
                'zalo_* tools do not shape (they are easier: prefer them). method="list" lists every method; ' +
                'method="describe" with args=["<name>"] shows its signature and payload types. Methods starting with ' +
                "get/fetch/search/find only read; every other method changes something and needs is_user_confirm=true " +
                "after the user approved the exact call. Thread type arguments are numbers: 0 = DM, 1 = group. File " +
                "arguments are absolute paths. Not callable: " +
                BLOCKED_METHODS.join(", ") +
                " (they expose or replace the session).",
            inputSchema: z.object({
                method: z
                    .string()
                    .min(1)
                    .describe('zca-js method name (e.g. "getStickerCategories"), or "list" / "describe"'),
                args: z.array(z.unknown()).optional().describe("Positional arguments, as in the zca-js signature"),
                is_user_confirm: confirmField(),
            }),
        },
        async ({ method, args = [], is_user_confirm }): Promise<ToolResult> => {
            try {
                if (method === "list") {
                    let api = null;
                    try {
                        api = ctx.api();
                    } catch {
                        api = null;
                    }
                    const names = listMethods(api);
                    return ok({ read: names.filter(isReadMethod), write: names.filter((n) => !isReadMethod(n)) });
                }
                if (method === "describe") {
                    const name = String(args[0] || "");
                    const sig = methodSignature(name);
                    if (!sig) return fail(`No signature found for "${name}".`, 'List the methods with method="list".');
                    return ok({ method: name, readOnly: isReadMethod(name), signature: sig });
                }
                if (BLOCKED_METHODS.includes(method)) {
                    return fail(
                        `"${method}" is not callable through MCP: it exposes or replaces the Zalo session.`,
                        "Use zalo_check_connection for session state.",
                    );
                }
                const api = ctx.api();
                // A method picked by name at run time: looked up and called untyped, with the caller's arguments.
                const fn: unknown = api ? Reflect.get(api, method) : undefined;
                if (typeof fn !== "function") {
                    return fail(
                        `zca-js has no method "${method}".`,
                        'List them with method="list", check one with method="describe".',
                    );
                }
                if (!isReadMethod(method) && confirmRequired(ctx.config) && is_user_confirm !== true) {
                    return draft(`zalo_call_api ${method}`, method, `args: ${preview(args)}`);
                }
                const result: unknown = await fn.apply(api, args);
                return ok(result === undefined || result === "" || result === null ? { success: true } : result);
            } catch (e) {
                return failFrom(e, `zalo_call_api.${method}`);
            }
        },
    );
}
