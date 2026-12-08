/**
 * Reading caught values safely: `catch (e)` gives `unknown`, and code may throw anything (zca-js throws
 * ZaloApiError, Node throws Error with `code`, some callers throw strings).
 */

/** The message of an Error, or the value itself as text. */
export function errorMessage(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

/** The `code` property of a thrown value (Node errno code, Zalo error code), when there is one. */
export function errorCode(e: unknown): unknown {
    return typeof e === "object" && e !== null && "code" in e ? (e as { code: unknown }).code : undefined;
}

/** An Error carrying a `code`, for callers that branch on it. */
export function codedError(message: string, code: string): Error & { code: string } {
    return Object.assign(new Error(message), { code });
}
