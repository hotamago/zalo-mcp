// Pushes the Zalo Web session to the local zalo-mcp server (src/mcp/browser-sync.js):
// on browser start, when chat.zalo.me loads, on any zalo.me cookie change (debounced) and every 15 min.
// The server ignores pushes that change nothing, so this is cheap.
importScripts("config.js"); // self.ZALO_MCP = { port, token }, written by `zalo-mcp mcp extension`

const PAGE_KEY = "zaloPage";
let debounce = null;

async function push(reason) {
    const { [PAGE_KEY]: page } = await chrome.storage.local.get(PAGE_KEY);
    if (!page?.z_uuid) return; // chat.zalo.me not opened yet with this extension installed
    const cookies = await chrome.cookies.getAll({ domain: "zalo.me" });
    if (cookies.length === 0) return;
    const record = { at: new Date().toISOString(), reason };
    try {
        const res = await fetch(`http://127.0.0.1:${self.ZALO_MCP.port}/zalo/session`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-sync-token": self.ZALO_MCP.token },
            body: JSON.stringify({ ...page, cookies }),
        });
        record.status = res.status;
        record.body = (await res.text()).slice(0, 300);
    } catch (e) {
        record.error = String(e?.message || e); // MCP server not running: the next trigger retries
    }
    await chrome.storage.local.set({ lastPush: record });
}

function schedule(reason) {
    clearTimeout(debounce);
    debounce = setTimeout(() => push(reason), 3000);
}

chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type !== "zalo-page") return;
    const page = { z_uuid: msg.z_uuid, userAgent: msg.userAgent, language: msg.language };
    chrome.storage.local.set({ [PAGE_KEY]: page }).then(() => schedule("page"));
});

chrome.cookies.onChanged.addListener(({ cookie }) => {
    if (String(cookie.domain).endsWith("zalo.me")) schedule("cookie");
});

chrome.alarms.create("zalo-sync", { periodInMinutes: 15 });
chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === "zalo-sync") push("alarm");
});
chrome.runtime.onStartup.addListener(() => push("startup"));
chrome.runtime.onInstalled.addListener(() => push("installed"));
