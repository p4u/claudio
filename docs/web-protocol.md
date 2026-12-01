# `claudio web` browser protocol, version 2

This is the contract between the server (`addons/web/src/`) and the browser app (`addons/web/web/app/`). Both
are built from it in parallel; neither side may add, rename or reshape a message without
changing this file first. Derived from `docs/specs/2026-11-08-web-ui-design.md`
(§Browser protocol, §Session model, §Spawn composition) and, for version 2,
`docs/specs/2026-11-09-core-addons-design.md` (§Web protocol v2). Where the spec is silent,
the decision is marked **(decided here)**.

Version 2 replaces the proxy and plugin ops of version 1 by generic addon ops (`addons.*`, §5):
the server knows no proxy or plugin, it renders what the addons (docs/addons.md) hand it.

A version-1 page reloads once on the version-2 hello (§3.1) and then speaks version 2. The
version-1 ops and args (`proxy.*`, `plugins.*`; `proxy`, `first_party`, `skip_plugins`) answer
`"unknown op"` and `"bad request: …"`; its Session fields (`proxy`, `proxy_known`,
`first_party`), snapshot field and events (`profiles`, `plugin_status`) are gone. Version 1's text
is in git history.

The custom env ops (`env.*`, §5) were added within version 2: they are additive, and the page
and the server ship together (`docs/specs/2026-11-15-custom-env-design.md`). An older server
answers them `"unknown op"`, which the page shows. The Session's `parent`,
`session.shell`'s `parent` and `session.parent` were added within version 2 as well, and are
additive.

## 1. HTTP surface

| Method and path | Cookie | Origin check | Answer |
|---|---|---|---|
| `GET`/`HEAD` `/`, `/index.html`, any embedded asset path | no | no | the asset; `404` when unknown |
| `POST /api/login` body `{"token":"<64 hex>"}`, `{"password":"<8–1024 bytes>"}` or `{"ticket":"<64 hex>"}` (≤ 4 KiB) | no | yes | `204` + `Set-Cookie`; `401` wrong token or password, a ticket that is unknown, spent or expired, or a token or ticket from a non-local request with `--remote`; `429` locked; `400` bad body (not exactly one of the three fields, or a password without `--remote`); `413` too large; `503` no hashing slot within 2 s (does not count) |
| `POST /api/logout` | yes | yes | `204` + an expiring `Set-Cookie` |
| `GET /api/me` **(decided here)** | yes | no | `204`: the cookie is live (the page asks this at load when the URL has no token). `401` without one, body `{"login":[…]}`: the methods this request may use, `"token"` and/or `"password"` (below) |
| `GET /ws` (WebSocket upgrade) | yes | yes | `101`; `503` past 16 tabs **(decided here)** |
| any other `/api/*` | yes | for non-GET | `404` once authenticated |

Checks run in this order on every request: `Host` not accepted → `421`; a method other than
`GET`/`HEAD`, or any WebSocket upgrade, without an accepted `Origin` → `403`; `/ws` or
`/api/*` (but `/api/login`) without a live session cookie → `401`.

**Local requests (`--remote`).** A request is local when its TCP peer (from the connection,
never a header; `::ffff:127.0.0.1` counts as `127.0.0.1`) is a loopback address **and** its
`Host` is one of the loopback forms at the listen port: `127.0.0.1:<port>`,
`localhost:<port>`, `[::1]:<port>`, or the listen address itself when it is loopback. With
`--remote` the token is accepted from local requests only; the password from any request.
Without `--remote` every request may use the token and there is no password login.
`/api/me`'s 401 lists `["token"]` without `--remote`, `["token","password"]` for a local
request with it, `["password"]` for any other request.

- Without `--remote`, accepted `Host` values: the `--listen` address itself (e.g.
  `127.0.0.2:<port>`), `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>` (each also
  without the port when it is 80), every `--allow-host NAME` as `NAME` or `NAME:<port>`, and
  every `--allow-host NAME:PORT` as exactly that, compared case-insensitively.
- With `--remote` (TLS only, one port): the loopback forms above, the listen address when it
  is a specific one (never `0.0.0.0`/`[::]`), any IPv4 or bracketed IPv6 literal that is
  neither unspecified nor multicast, this machine's host name and `<first label>.local`, and
  each `--allow-host` name; all at the listen port, and also bare when the port is 443.
- Accepted `Origin`: `https://` (and, without `--remote`, `http://`) followed by an accepted
  Host value, nothing after it. `null` is refused.
- Cookie: `claudio_web=<64 hex>; Max-Age=34560000; HttpOnly; SameSite=Strict; Path=/`, plus
  `; Secure` when the server runs with `--remote` or with any `--allow-host`. Server-side sessions:
  30 days idle, kept across restarts, at most 64 (the least recently used goes).
