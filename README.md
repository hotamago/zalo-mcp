# zalo-mcp

Zalo MCP server and command-line tool for AI agents. It signs into a personal Zalo account with the
session of the browser where you already use Zalo Web, keeps that session alive on its own, and gives
an agent 27 tools that cover what a person does in the app: messages, files, groups, contacts, notes,
reminders, polls, reactions and the profile.

Based on [javis-zalo](https://github.com/blogminhquy/javis-zalo) by Nguyễn Minh Quý (MIT), rewritten in
TypeScript with a new session layer and tool set. The command keeps the name `javis-zalo`.

> **Unofficial API.** Personal-account features talk to Zalo through
> [zca-js](https://github.com/RFS-ADRENO/zca-js), a reverse-engineered client. Zalo does not
> support this and the account may be restricted or locked. Read [DISCLAIMER.md](DISCLAIMER.md).

## What it adds to javis-zalo

- **Session from the browser.** Reads the Zalo Web cookies and device id from Chrome, Chromium, Brave or
  Edge on Linux and macOS, and on Windows where the browser allows it; otherwise the companion extension
  sends them. The session is re-read every 10 minutes and recovered by itself when Zalo drops it. See
  [docs/SESSION.md](docs/SESSION.md).
- **Runs next to your Zalo Web tab.** `mcp start --no-listen` keeps Zalo Web connected; live messages
  come through the extension, and groups can also be polled.
- **Tools for agents.** One tool per area of Zalo with an `action` argument, writes that return a draft
  until confirmed, and `zalo_call_api` for anything not covered.
- **Strict TypeScript.** Node runs the sources directly; `npm run build` emits `dist/` for installs.

## Install

Needs Node.js 22.18 or newer.

```bash
git clone https://github.com/hotamago/zalo-mcp
cd zalo-mcp
npm ci && npm run build && npm link   # installs the javis-zalo command
```

Add it to an MCP client, for example Claude Code:

```bash
claude mcp add zalo -- javis-zalo mcp start --no-listen
```

The command is `javis-zalo`. The older name `zalo-agent` is kept as an alias.

## Quick start

```bash
javis-zalo login                                  # prints a QR code; scan it in the Zalo app
javis-zalo conv recent                            # recent conversations
javis-zalo msg send <threadId> "Hello"            # 1:1 chat
javis-zalo msg send <threadId> "Hello" -t 1       # group
javis-zalo --json msg history <threadId> -t 1     # machine-readable output
```

Every command accepts `--json`. Run `javis-zalo <group> --help` for the full list (`msg`,
`friend`, `group`, `conv`, `account`, `profile`, `poll`, `reminder`, `label`, `catalog`,
`listen`, `oa`, `mcp`).

## MCP server

```bash
javis-zalo mcp start                              # stdio, for an MCP client
javis-zalo mcp start --http 3847 --auth <token>   # HTTP, bound to 127.0.0.1
```

### Tools

Each area of Zalo is one tool with an `action` argument, so the list stays short while covering what a person can
do in the app. The tool description lists every action and the arguments it needs; a call that misses one is told
which. Actions marked ✎ change something.

| Tool                                                                                                | What it does                                                                                                                           |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `zalo_check_connection`                                                                             | Logged in as whom, a live probe, listener mode, and the fix when something is off. Call it first when a tool fails.                    |
| `zalo_get_messages`, `zalo_get_history`, `zalo_search_history`                                      | Read messages: the live feed, one thread's history, a search across threads.                                                           |
| `zalo_fetch_group_history`                                                                          | Page a group's messages from Zalo's server: a count (up to 5000), `since` / `until`, and a `cursor` to go further back.                |
| `zalo_list_threads`, `zalo_search_threads`                                                          | Find a chat or group by name.                                                                                                          |
| `zalo_send_message` ✎                                                                               | Text, with styles, a reply quote (`replyToMsgId`), @mentions, urgency or a self-destruct time.                                         |
| `zalo_send_file` ✎                                                                                  | Photos and files from any path, after approval.                                                                                        |
| `zalo_send`                                                                                         | Stickers (search by keyword), links, contact and bank cards, voice, video.                                                             |
| `zalo_message`                                                                                      | One message: download its photo or file, react, recall, delete, forward, report.                                                       |
| `zalo_add_reaction` ✎, `zalo_view_media`, `zalo_send_typing`, `zalo_mark_read`                      | Older single-purpose tools, kept for existing clients.                                                                                 |
| `zalo_conversations`                                                                                | Recent, pinned, archived, hidden and muted chats; pin, mute, archive, hide, mark unread, auto-delete, delete a chat, labels.           |
| `zalo_group`                                                                                        | Groups: list, info, members with roles, invite links; create, rename, members, deputies, owner, settings, leave.                       |
| `zalo_get_group_joins`, `zalo_list_join_requests`, `zalo_review_join_requests` ✎, `zalo_get_labels` | Join log, join requests and chat labels.                                                                                               |
| `zalo_contacts`                                                                                     | Friends, profiles, find by phone or username, last online, friend requests, aliases, blocking.                                         |
| `zalo_board`                                                                                        | Group notes, polls and reminders: read, create, vote, edit, remove.                                                                    |
| `zalo_account`                                                                                      | Own profile, settings, devices and avatars; update them.                                                                               |
| `zalo_business`                                                                                     | Quick replies, auto replies, product catalogs, bank accounts.                                                                          |
| `zalo_call_api`                                                                                     | Any other zca-js method by name, with `method: "list"` and `"describe"` to find it. Methods that would expose the session are refused. |

`threadId: "self"` (or `"me"`, `"cloud"`) means the account's own cloud chat ("Cloud của tôi"), handy for notes and
tests. Its history is on Zalo's server, like a group's.

**Confirmation.** A call that changes something returns a draft (as an error) until it is called again with
`is_user_confirm: true`. The agent shows the draft to the user and confirms only after the user agrees. An
unattended bot sets `"confirmWrites": false` in `~/.zalo-agent-cli/mcp-config.json`; `zalo_send_file` then sends
only files already in `~/.zalo-agent-cli/outbox/`, so a crafted prompt cannot mail out other files. With
confirmation on, approved files are copied into that folder and sent from there.

Other settings in that file: `"disabledTools": ["zalo_call_api", ...]` hides tools, and `media.allowedHosts` adds
hosts that downloads may use. Downloads follow redirects only between Zalo's own media hosts (`zdn.vn`, `zadn.vn`,
`dlfl.vn`, `flchat.vn`, `zalo.me`, `zaloapp.com`).

**Errors** come back as `Error: <what went wrong>` and `Fix: <what to do>`, for example a dead session (Zalo code
600), a missing permission, or a wrong id.

**Group history.** Zalo removed the old group history endpoint, so group reads use Zalo's cloud message service
(zca-js 2.4 `getCloudMessage`, 50 messages a page). `zalo_get_history` on a group asks Zalo first and stores what
it gets; `source: "local"` reads only what the server has stored.

Reactions contacts put on messages reach `zalo_get_messages` as entries with `type: "reaction"`,
`text: null` and a `reaction` object: `name` (heart, like, haha...), `emoji`, `code` (Zalo's own),
`removed` (the contact took it back) and `targetMsgId` / `targetCliMsgId` (the message reacted to).
Reacting needs both ids of the target, so every message now carries `cliMsgId`; the tool looks it up
when the caller passes only `msgId`.

Zalo confirms a file upload (anything but jpg, png, webp, gif) only over the live connection; without that
confirmation the tool fails after 60 seconds and nothing is sent.

The one-shot `msg send-file` command has no live connection of its own, so a file fails at once with
that explanation. `--listen` opens one for the send, but Zalo keeps one Web connection per account:
it disconnects any other session, and a running `mcp start` exits. With an MCP server running, send
files through `zalo_send_file`.

Group joins are recorded with their exact time while the server is connected and kept in
`~/.zalo-agent-cli/group-joins.jsonl`. Zalo's member list has no join date, so members who joined
earlier, or while the server was offline, are not in it.

For DMs, the read tools serve messages this server captured itself: live over the connection, plus
Zalo's replay of recent messages each time it connects. There is no API to ask Zalo for a DM's
history later, so a message that arrives while the server is down (a restart, an update, another
Zalo Web session holding the connection) is only seen if that replay brings it back. Each read
result therefore carries `sync`: `complete: false` lists the outages the replay did not cover, and
a caller must not conclude from it that a contact did not reply. Messages recovered by the replay
also go to the live feed, flagged `recovered: true`. History is kept in
`~/.zalo-agent-cli/history.jsonl` (30 days) and the outages in `~/.zalo-agent-cli/sync-state.json`,
so a restart neither wipes history nor goes unnoticed.

## Where data lives

Sessions and settings stay on your machine under `~/.zalo-agent-cli/` (accounts, credentials,
MCP config, downloaded media, captured message history). Zalo Official Account credentials live in `~/.zalo-agent/`. The
folder names are kept from earlier builds so accounts that are already signed in stay signed in.

Nothing is sent anywhere except Zalo itself, a webhook or proxy you configure, and `qr.sepay.vn`
when you ask for a bank-transfer QR image.

## Development

```bash
npm ci
npm run check        # typecheck, lint, format check, tests
npm run format       # rewrite src/ with Prettier
npm run build        # compile to dist/ for the npm package
node src/index.ts --version    # run from source
node src/index.ts mcp start    # MCP server from source
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

MIT, see [LICENSE](LICENSE).
