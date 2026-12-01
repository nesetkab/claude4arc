# claude4arc

[![npm](https://img.shields.io/npm/v/claude4arc)](https://www.npmjs.com/package/claude4arc)
[![CI](https://github.com/nesetkab/claude4arc/actions/workflows/ci.yml/badge.svg)](https://github.com/nesetkab/claude4arc/actions/workflows/ci.yml)

Let [Claude Code](https://docs.claude.com/en/docs/claude-code) use your real
[Arc](https://arc.net) browser: your tabs, your logged-in sessions, your
cookies. It also works in other Chromium browsers: Dia, Google Chrome, Brave,
Microsoft Edge, and Chromium. Claude works in background tabs, so it does not take over your
screen, steal focus, or show dialogs.

![claude4arc compared with ego-lite and Claude for Chrome on held-out tasks](bench/figures/heldout.png)

See [bench/](bench/README.md) for the method and its limits.

## Requirements

- macOS or Linux
- [Arc](https://arc.net), or another Chromium browser: Dia, Google Chrome,
  Brave, Microsoft Edge, or Chromium (Arc and Dia are macOS only)
- [Node.js](https://nodejs.org) 22 or later
- [Claude Code](https://docs.claude.com/en/docs/claude-code)

No npm dependencies.

## Install

There are three parts: the command-line tool with its native host, a browser
extension, and a Claude skill.

### 1. The command-line tool

```bash
npm install -g claude4arc
claude4arc install
```

`claude4arc install` does three things:

1. It writes a small launcher to `~/.arc-bridge/host-launcher.sh`.
2. It registers the native messaging host `com.arcforclaude.bridge` for every
   supported browser it finds in `/Applications`. Arc reads native hosts from
   Google Chrome's folder
   (`~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`), not
   from its own. On Linux it uses each browser's folder under `~/.config`
   (see [Linux](#linux)).
3. It links the Claude skill to `~/.claude/skills/claude4arc`. Pass
   `--no-skill` if you install the skill as a plugin (below).

### 2. The extension

Load it once in each browser you want Claude to use:

1. Open the extensions page: `arc://extensions` in Arc, `brave://extensions`
   in Brave, `edge://extensions` in Edge, and `chrome://extensions` in Dia,
   Chrome, and Chromium.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension` folder that
   `claude4arc install` prints.

### 3. The skill

`claude4arc install` already linked it. To get it as a Claude Code plugin
instead, which updates with `claude plugin update`:

```bash
claude plugin marketplace add nesetkab/claude4arc
claude plugin install claude4arc@claude4arc
claude4arc install --no-skill
```

### Check

```bash
claude4arc doctor
```

Every line should start with `ok`. Start a new Claude Code session so that it
loads the skill.

### Linux

`claude4arc install` registers the host for Google Chrome, Chromium, Brave,
Microsoft Edge, and Chrome for Testing when it finds the browser's command on
`PATH` or its profile folder (for example `~/.config/google-chrome`). It
honors `XDG_CONFIG_HOME`. Snap and Flatpak builds are untested: their
sandboxes usually block native hosts. Paste types the text instead of using the
clipboard, and reading PDFs needs `pdftotext` from `poppler-utils`.

### From a clone

For development, install from a clone so that your edits take effect at once:

```bash
git clone https://github.com/nesetkab/claude4arc.git
cd claude4arc
npm link
claude4arc install
```

## Use

Ask Claude to do something in Arc, for example "open my GitHub notifications
in Arc and summarize them". The skill loads by itself, and Claude runs short
commands like these:

```bash
claude4arc new news.ycombinator.com        # task 7 p1 | Hacker News | https://...
claude4arc 7 find comments                 # @41 link "311 comments" →item?id=...
claude4arc 7 click @41 -s                  # click, then print what changed
claude4arc 7 fill "text=Email" ada@example.com -- click "text=Sign up" -s
claude4arc 7 section "Return value"        # read one section of a document
claude4arc 7 finish                        # close the tabs Claude opened
```

For several tasks, `batch` runs one command chain per line in a single call.
It prints the start and end time of each line, keeps going after a failure,
and closes its tabs at the end (`batch --keep` gives each line its own tab and
leaves them open):

```bash
claude4arc batch <<'EOF'
form: goto https://example.com/signup -- fill "text=Name" Ada -- check "text=I agree" -- click "text=Submit" -s
docs: goto https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/at -- section "Return value"
EOF
```

`claude4arc run` executes a Node script against the Page API for loops and
extraction. `claude4arc help` prints the full API, and
[skill/SKILL.md](skill/SKILL.md) is what Claude reads.

## Several browsers

Each browser runs its own bridge. Claude uses Arc when Arc is running, then
Dia, Chrome, Brave, Edge, and Chromium, in that order. To choose a browser,
set `CLAUDE4ARC_BROWSER`:

```bash
CLAUDE4ARC_BROWSER=chrome claude4arc new https://example.com
```

`claude4arc prefer search` makes one browser the default while several are
open; `claude4arc prefer none` clears it.

A task stays in the browser where it started. `claude4arc status` lists the
connected browsers. The test suite passes in Arc and Chromium. Dia, Chrome,
Brave, and Edge use the same extension APIs, but have not been tested yet.

## Search

Search (by Office Commun) runs on WebKit and does not give
extensions the debugger, so claude4arc drives it differently:

- Clicks and keys are synthetic events. In Claude's background tabs the page's
  own listeners see them as trusted; in a tab on screen, sites that check
  `event.isTrusted` ignore them.
- Background tabs have no size in Search. claude4arc gives each Claude tab a
  1440×960 stand-in window: it rewrites the page's screen-size CSS, pinned
  elements, hover styles, lazy loading, and scrolling to match.
- Search pauses CSS animations in background tabs, so claude4arc finishes
  them before each step; menus and dialogs that fade in show up right away.
- A screenshot of a hidden tab is a copy of the page rendered in an invisible
  WebKit view. Same-site images already on the page are copied in; other
  images load without your cookies.
- A page that fails to load (site down, bad address) reports that on `goto`
  instead of timing out.
- Search gives the unpacked extension its own id. Run
  `claude4arc install --extension-id <id>` with the id Search shows.
- Search cannot stop a frozen script, so `reload` on a frozen Claude tab
  swaps in a fresh tab at the same address.
- Sign-in pop-ups that report back with `window.opener` do not reach the page
  that opened them.

Load the extension from Settings › Extensions › Load Unpacked. After changing
`extension/`, use "Reload from its folder" there; `reload-extension` does not
pick up new files.

## How it works

```
Claude Code ─bash─▶ claude4arc CLI ─unix socket─▶ native host ─native messaging─▶ extension ─chrome.debugger─▶ tab
```

- **Extension** (`extension/`): an MV3 extension with the `debugger`, `tabs`,
  `downloads`, and `nativeMessaging` permissions. It forwards an allow-listed
  set of tab, window, download, and DevTools Protocol calls. Its `key` fixes
  the extension ID to `bfbcdjkeonepklbmjjghoddpahhhnimp`, which the native
  host manifest allows.
- **Native host** (`host/host.js`): Arc starts it when the extension connects.
  It relays requests between a socket such as `~/.arc-bridge/arc.sock` (mode
  0600) and the extension, and keeps per-tab state such as dialogs and frame
  sessions.
- **CLI** (`bin/claude4arc.js`, `lib/`): a Page API with compact snapshots and
  refs, trusted mouse and keyboard input, screenshots, dialogs, popups,
  uploads, downloads, and editors.
- **Skill** (`skill/SKILL.md`): teaches Claude the commands and how to use
  them with few tool calls.

Two internal names come from the first version and stay the same so that
existing installs keep working: the native host `com.arcforclaude.bridge` and
the state folder `~/.arc-bridge` (one socket per browser, the host log, task
records, the blocklist, and screenshots).

## Behavior in Arc

- Claude opens its own background tabs in your current space. Input,
  snapshots, and screenshots work there without switching tabs.
- New windows never pop up. `target=_blank` links and `window.open` become new
  background pages. For OAuth popups, `window.opener.postMessage` and
  `window.close()` are relayed back to the opening page.
- `alert`, `confirm`, and `prompt` are answered inside the page, so no dialog
  appears on your screen. Confirms default to cancel; Claude accepts one only
  when it arms `accept` first.
- Claude's tabs are muted. Clipboard writes stay inside the page. Print,
  share, fullscreen, permission prompts, native file pickers, and external
  app links (`mailto:`, `zoom:`) are blocked and reported.
- Cross-origin iframes, open and closed shadow roots, virtual lists, and code
  or rich-text editors (Monaco, CodeMirror, Ace, Quill, ProseMirror, Lexical,
  CKEditor, TinyMCE) work.
- Google Docs and Sheets are read through Google's own export, and PDFs
  through macOS PDFKit (`pdftotext` on Linux).
- `finish` closes only the tabs that Claude opened, and leaves open any of
  them you are looking at. Tabs you hand over with `adopt` are released, never
  closed, by both `close` and `finish`.
- Each step gives up after 45 seconds instead of hanging on a frozen page
  (`--timeout <ms>` changes it), and `reload` stops the page's stuck script.
- Each task belongs to the Claude Code session that created it, so parallel
  sessions do not interfere with each other. Set `CLAUDE4ARC_ANY_TASK=1` to
  use a task from another session.

## Security

Any process that runs as your user can connect to the socket and control
Arc with your logged-in sessions. This is the same trust model as other local
browser agents. Only install claude4arc on a machine you trust, and review
what Claude does in sensitive accounts.

The skill tells Claude to ask you before it sends messages, posts, buys,
deletes data, or changes account settings, and to hand over to you for
passwords, 2FA, and CAPTCHAs.

To remove access, run `claude4arc uninstall` and remove the extension in
`arc://extensions`.

## Blocklist

Keep Claude away from sites such as your bank or your email:

```bash
claude4arc block chase.com mail.google.com   # a domain also covers its subdomains
claude4arc block github.com/settings         # or only a path on a site
claude4arc blocked                           # list
claude4arc unblock chase.com
```

Claude cannot open a blocked site, act on a page after it reaches one, or
adopt one of your tabs that shows one. If a page Claude opened navigates to a
blocked site by itself (a link, a redirect, a script), the host sends that tab
to `about:blank`. The list is in `~/.arc-bridge/config.json`. It is a
guardrail for mistakes, not a sandbox: a process that runs as you can still
edit the file.

## Troubleshooting

`claude4arc doctor` names the failing part. Common fixes:

| Symptom | Fix |
|---|---|
| `Arc bridge is not running` | Open Arc, and check that the claude4arc extension is on in `arc://extensions`. |
| `bridge socket` fails | Click the reload icon of the extension in `arc://extensions`. |
| `native host manifest` fails | Run `claude4arc install` again. |
| It stopped working after a Node upgrade | Run `claude4arc install` again: the launcher records the path to `node`. |
| Claude does not use the tool | Start a new Claude Code session, and check that `~/.claude/skills/claude4arc` exists. |

## Update

```bash
npm install -g claude4arc   # or: git pull, in a clone
claude4arc install
claude4arc reload-extension
```

With the plugin, also run `claude plugin update claude4arc@claude4arc`.

The project was first called `arc-browser`. If you installed it under that
name, run `npm rm -g arc-browser` once, then the steps above. `install`
removes the old `~/.claude/skills/arc-browser` link.

## Tests

Unit tests need no browser and run in CI on every push:

```bash
npm test          # unit tests
npm run check     # syntax check of every script
```

The end-to-end tests drive real browser tabs against local fixture pages:

```bash
npm run test:e2e                            # all scenarios in Arc, fixtures on 127.0.0.1:8811-8812
node tests/run.js iframe -v                 # filter by name, print each command and its time
CLAUDE4ARC_BROWSER=chromium npm run test:e2e   # run them in another browser
```

## Uninstall

```bash
claude4arc uninstall
npm uninstall -g claude4arc
```

Then remove the claude4arc extension in `arc://extensions`. To also delete
the task records, logs, and screenshots, run `rm -rf ~/.arc-bridge`.

## License

[MIT](LICENSE)
