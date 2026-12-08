# Zalo session layer

How `javis-zalo mcp start` gets a Zalo session, keeps it alive, and gets live events without
kicking the Zalo Web tab.

## Where the session comes from

`--session auto` (default) tries, in order:

1. **The browser profile on disk** (`src/core/browser-session.ts`). The cookies of chat.zalo.me
   and Zalo Web's device id (`z_uuid`, from Local Storage) are read from Chrome, Chromium, Brave
   or Edge. `--browser` and `--profile` pick one; `auto` takes the signed-in profile used last.

   | OS      | Direct read | Key source                                        |
   | ------- | ----------- | ------------------------------------------------- |
   | Linux   | yes         | libsecret / KWallet, or the built-in key          |
   | macOS   | yes         | Keychain ("Chrome Safe Storage"; one prompt)      |
   | Windows | partly      | DPAPI for v10 cookies; v20 (app-bound) cannot be read, and the cookie file is locked while the browser runs |

2. **Saved credentials** in `~/.zalo-agent-cli` (from `login`, QR or `login --browser`).
3. **The companion extension**, where the direct read is impossible. The server says so and prints
   the steps:

   ```
   javis-zalo mcp extension --out ~/zalo-extension
   # chrome://extensions → Developer mode → Load unpacked → pick that folder
   # open or reload https://chat.zalo.me
   javis-zalo mcp start --browser-sync
   ```

`--session browser|extension|saved` forces one source.

## Staying logged in

`src/core/session-manager.ts` runs for the life of the server:

- every `--refresh-interval` (10m) it re-reads the browser and logs in again only when the session
  there changed; cookie updates Zalo sends are saved back;
- every `--probe-interval` (5m) one light request proves the session works;
- a request refused for a dead session (code 600) starts **recovery**, and the refused request is
  sent once more on the new session (`src/core/zalo-client.ts`):
  1. log in again with the browser's session;
  2. try the saved credentials;
  3. open https://chat.zalo.me in the same browser profile (not more than once per 5 minutes;
     `--no-browser-open` turns this off) so Zalo Web renews the session;
  4. wait up to 2 minutes for the new session in the browser or from the extension.
- when the listener closes, the server logs in again with growing pauses (up to 10 minutes) and
  never exits.

CLI commands do the same at a smaller scale: when the saved credentials are refused they use the
browser's session of the same account (`ZALO_NO_BROWSER_SESSION=1` turns this off).

## Live events without kicking Zalo Web

Zalo allows one Web connection per account. Opening the server's own WebSocket (`mcp start`
without `--no-listen`) disconnects the Zalo Web tab, and the tab disconnects the server.

| Mode                          | DMs live | Group messages | Non-image file sends | Zalo Web tab |
| ----------------------------- | -------- | -------------- | -------------------- | ------------ |
| WebSocket (default)           | yes      | yes            | yes                  | kicked       |
| `--no-listen` + extension     | yes      | yes            | yes                  | kept         |
| `--no-listen`, no extension   | no       | polled (90s)   | no                   | kept         |

With `--no-listen` the extension copies the frames of the tab's own socket to the server
(`extension/page-hook.js` → `POST /zalo/frames` → `src/mcp/frame-relay.ts`), which decodes them like
the listener would. The tab must stay open. Group polling uses `getCloudMessage`.

## Diagnosis

`zalo_check_connection` includes the session report: source, last refresh, probe and recovery,
live-event mode, and the exact fix for anything that is off. `zalo_refresh_session` renews the
session now (`openBrowser: true` allows opening Zalo Web).
