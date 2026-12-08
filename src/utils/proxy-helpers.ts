/**
 * Proxy URL helpers — masking passwords for safe display.
 */

/**
 * Mask password in proxy URL for safe display.
 * Example: http://user:secret@host:8080 → http://user:***@host:8080
 */
export function maskProxy(proxyUrl: string | null | undefined): string {
    if (!proxyUrl) return "none";
    return proxyUrl.replace(/(\/\/[^:]+:)[^@]+(@)/, "$1***$2");
}
