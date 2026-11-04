// Runs on chat.zalo.me: hands the page's device id (z_uuid) and user agent to the service worker.
// Cookies are read by the worker itself (chrome.cookies sees httpOnly ones too).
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
})();
