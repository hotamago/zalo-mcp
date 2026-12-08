/**
 * Test helpers shared by the *.test.ts files (not shipped: the package only publishes dist/).
 * Type imports only: a test that points HOME at a temp folder before importing the code must not
 * have loaded any module that reads HOME at import time (see test/tools.ts for the MCP tool helper).
 */
import type { ToolConfig, ToolResult, ToolServer } from "../src/mcp/tools/kit.ts";

/**
 * A test double typed as `T`. The test supplies only the members the code under test touches,
 * so the rest of the type (a zca-js API has 170+ methods) is left out on purpose. Also used to
 * hand a function input it guards against (null, a wrong shape) without the type system refusing.
 */
export function fake<T>(value: unknown = {}): T {
    return value as T;
}

/** `value`, failing the test when it is null or undefined (narrows the type for the reads after it). */
export function must<T>(value: T | null | undefined, what = "value"): T {
    if (value === null || value === undefined) throw new Error(`expected a ${what}, got ${value}`);
    return value;
}

/** A registered tool handler as a test calls it (the tools only answer with text). */
export type Handler = (args?: Record<string, unknown>) => Promise<ToolResult>;

/** A ToolServer that keeps every handler and its config by tool name. */
export function toolRecorder() {
    const handlers: Record<string, Handler> = {};
    const specs: Record<string, ToolConfig<unknown, unknown>> = {};
    const server: ToolServer = {
        registerTool(name, config, cb) {
            // the SDK's callback type also covers image/audio results, which no tool here returns
            handlers[name] = cb as unknown as Handler;
            specs[name] = config;
            return undefined;
        },
    };
    return { server, handlers, specs };
}

/** The JSON a tool answered with. */
export const parse = (r: ToolResult) => JSON.parse(r.content[0].text);
