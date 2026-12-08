// Runs on chat.zalo.me (isolated world, document_start):
// - hands the page's device id (z_uuid) and user agent to the service worker (cookies are read by the
//   worker itself: chrome.cookies sees httpOnly ones too);
// - batches the WebSocket frames page-hook.js copies and sends them to the worker every 300 ms,
//   plus a heartbeat every 60 s so the server knows the tab is still there.
(() => {
    const send = () => {
        const z = localStorage.getItem("z_uuid") || localStorage.getItem("sh_z_uuid");
        if (!z) return;
        chrome.runtime.sendMessage({
            type: "zalo-page",
            z_uuid: z,
            userAgent: navigator.userAgent,
            language: localStorage.getItem("zlang") || "vi",
        });
    };
    send();
    // The page may set z_uuid after it boots on a fresh login.
    setTimeout(send, 15000);

    let frames = [];
    let closed = [];
    let timer = null;
    const flush = () => {
        timer = null;
        if (!frames.length && !closed.length) return;
        const batch = { frames, closed };
        frames = [];
        closed = [];
        try {
            chrome.runtime.sendMessage({ type: "zalo-frames", batch });
        } catch {
            // extension reloaded: this tab must be reloaded too
        }
    };
    window.addEventListener("message", (ev) => {
        if (ev.source !== window || !ev.data || ev.data.__zaloMcp !== true) return;
        const m = ev.data;
        if (m.kind === "frame" && typeof m.data === "string") frames.push({ conn: m.conn, data: m.data, at: m.at });
        else if (m.kind === "close") closed.push({ conn: m.conn, code: m.code });
        else return;
        if (frames.length >= 200) flush();
        else if (!timer) timer = setTimeout(flush, 300);
    });
    setInterval(() => {
        try {
            chrome.runtime.sendMessage({ type: "zalo-frames", batch: { frames: [], closed: [] } });
        } catch {}
    }, 60000);
})();
