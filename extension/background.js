// Pushes the Zalo Web session to the local zalo-mcp server (src/mcp/browser-sync.js):
// on browser start, when chat.zalo.me loads, on any zalo.me cookie change (debounced) and every 15 min.
// The server ignores pushes that change nothing, so this is cheap.
// Also relays the tab's WebSocket frames (content.js) to POST /zalo/frames, with each socket's key
// frame (cmd 1) so the server can decrypt even after it restarted (src/mcp/frame-relay.js).
importScripts("config.js"); // self.ZALO_MCP = { url, token }, written by `mcp extension --url ...`

const PAGE_KEY = "zaloPage";
const FRAMES_URL = self.ZALO_MCP.url.replace(/\/zalo\/session$/, "/zalo/frames");
let debounce = null;
/** conn -> base64 key frame of that socket (kept while the worker lives; also in session storage) */
const keyFrames = {};

async function push(reason) {
    const { [PAGE_KEY]: page } = await chrome.storage.local.get(PAGE_KEY);
    if (!page?.z_uuid) return; // chat.zalo.me not opened yet with this extension installed
    const cookies = await chrome.cookies.getAll({ domain: "zalo.me" });
    if (cookies.length === 0) return;
    const record = { at: new Date().toISOString(), reason };
    try {
        const res = await fetch(self.ZALO_MCP.url, {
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

/** Header of a frame: version u8, cmd u16 LE, subCmd u8. */
function isKeyFrame(b64) {
    try {
        const head = atob(b64.slice(0, 8));
        return (
            head.charCodeAt(0) === 1 &&
            (head.charCodeAt(1) | (head.charCodeAt(2) << 8)) === 1 &&
            head.charCodeAt(3) === 1
        );
    } catch {
        return false;
    }
}

async function relay(batch) {
    if (!Object.keys(keyFrames).length) {
        const { relayKeys } = await chrome.storage.session.get("relayKeys");
        Object.assign(keyFrames, relayKeys || {});
    }
    let changed = false;
    for (const f of batch.frames || []) {
        if (isKeyFrame(f.data)) {
            keyFrames[f.conn] = f.data;
            changed = true;
        }
    }
    for (const c of batch.closed || []) {
        delete keyFrames[c.conn];
        changed = true;
    }
    if (changed) await chrome.storage.session.set({ relayKeys: keyFrames });
    const record = { at: new Date().toISOString(), frames: (batch.frames || []).length };
    try {
        const res = await fetch(FRAMES_URL, {
            method: "POST",
            headers: { "content-type": "application/json", "x-sync-token": self.ZALO_MCP.token },
            body: JSON.stringify({ ...batch, keyFrames }),
        });
        record.status = res.status;
    } catch (e) {
        record.error = String(e?.message || e); // server down: live frames are dropped, history is not affected
    }
    await chrome.storage.local.set({ lastRelay: record });
}

chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "zalo-frames") {
        relay(msg.batch || {});
        return;
    }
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