- Login limits, taken **before** a token is compared or a password hashed (a reservation,
  so concurrent attempts cannot all pass): 5 attempts per peer per 60 s (every loopback
  address is one peer; an IPv4 address is one, an IPv6 address counts as its /64), 30 per
  60 s over all peers for password attempts and non-local token attempts (local token
  attempts are exempt), at most 1024 peers tracked. A successful login gives its attempt
  back; a failed one counts for 60 s; past a limit the answer is `429` without any check.
  Password checks run at most 4 at once; one that waits 2 s for a slot answers `503` and
  does not count. Only requests that passed the Origin check count.
- Headers on every response, errors included:
  `Content-Security-Policy: default-src 'self'; script-src 'self'[ 'sha256-<import map>']; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
  `Cache-Control: no-store` on `/`, `/index.html` and `/api/*`; `Cache-Control: no-cache` plus
  an `ETag` on every other asset.
- With `--remote` no `Strict-Transport-Security` header is sent (it would stop a browser from
  accepting the self-signed certificate later).
- **(decided here)** The one inline script allowed is `index.html`'s
  `<script type="importmap">`: an import map cannot be loaded from a file, and the vendored ES
  modules import bare specifiers. `build.rs` puts the SHA-256 (base64) of the map's exact text
  in the CSP. No other inline script, no `eval`, no inline event handlers.
- The token never travels in a query string. The page reads it from the fragment
  (`#t=<token>`), posts it to `/api/login`, then removes the fragment with
  `history.replaceState`.

**Sign-in tickets.** A `claudio` that opens a browser on this machine (`claudio web`,
`--foreground`, `--app`) signs it in with a single-use ticket, never the token in argv. The
ticket body is additive: the protocol stays version 2.

- **Minting** (by that `claudio`). The ticket is 32 random bytes as 64 lowercase hex. Minting
  makes `<runtime>` and `<runtime>/web-tickets` private (0700, ours, not a symlink; `<runtime>`
  is the runtime dir the daemon socket is in, which the CLI and the service the daemon runs
  share), removes the files there older than 30 s and the oldest beyond 15 (so at most 16 are
  live), then creates the empty file `<runtime>/web-tickets/<SHA-256 hex of the ticket>` with
  `O_CREAT|O_EXCL|O_NOFOLLOW`, mode 0600. A server start removes the expired ones too.
- **The redirect file.** The browser is opened on `file://<runtime>/web-open/<32 hex>.html`
  (0600, written atomically in a directory checked as above), whose whole text is
  `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=URL"><title>claudio</title><a href="URL">Open claudio</a>`
  and a newline, where URL is `<base URL>#k=<ticket>`. The base URL is `http://<listen>/`, or with
  `--remote` `https://127.0.0.1:<port>/` (`https://[::1]:<port>/` for `[::]`, the address itself
  when it is loopback). URL holds only a scheme, an IP literal, a port, `/`, `#k=` and hex:
  nothing in it needs escaping. Redirect files older than 60 s go at each one written and at a
  server start; at most 16 are kept. Only a browser that cannot read the runtime dir is given
  `<base URL>#k=<ticket>` in argv instead, and `claudio` says "this browser is sandboxed: the
  sign-in link is visible to other users of this machine for up to 30 s". That is an app
  window's browser whose path, or where it resolves, is under `/snap/`, is the snap launcher, or
  is in a flatpak `exports/bin`; and, on Linux, a default browser whose desktop entry (the one
  `xdg-mime query default text/html` names, asked without a shell within 3 s) is a snap's or a
  flatpak's: the first `applications/<id>` in the XDG data directories is under
  `/var/lib/snapd/desktop` or a flatpak `exports/share`. A default browser that cannot be found
  out gets the redirect file. A specific non-loopback `--remote` address has no base URL: no
  ticket is minted, and the page asks for the password.
- **Redeeming** `{"ticket": T}`, in this order: (1) the rate-limit slot, taken as a token
  attempt takes it (`429` when full: nothing below runs and the ticket is untouched); (2) with
  `--remote`, a request that is not local gets `401` and the ticket file is not touched; (3) `T`
  not 64 lowercase hex: `401`; (4) `<runtime>` and `<runtime>/web-tickets` checked as at
  minting, on every redeem (an error: `401`, and an ERROR log naming the path); (5) the file
  must be a regular file owned by the server's uid with an mtime from 30 s ago to 2 s ahead,
  else `401`, and a file that fails is removed; (6) removing the file must succeed: the other
  of two racing attempts gets `401`; (7) the slot is given back and the session made as a token
  login makes it (a cookie the request came with loses its session). Every `401` keeps its
  slot. A ticket is found by its hash, never compared as a string.
- **The page**, on a fragment that starts with `#k=`: anything but exactly
  `#k=<64 lowercase hex>` is a refused ticket, and no request is made. Otherwise it posts
  `{"ticket": …}` (also with a live cookie, so the ticket is spent), then clears the fragment
  with `history.replaceState`, also when the request throws. `204` starts the app; `429`
  shows "Too many attempts: wait a minute."; any other answer, a thrown request or a refused
  fragment asks `/api/me`: `204` starts the app, a 401 that offers the password shows the
  password form, anything else shows "This sign-in link has expired. Run `claudio web` again."

## 2. WebSocket framing

One socket per browser tab, `ws://<host>/ws` (`wss://` with `--remote` or behind a TLS proxy; the page picks the scheme from its own URL).

- Text frames: one JSON object each, UTF-8. Client → server text frames ≤ 128 KiB, so a
  request carrying a 64 KiB text (`session.paste`, `session.spawn`'s `prompt`, `snippets.save`)
  fits with its JSON envelope and escaping, and an oversized text gets its op's `"too large"` /
  `"bad request"` answer instead of a close.
- Binary frames: `kind (1 byte) ‖ session uuid (16 bytes, RFC 4122 byte order) ‖ payload`.
  - `0x01` server → client: PTY output of a session the tab is attached to. The first `0x01`
    frame after an `attached` event for that session is the screen snapshot (reset the
    terminal, then write it).
  - `0x02` client → server: keyboard/mouse input for a session, payload ≤ 64 KiB (frame ≤
    65 553 bytes). Input for an unknown or not-running session is dropped silently.
- Server → client frames are at most 1 MiB + 17 bytes; the client accepts up to 2 MiB.
- Close codes (**decided here**): `1009` a client frame over its limit; `1003` a text frame
  that is not a JSON object with `"t":"req"`, or a binary frame shorter than 17 bytes or of a
  kind other than `0x02`; `1013` the tab's outgoing queue passed 8 MiB (the client reconnects
  and gets a fresh snapshot); `1001` the server is shutting down.
- At most 64 requests in flight per tab; more answer `ok:false, error:"busy"` **(decided
  here)**.

## 3. Messages

### 3.1 On open (server → client)

```json
{"t":"hello","v":2,"version":"0.9.0","features":[]}
{"t":"snapshot","hosts":[Host],"sessions":[Session],"layout":Layout,"order":["<uuid>"]}
```

`features` is reserved for later minor additions (empty in v2); clients ignore unknown entries.
Right after the snapshot the server replays, in this order **(decided here)**: one
`host_stats` per host with stats, one `lens` and one `latex` per session with a non-empty item
list, one `claude` per host with an open offer (`offer_install`/`offer_update`) or a running
install/update.

If `hello.v` is not `2`, the page shows "server updated" and reloads once
(`sessionStorage["claudio.reloaded"] = "1"`); a second mismatch in a row shows the message
without reloading. The flag is cleared after a matching hello.

### 3.2 Requests and replies

```json
{"t":"req","id":7,"op":"session.kill","sid":"6f1c…"}
```

The shape: `{"t":"req","id":<u32>,"op":"<name>", …args}`. Args are top-level keys next to
`t`, `id` and `op`. An argument named `id` would collide with the request id, so **every
session id argument, and every session id in an event, is named `sid`** **(decided here; the
spec wrote `{id}`)**. The Session DTO itself keeps `id`.

Replies: `{"t":"res","id":<u32>,"ok":true,"data":<value>}` or
`{"t":"res","id":<u32>,"ok":false,"error":"<text>"}`. Replies may arrive in any order.

### 3.3 Events (server → client)

`{"t":"ev","ev":"<name>", …fields}`; see §6.

## 4. DTOs

All strings the server sends were sanitized by the daemon (`text::sanitize` or
`daemon::git` sanitizing) and are still untrusted: render as text unless §7 says otherwise.
Field order is not significant. No DTO ever carries a token, a plugin env value, `Spawn.env`,
a socket path or a hook token. The one exception (owner decision): the reply of `env.list`
(§5) carries the custom env values the person typed in the Environment menu; an addon's env
(proxy tokens, plugin env) never reaches the page.

### Session

| Field | Type | Meaning |
|---|---|---|
| `id` | string (uuid) | manager session id |
| `host` | string | `"local"` or an ssh alias |
| `kind` | `"claude"` \| `"shell"` | |
| `parent` | string (uuid) \| null | the claude session a terminal was opened beside (`session.shell` with `parent`); null for every other session, for a terminal whose session is gone, and from a server before it **(decided here)** |
| `cwd` | string | |
| `name` | string \| null | user-given name |
| `title` | string \| null | terminal title (claude sessions only) |
| `label` | string | the TUI's label rule: `name`, else `title` (claude, not empty, not `"Claude Code"`), else the cwd's last component (claude) or `"term"` (shell); ≤ 200 chars |
| `state` | `"starting"` \| `"working"` \| `"needs_approval"` \| `"needs_input"` \| `"idle"` \| `"error"` \| `"exited"` \| `"unknown"` | `unknown` while its host is disconnected |
| `state_since` | number | Unix seconds when the server saw `state` start **(decided here)** |
| `attention` | Attention \| null | what it waits for; null unless `state` is `needs_approval` or `needs_input` and its daemon has the `attention` feature |
| `claude_session_id` | string \| null | the conversation id |
| `model` | string \| null | short model name |
| `context_tokens` | number \| null | |
| `output_tokens` | number \| null | |
| `turns` | number \| null | |
| `branch` | string \| null | |
| `git` | GitStatus \| null | |
| `created_at` | number | Unix seconds |
| `pid` | number \| null | |
| `dormant` | bool | journaled, no process (`pid` null and `state` `exited`): offer *Resume*, never auto-respawn |
| `launch` | `{"known": bool, "choice": LaunchChoice \| null}` | how it was launched: `choice` null is direct; `known` false when neither web-state.json nor the TUI's state.json knows (a session started elsewhere: it is never restarted direct, see `session.respawn`) |
| `segments` | [Segment] | its addons' status segments, by priority (lower first) |
| `ephemeral` | bool | always false (ephemeral sessions are not listed) |
| `prompt_pending` | bool | an opening prompt waits to be pasted **(decided here)** |

### Attention

`{"seq": number, "kind": string, "message": string, "tool": string|null, "detail": string|null}`.
`seq` ≥ 1, growing per emitted attention for the life of the session's process. `kind` is one
of `permission_prompt`, `worker_permission_prompt`, `elicitation_dialog`,
`elicitation_url_dialog`, `idle_prompt`, `agent_needs_input`, `session_start`, `ask_user_question` (state `needs_input`;
`message` is the question, `detail` its options joined with ` · `) or `plan_approval` (state
`needs_approval`; never approvable through `session.approve`) (≤ 64 bytes). A client that does not
know a kind shows its `message` as for any other.
`message` ≤ 512 bytes, `detail` ≤ 1024 bytes, all one line. `tool`/`detail` are best effort
(the most recent tool call; may differ from the prompting one in a parallel burst) and are set
only for the approval kinds and the two kinds above. Show `message` first.

### GitStatus

`{"head": string, "detached": bool, "upstream": bool, "ahead": n, "behind": n, "staged": n, "unstaged": n, "untracked": n, "conflicts": n}`
(exactly `proto::GitStatus`).

### Host

| Field | Type | Meaning |
|---|---|---|
| `name` | string | `"local"` or the ssh alias |
| `connected` | bool | |
| `connecting` | bool | an attempt (bootstrap, ssh, handshake) runs |
| `error` | string \| null | last failure: for ssh, the last 3 sanitized stderr lines; kept until the next attempt |
| `outdated` | bool | the daemon is older than this claudio and was left running because it was busy; the server reconnects once it is idle (checked every 120 s) |
| `hostname`, `os`, `arch` | string \| null | from the daemon's Welcome |
| `claude` | `{"path": string, "version": string}` \| null | null: claude is not installed there |
| `features` | [string] | the daemon's features: `lens`, `search`, `last_prompt`, `attention`, `worktree`, and `addon:<name>` for each addon it runs ops for |
| `version` | string \| null | the daemon's claudio version |
| `forward_agent` | bool | the host is in `config.toml`'s `[ssh] forward_agent`: its bridge ssh asks for agent forwarding (`-o ForwardAgent=yes`). Whether a forwarded agent is live there is not known to the server. Always `false` for `"local"` |

### Layout **(decided here)**

`{"grid": 1|2|4, "panes": [uuid|null …] (exactly grid entries), "focus": 0..grid-1}`.
Default `{"grid":1,"panes":[null],"focus":0}`. Stored in `web-state.json`, shared by all
browsers.

### Others

- DirEntry `{"name","dir","git": string|null,"claude_at": n|null,"symlink","hidden"}`
  (`claude_at` is always null today; `git` is filled for folders only; a listing is folders
  first, by name case-insensitively, and `truncated` says entries were left out);
  ProjectDir `{"path","modified","git","symlink","hidden"}`; ClaudeSession
  `{"id","title","last_prompt","modified","messages"}`; Answer `{"prompt","text"}`;
  GitLogPage, GitCommitInfo, GitPatch, GitWorktreeStatus: exactly the `proto.rs` structs.
- GitWorktreeStatus `{"root","branch": string|null,"files":[{"path","old_path": string|null,"index","worktree","added": n|null,"removed": n|null}],"truncated"}`.
  `index`/`worktree` are one status letter each: `.` unchanged, `M`, `T`, `A`, `D`, `R`, `C`,
  `U` (unmerged), `?` (untracked: both `?`). `added`/`removed` sum the staged and unstaged
  counts; null for binary or untracked files. Paths are relative to `root`.
- SearchHit `{"host","conversation","cwd","modified","title","snippet","matches"}`.
- Extension `{"name","description","enabled": bool,"source": "builtin"|"external"|"addon","addon": string|null,"refused": string|null,"lenses":[{"name","kind":"tag"|"fence"}],"actions":[{"id","title","input": string|null}]}`
  (`addon`: the addon whose row it is; its details come from `addons.rows`).
- ActionResult `{"kind":"document","title","markdown"}` | `{"kind":"notice","text"}` |
  `{"kind":"paste","text"}` | `{"kind":"list","title","items":[{"label","detail": string|null,"result": ActionResult}]}` |
  `{"kind":"resume","host","cwd","conversation"}`.

### Addons **(version 2)**

Every string here comes from an addon. The server cleans it before it is sent (control and
format characters removed, one line, at most 4096 bytes; a segment at most 64 characters, a
checklist at most 256 items, a panel over 64 KiB encoded replaced by an error page) and the
page renders it as text (§7). No addon DTO carries an env value or a token (the custom env of
`env.list` is the person's, not an addon's).

- Segment `{"addon","id","text","tone": "ok"|"warn"|"hot"|"muted"|"accent","priority": 0-255}`.
- LaunchOption `{"id","label","group","default": bool,"detail": string|null}`: one entry of a
  select; options of one `group` share a select (the group `Proxy` is the proxy profiles).
- LaunchSelect `{"pick": "default"|"direct"|"option","addon"?,"option"?,"flags":[string]}`:
  what the member asked for; `addon`/`option` only with `"pick":"option"`; `flags` are the
  labelled flags' `name`s (below) the member turned on.
- LaunchChoice `{"addon","option","flags":[string]}`: what a session was launched with.
- AddonDecl `{"name","panels":[{"id","title","windows":[string],"key": string|null}],"launch_options":[LaunchOption],"launch_flags":[{"name","label"}]}`:
  `windows` the time windows a panel request may name (the first is the default), `key` the
  TUI's default key spec (informative); `launch_flags` the switches the wizard shows as
  checkboxes (`name` is what goes into `LaunchSelect.flags`).
- Panel `{"title","pages":[{"title","blocks":[Block]}],"actions":[PanelAction],"updated": number|null}`
  (`updated`: Unix seconds the data was fetched).
- Block, by `kind`: `{"kind":"text","text","tone"?}`, `{"kind":"key_values","items":[[k,v]]}`,
  `{"kind":"table","header":[string],"rows":[[string]]}`,
  `{"kind":"gauge","label","used": n,"limit": n,"resets": string|null}`,
  `{"kind":"bars","label","series":[[label, n]]}`.
- PanelAction `{"id","label","key": string|null,"confirm": string|null}` (`confirm`: ask
  this first).
- Checklist `{"id","revision","title","intro","items":[ChecklistItem]}`; ChecklistItem
  `{"id","label","detail": string|null,"section": string|null,"on": bool}` (a `section` heading
  is printed when it changes). A save names the `revision` it saw.
- ExtensionRow `{"addon","name","description","on": bool,"refused": string|null,"details":[string],"setup": string|null}`
  (`setup`: the id of the checklist that sets it up, of the same addon).
- Notice `{"text","level": "info"|"warn"|"error"}`.
- EnvVar `{"name","category","description"}`: a documented Claude Code variable (the embedded
  catalogue; `category` one word such as `model`, `auth`, `network`; `description` ≤ 160
  characters, saying when a flag is presence-only). EnvRefused `{"name","reason"}`: a name the
  menu refuses, and why. EnvEntry `{"name","value"}`: one custom env variable as stored
  (`value` the raw text, newlines and tabs included).

## 5. Ops

`→` gives the `data` of a successful reply. `{}` is an empty object. Every op not listed
answers `ok:false, error:"unknown op"`. Args failing to parse answer `"bad request: <why>"`.
A `sid` naming no session the server knows answers `"no such session"`. A `host` naming no
known host answers `"no such host"`; a known but disconnected one `"not connected"`.

### Hosts

| Op | Args | → | Notes |
|---|---|---|---|
| `hosts.list` | — | `{"hosts":[Host]}` | |
| `hosts.candidates` | — | `{"hosts":[string]}` | MRU then `~/.ssh/config` aliases, without connected ones |
| `hosts.connect` | `host` | `{"host":Host}` once connected | ssh `BatchMode=yes`; failure: the last 3 sanitized ssh stderr lines (or the bootstrap error). `"local"` answers `"local is always connected"` |
| `hosts.disconnect` | `host` | `{}` | drops the host: `session_removed` for its sessions, then `host_removed`. `"local"` answers `"cannot disconnect local"` |
| `hosts.forward_agent` | `host`, `on` (bool) | `{}` | adds `host` to `[ssh] forward_agent` (`on`) or removes it. When that changed the file: a connected host is reconnected (its sessions keep running; the UIs re-attach as after a dropped connection), any other known host gets a `host` event; a host mid-connect keeps its attempt, and the next one uses the new value. Any host string `hosts.connect` takes, known or not. `"local"` answers `"local has no ssh connection"`; a config the edit cannot make answers `"could not save: <why>"` |

### Sessions

| Op | Args | → | Notes |
|---|---|---|---|
| `session.attach` | `sid`, `rows`, `cols` (1..=1000) | `{}` | then an `attached` event and the snapshot. First subscriber of the session: the server attaches at `rows`×`cols`; later ones: the server re-attaches at the session's current size (no resize), so every subscribed tab gets a fresh `attached` + snapshot |
| `session.detach` | `sid` | `{}` | the server detaches from the daemon when the last subscriber leaves |
| `session.resize` | `sid`, `rows`, `cols` | `{}` | send only from the focused pane, debounced 250 ms, never in reply to `attached` |
| `session.spawn` | `host`, `cwd`, `rows`, `cols`, `launch?` (LaunchSelect; default `{"pick":"default"}`), `defer?` ([{`addon`,`id`}], ≤ 16), `resume?` (conversation id), `name?`, `prompt?` (≤ 64 KiB) | `{"sid":uuid}` or `{"review":{"addon","id","revision"}}` | `launch` names a registered addon and one of its options, and only labelled flags (else `"bad request: launch: …"`); flags without an addon's option in effect answer `"bad request: launch: flags need an addon's option"`. An addon that cannot launch as asked fails it (never direct). The addons prepare the launch within 25 s; when one needs a checklist reviewed first, nothing is started and the reply is `review` (below). With `prompt`, the session's `prompt_pending` is true until the server pasted it (or gave up after 60 s with a `notice`) |
| `session.shell` | `host`, `cwd`, `rows`, `cols`, `name?`, `parent?` (uuid) | `{"sid":uuid}` | a terminal tab (login shell). `parent` is the claude session on `host` it belongs to (the rail nests it under that session): it must name one, else `"bad request: parent: …"` |
| `session.respawn` | `sid`, `fresh` (bool), `rows`, `cols`, `launch?` (LaunchSelect) | `{"sid":uuid}` | resume unless `fresh`. Without `launch`, the server launches it as it was (its `launch.choice`); when it does not know (`launch.known` false, a claude session): `"launch unknown"`, and the UI asks (the launch options, pre-selecting the default) and sends again with `launch`. A respawn never waits for a review |
| `session.parent` | `sid` (a terminal), `parent` (uuid) | `{}` | puts a terminal under a claude session on its host, as if opened beside it (a terminal opened before `parent` existed). `"bad request: sid: not a terminal"` / `"bad request: parent: not a claude session on this host"` **(decided here)** |
| `session.kill` | `sid` | `{}` | |
| `session.rename` | `sid`, `name` (string ≤ 200 chars, or null to clear) | `{}` | |
| `session.paste` | `sid`, `text` (≤ 64 KiB), `submit` (bool) | `{}` | wrapped in bracketed paste; `ESC[201~` and C0 controls other than `\t`/`\n` removed (CR/CRLF become `\n`); `\r` after it when `submit`. `"too large"` past 64 KiB |
| `session.approve` | `sid`, `decision` (`"approve"`\|`"deny"`), `attention_seq` (number) | `{}` | accepted only when the server's state is `needs_approval`, its attention kind is `permission_prompt`/`worker_permission_prompt` and its seq equals `attention_seq`: `approve` sends `\r` (Enter), `deny` sends `ESC`. Else `"stale"`, or `"not a permission prompt"` for another kind with the right seq. On a host without the `attention` feature: `attention_seq` must be `0` |
| `session.order` | `sids` ([uuid]) | `{}` | the board order; saved, and sent to the other tabs as `order` |

**Review (decided here).** A `review` reply means addon `addon` wants checklist `id` (at
`revision`) reviewed before this launch. The server keeps nothing of it. The page shows
`addons.checklist {addon, checklist: id}` and then: *Save* → `addons.checklist.save` and the same
`session.spawn` again; *Skip* → the same `session.spawn` with `{addon, id}` added to `defer`
(the addon leaves that checklist's part out of this launch only); *Cancel* → nothing is sent.

### Files and conversations

| Op | Args | → |
|---|---|---|
| `fs.list` | `host`, `path` | `{"path","entries":[DirEntry],"truncated"}` |
| `fs.projects` | `host`, `limit?` (default 50) | `{"dirs":[ProjectDir]}` |
| `claude.sessions` | `host`, `cwd` | `{"cwd","sessions":[ClaudeSession]}` (newest first) |
| `reader.answers` | `sid` | `{"answers":[Answer]}` newest first |
| `reader.last_prompt` | `sid` | `{"prompt": string\|null,"cut": bool}` |
| `search` | `query` | `{"hits":[SearchHit],"failed":[{"host","error"}],"truncated": bool}` |

`search` asks every connected host with the `search` feature, one request per host at a time
(queued; 10 s deadline counting the wait); a host answering `search busy` is asked once more
after 500 ms, then listed in `failed`. Hits are merged newest first.

### Git (read-only)

| Op | Args | → | Notes |
|---|---|---|---|
| `git.status` | `sid` | GitWorktreeStatus | needs the host's `worktree` feature, else `"unsupported by this host's daemon"` |
| `git.worktree_diff` | `sid`, `path`, `staged` | GitPatch | `path` exactly as `git.status` listed it; anything else: `"no such path"` |
| `git.log` | `sid`, `all?`, `skip?`, `limit?` (default 100, ≤ 500) | GitLogPage | |
| `git.commit` | `sid`, `oid` (full hash) | GitCommitInfo | |
| `git.diff` | `sid`, `oid`, `file?` (index into the commit's `files`) | GitPatch | whole commit without `file` |

### Snippets, extensions

| Op | Args | → | Notes |
|---|---|---|---|
| `snippets.list` | — | `{"snippets":[{"name","text"}]}` | |
| `snippets.save` | `text` (≤ 64 KiB), `name?` | `{"name"}` | without `name`: stored under the slug of the text, never replacing (`-2`, `-3`… when taken). With `name`: stored under `slug(name)` (same slug rules as the TUI) and an existing snippet of that name is replaced; the reply's `name` is that slug. These are the prompts the Compose editor's "Saved" library lists |
| `snippets.delete` | `name` | `{}` | `name` must be the name of an existing snippet as `snippets.list` returns it (slug characters only: no `/`, `..`, hidden or non-`.md` file); anything else `"bad request: name: …"` |
| `extensions.list` | — | `{"extensions":[Extension]}` | registry order |
| `extensions.toggle` | `name`, `on` | `{}` | writes `[extensions] name = on` in config.toml; applies to new sessions. An addon's row goes the way of `addons.row_action` `toggle` |
| `extensions.action` | `ext`, `action`, `input?`, `sid?` | `{"result":ActionResult}` | external extensions only; a built-in answers `"not an external extension"` (search and snippets are UI features) |
| `extensions.render` **(decided here)** | `lens`, `kind` (`"tag"`\|`"fence"`), `source` | `{"inline": string\|null,"block":[string]\|null}` | an external lens item rendered by its program, as the TUI's reader does; both null when it has no rendering |

### Addons **(version 2)**

`addon` must name a registered addon (else `"bad request: addon: no such addon"`); `panel`,
`action`, `checklist` and `name` match `[a-z0-9-]{1,64}` (a panel or checklist id is passed as
`panel` or `checklist`: an arg named `id` would be the request's, §3.2); `sid`, where given, must name a session the server knows
(`"no such session"`). A session-bound request carries only `sid`: the server finds the
session's launch and conversation in its own state and hands the addon those, never anything
the page sends (an extra arg answers `"bad request: …"`).

| Op | Args | → | Notes |
|---|---|---|---|
| `addons.list` | — | `{"addons":[AddonDecl]}` | registry order; addons with neither panels, launch options nor launch flags are left out |
| `addons.panel` | `addon`, `panel` (its id), `page?` (≥ 0), `window?` (one of the panel's `windows`), `sid?` | Panel | 10 s; past it, or when the addon fails, an error page (one `text` block saying why) |
| `addons.action` | `addon`, `panel`, `action`, `sid?` | Notice | 15 s, then `"<addon>: the action timed out"`; the addon's refusal is the error |
| `addons.checklist` | `addon`, `checklist` (its id) | Checklist | `"no such checklist"` when the addon has none (yet) |
| `addons.checklist.save` | `addon`, `checklist`, `revision`, `answer`: `{"off":[item id]}` (≤ 256 ids of ≤ 128 bytes, each one of the checklist's) \| `"defer"` | `{}` | `"stale"` when the checklist's revision is no longer `revision` (the page reads it again); `"defer"` puts it off for this server run. 15 s |
| `addons.rows` | — | `{"rows":[ExtensionRow]}` | registry order; `on`/`refused` as the registry has them (a name a core extension holds is refused) |
| `addons.row_action` | `addon`, `name`, `action`: `"toggle"` \| `"refresh"`, `on?` (bool; `toggle` only, required) | `{}` | `toggle` writes `[extensions] <name> = on` in config.toml, then tells the addon (a refused row answers `"refused: <why>"`); `refresh` has the addon refetch its rows' data. 15 s; then `extensions_changed` |

### Custom env

The person's env vars for the claude sessions this server (and the TUI on this machine)
launches (`app::env`): `scope` `"global"` (`config.toml [env]`, every session on every host) or
`"session"` (`session-env.json`, one open claude session, overriding a global var of the same
name). They apply at the session's next start, restart, respawn or recovery; a running claude is
never changed. Args use `deny_unknown_fields`. `sid` is required with `"session"` and refused
with `"global"` (`"bad request: sid: …"`); a `sid` naming no session answers `"no such
session"`, one naming a terminal `"not a claude session"`. A name is `[A-Za-z_][A-Za-z0-9_]{0,127}`
and not one of `env.catalogue`'s `refused`; a value is at most 8192 UTF-8 bytes with no control
character but newline and tab (the page turns `\r\n` into `\n` before it sends); a scope holds at
most 128 variables and 128 KiB of names and values. A refusal names the variable and the reason,
never the value.

| Op | Args | → | Notes |
|---|---|---|---|
| `env.catalogue` | — | `{"vars":[EnvVar],"refused":[EnvRefused]}` | the documented variables in name order, and the names the menu refuses with the reason |
| `env.list` | `scope`, `sid?` | `{"vars":[EnvEntry],"skipped": n}` | the valid entries in name order; `skipped` counts the entries of the file left out (not a string, a bad or refused name, a bad value, past a cap). A file that cannot be read lists as empty with `skipped` 0; the reason comes with the next write's error. The only reply that carries env values (§4) |
| `env.set` | `scope`, `sid?`, `name`, `value` | `{}` | sets or replaces `name`; errors: `"bad request: …"`, `"<name>: refused: <why>"`, `"<name>: value …"`, `"too many variables"`, `"environment too large"`, `"not a variable name (…)"` (a malformed name, never quoted), `"session-env.json is not readable: fix or delete it"`, `"session-env.json is full (8 MiB)"`, `"could not save: <why>"`. Logged at INFO as `web op` with the op, scope, sid and name, never the value |
| `env.unset` | `scope`, `sid?`, `name` | `{}` | removes `name` (absent: `{}` too); errors: `"bad request: …"`, `"not a variable name (…)"`, `"session-env.json is not readable: fix or delete it"`, `"could not save: <why>"`; logged like `env.set` |

No event: the dialog lists when it opens and after each of its own writes. `session.kill` and a
session's removal (`session_removed`) also drop its per-session env.

### Claude, layout

| Op | Args | → | Notes |
|---|---|---|---|
| `claude.update` | `host`, `install` (bool) | `{}` at once | progress and result come as `claude` events |
| `claude.skip` **(decided here)** | `host` | `{}` | closes that host's offer for this server run (state.json is never written) |
| `layout.save` | `layout` | `{}` | validated (§4); saved and sent to other tabs as `layout` |

## 6. Events

| `ev` | Fields | When |
|---|---|---|
| `host` | `host`: Host | any change of a host |
| `host_removed` | `name` | `hosts.disconnect` |
| `host_stats` | `host`, `cpu` (0–100), `mem_used`, `mem_total` | every ~2 s per connected host |
| `session` | `session`: Session | created or changed (the whole DTO) |
| `session_removed` | `sid` | killed, exited cleanly, or gone after a reconnect |
| `attached` | `sid`, `rows`, `cols` | to each subscribed tab, whenever the daemon (re)attaches; a pane sized differently shows the foreign size in its header and never answers with `session.resize` |
| `lens` | `sid`, `seq`, `items`: [{`tag`,`text`}] | the session's whole tag-lens list, oldest first (a host without the `lens` feature: its formulas as `latex` items) |
| `latex` | `sid`, `seq`, `formulas`: [string] | sent with every `lens`, the `latex` items' texts, same `seq` |
| `notice` | `text`, `level` (`"info"`\|`"warn"`\|`"error"`), `host`: string\|null, `sid`: uuid\|null | |
| `addons.changed` **(version 2)** | `addon` | the addon's segments, rows, launch options or an open panel changed: re-read what is shown of it (`addons.list`, `addons.rows`, an open panel). A session whose segments changed also gets a `session` event |
| `claude` | `host`, `phase` (`"offer_install"`\|`"offer_update"`\|`"installing"`\|`"updating"`\|`"done"`\|`"failed"`), `have`: string\|null, `want`: string\|null, `version`: string\|null, `tail`: string\|null (≤ 2 KiB) | install/update offers and progress |
| `order` | `sids` | another tab reordered |
| `layout` | `layout` | another tab saved a layout |
| `extensions_changed` | — | the registry changed (a toggle, or config.toml re-read): call `extensions.list` |

Seq rules for `lens`/`latex`: keep the list with the higher `seq`; a lower one is dropped;
after an `attached` event or a `session` event whose session was just (re)created
(`state` `starting`), any `seq` is taken.

## 7. Rendering rules the client must follow

- The terminal is the truth: xterm.js owns its canvas; Preact never re-renders it. OSC 52
  clipboard writes are ignored (no clipboard addon); links open only after `confirm()`.
- Markdown (answers, `document` action results): `marked` output through DOMPurify
  (`<script>`, `<style>`, `<iframe>`, `<form>`, `<input>`, `style=` and `on*=` forbidden).
- `<latex>` tags: KaTeX with `trust:false`, `maxSize: 20`, `maxExpand: 1000`,
  `throwOnError: true` (an error renders the source as `<code>`), `strict: "ignore"`. A tag
  alone on its line is display math, else inline. Tags inside code are text.
- ```` ```mermaid ```` fences: mermaid loaded on first use, `securityLevel: "strict"`,
  `htmlLabels: false`, `startOnLoad: false`; the SVG goes through DOMPurify's SVG profile.
  A diagram whose type is not available renders as a code block with a notice.
- Code fences: highlight.js (common languages), a copy button per block.
- Everything else from the server (labels, attention text, git text, hosts, and every addon
  string: segments, launch options, panels, checklists, rows, notices): text nodes only.
- Panel blocks: `text` a paragraph, `key_values` a two-column list, `table` an HTML table of
  text cells, `gauge` a label with `used / limit` and a bar, `bars` one bar per entry. Bars
  are `<div>`s whose width is a CSS percentage of the largest value (no SVG, no canvas, no
  inline script); `tone` maps to the theme's tokens (ok green, warn violet, hot coral, muted
  steel, accent teal).
