// Runs in chat.zalo.me's own JS world before the page starts (manifest: world MAIN, document_start).
// Copies every frame Zalo sends to this tab's WebSocket and hands it to content.js, which forwards it
// to the local zalo-mcp server. The socket itself is untouched: nothing is sent, nothing is opened,
// so Zalo Web keeps its single connection.
(() => {
    const NativeWS = window.WebSocket;
    if (!NativeWS || NativeWS.__zaloMcpHooked) return;
    let seq = 0;
    const isZalo = (url) => /^wss?:\/\/([^/?#]+\.)?zalo\.me([/:?#]|$)/i.test(String(url));
    const toB64 = (buf) => {
        const bytes = new Uint8Array(buf);
        let s = "";
        for (let i = 0; i < bytes.length; i += 0x8000)
            s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return btoa(s);
    };
    const post = (msg) => window.postMessage({ __zaloMcp: true, ...msg }, location.origin);

    function HookedWebSocket(url, protocols) {
        const ws = protocols === undefined ? new NativeWS(url) : new NativeWS(url, protocols);
        try {
            if (isZalo(url)) {
                const conn = `${Date.now().toString(36)}-${++seq}`;
                ws.addEventListener("message", (ev) => {
                    const d = ev.data;
                    if (d instanceof ArrayBuffer) post({ kind: "frame", conn, data: toB64(d), at: Date.now() });
                    else if (d instanceof Blob)
                        d.arrayBuffer().then((b) => post({ kind: "frame", conn, data: toB64(b), at: Date.now() }));
                });
                ws.addEventListener("close", (ev) => post({ kind: "close", conn, code: ev.code }));
            }
        } catch {
            // never break the page
        }
        return ws;
    }
    HookedWebSocket.prototype = NativeWS.prototype;
    Object.setPrototypeOf(HookedWebSocket, NativeWS); // CONNECTING, OPEN, ... stay available
    Object.defineProperty(HookedWebSocket, "__zaloMcpHooked", { value: true });
    window.WebSocket = HookedWebSocket;
})();
