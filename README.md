# Agent Coding UI

A Typora-style wrapper around terminal sessions for running Claude Code.
One big terminal pane, a sidebar listing every open terminal, and a
**New Terminal** button at the bottom that opens a login shell in
`~/Documents/agent-coding`. Built 2026-11-04 so that several Claude Code
sessions can run side by side, each labelled with the project it is in and
with a clear signal of which one is waiting for input, and so that none of
them die when the UI is reloaded, the app relaunches, or the Mac reboots.

## How it works

### Architecture: a separate terminal host

The shells don't run inside the Electron app. They run in a small separate
**terminal host** process (`src/pty-host.js`) that the app starts on first
launch and talks to over a unix socket. The app is just a view onto it, so:

- **Changing the UI** (`renderer/`, `preload.js`): press ⌘⇧R to reload the
  page. Every terminal reattaches with its scrollback, and full-screen
  programs like Claude Code are nudged to repaint.
- **Changing `main.js`**: press ⌘⌥R to relaunch the app. Same result.
- **Quitting** with ⌘Q leaves the terminals running; relaunch the app later
  and they are all still there, untouched.
- **Changing `pty-host.js`** is the one case that needs the host itself
  restarted. The app notices when the host on disk differs from the one
  running and asks whether to keep the old one running or restart it (also
  available under Develop → Restart Terminal Host). A restart recreates the
  terminals from the snapshot described below.

The host owns the PTYs (node-pty), keeps a ring buffer of scrollback per
terminal, tracks each shell's cwd (via `lsof`) and foreground program, and
speaks newline-delimited JSON over the socket. It exits by itself once the
last terminal closes and no app is connected.

#### When the host itself goes away

The host keeps a snapshot of every terminal on disk: its folder, name, sidebar
order, the last 512 KB of scrollback, and the Claude Code conversation running
in it (found through the per-process files Claude Code writes under
`~/.claude/sessions`). If the host is gone when the app starts, after a
reboot, a logout, a crash, or a host restart, the new host recreates each
terminal from that snapshot: a fresh shell in the same folder, the old
scrollback above a dim `[restored from …]` line, and, where Claude Code was
running, `claude --resume <session>` typed for you (once the UI has attached) so the conversation
carries on where it left off. Other programs that were running are not
restarted; the banner says what was there.

⌘⌥Q (**Quit and Close All Terminals**) is the one way to say you are done: it
closes the terminals and discards the snapshot, so the next launch starts
with a single fresh terminal.

### Sidebar

Each entry is named after the project the shell is in: the git repo that
contains the current directory, or the folder itself if it isn't inside a
repo. A second terminal in the same project gets a number ("agent-coding 2"),
and that name stays with the terminal across reloads and reordering. The name
follows along as you `cd` to another project, and also when Claude Code does:
a session started in `agent-coding` that moves into one of the projects is
renamed after that project within a few seconds, and back when it returns.
Renaming the terminal by hand (⌘R) pins the name. Below the name is the program currently running,
so a terminal running `claude` is labelled as such.

Every project also gets an emoji in front of its name, in the sidebar and
the title bar, so terminals are easy to tell apart at a glance. The first
time a project is seen, the app asks Claude Code (headless, with the cheapest
model and no tools) for an emoji that fits what the project is about, judging
from its README, manifest and top-level files. A placeholder emoji shows
until the answer arrives, a second or two later. The pick is remembered after
that and kept distinct from the other projects' emojis. The app keeps the
mapping in its own storage, so it is per machine; there is no UI to change it
yet. If the `claude` command is not installed the placeholder simply stays.

That emoji request is the app's only LLM call, and it follows the shared
rules in `../CLAUDE.md`: the system prompt starts with
`../shared/llm-system-prompt-preamble.md` verbatim (passed with
`--system-prompt`, which replaces Claude Code's default), and every reply is
piped to `python3 ../shared/llm_contact.py check`. If the model reached for
Eli with an `@ELI:` line, the message lands in the LLM inbox and the task
stops: the placeholder stays and nothing is retried. `claude -p` takes no
custom tools, so the `contact_eli` tool cannot be offered; the marker is the
channel. All of this lives in `src/emoji.js`. The shared confirm step
(`llm_contact.py confirm`) is not needed here: it only questions a
`contact_eli` tool call, and with no tool offered none can occur. The
`note_to_eli` tool (added to the shared inbox 2026-11-20: leaves Eli a message
without stopping the task) does not apply here for the same reason: `claude -p`
takes no custom tools, a note has no text marker, and a one-emoji reply has no
later turn to carry on into. The preamble's sentence about that tool says
"some apps", so it stays accurate; `@ELI:` stops the task as before.

The icon in front of the name shows what the terminal is doing:

- **nothing** – a shell sitting at its prompt
- **spinning ring** – a program is working (producing output)
- **pulsing blue dot** – the program has gone quiet or rang the bell, and
  there is output you have not seen: it is waiting for you. The dot and the
  bold name stay until you have read the output: the terminal is selected,
  the window has focus, and you have scrolled to the end. Clicking a terminal
  that is already at the end clears it at once; one you have scrolled up in
  keeps the dot until you reach the bottom. Once read, the terminal shows no
  icon again until the program changes what is on screen. Output you watched
  arrive is not news, and neither is a repaint that leaves the text as it
  was (the redraw on losing focus) or that only touches Claude Code's own
  chrome: the notices in the status row above the input box, the suggested
  follow-up that appears in the box after a reply, and the key hints in the
  footer all come and go on their own. Only the transcript above the input
  box counts, so a program going quiet after those earns no dot. Nor does
  the repaint after a reload or relaunch: output that stops within 8 seconds
  of a terminal reattaching is taken as already seen, and so is output that
  stops while its scrollback is still being replayed. After a host restart
  the grace is 16 seconds from the moment `claude --resume` starts, since
  every resumed session draws its conversation at once. The price is that a
  program that really finishes inside the grace gets no dot either.
- **hollow ring** – a program finished and dropped back to the shell while you
  were not looking.

**Ordering.** The small label in the sidebar header toggles between two
orders (also ⌘⇧A):

- **manual** – drag items to reorder them; the order is remembered.
- **attention first** – a terminal jumps to the top when it starts waiting
  for you, and then stays put: reading it, or its program working again,
  does not move it. The next one that needs you lands above it, so the list
  reads newest call for attention first. One that rings or finishes again
  before you have read it goes back to the top. Terminals that have never asked
  keep the manual order below. The time of each call is saved with the
  terminal, so the order survives reloads and relaunches. (Until 2026-12-27
  this mode re-sorted constantly by current state, so items jumped back
  down once read.)

⌘1…⌘9 and next/previous follow whichever order is shown.

Drag the sidebar edge to resize it. Width, collapsed state, sort mode and
font size are remembered between launches.

**Renaming.** ⌘R (or double-clicking the name) turns the name into a text
field. What you type is saved as a draft on every keystroke, keyed by
terminal, so a ⌘⇧R reload mid-edit brings the half-typed name back. The draft
is cleared when you press Enter or click away (both commit) or press Escape
(discard). While the field has the keyboard, ⌘X, ⌘C, ⌘V and ⌘A act on it and
not on the terminal.

**Filtering.** The search field at the top of the sidebar (⌘F) hides every
terminal whose name, project, folder, program or emoji does not contain what
you type (case does not matter). Enter opens the first match and hands the
keyboard to it; Escape clears the field. While a filter is in place, ⌘1…⌘9
and next/previous step only through the terminals it shows. The text is
saved on every keystroke, keyed to the window's number, so it comes back
after a reload or a relaunch; emptying the field or pressing Escape forgets
it. Starting a new terminal clears the filter so the new one is not hidden.
Added 2026-11-29.

**Back and forward.** The two arrows in the title bar (⌘[ and ⌘]) retrace
the terminals this window has had in front, like a browser's history: Back
returns to the one you were in before, Forward undoes that, and choosing a
terminal from the middle of the trail drops what was ahead. A closed or moved
terminal leaves the trail. The trail is per window and lives in
`sessionStorage`, so it survives a ⌘⇧R reload but not a relaunch. Added
2026-11-22.

### Windows

File → New Window (⌥⌘N) opens another window, added 2026-11-22. Each window
has its own set of terminals and its own sidebar; a new window starts empty.
File → Move Terminal to New Window / to Next Window carries the terminal in
front to another window with everything in it still running.

The main process gives each window a number and writes it into the saved
details of every terminal started there (`meta.window`, kept by the host like
the name and order). When a window loads it is handed only the terminals with
its number, and a terminal's output is sent only to its window. A terminal
whose number matches no open window goes to the oldest window, so none is left
running out of sight. Moving a terminal changes its number; the window that
gains it reads it from the host like after a reload.

Closing a window that still has terminals, while others are open, asks whether
to move them to another window or close them. Closing the last window quits
the app and, like ⌘Q, leaves the terminals running. The open windows and their
positions are saved in `windows.json` and all come back on the next launch,
each with its terminals. Font size, sidebar width and sort mode are shared
settings: a change in one window reaches the others when they next load.

**Desktops.** Each window reopens on the Mission Control desktop it was on
(added 2026-11-22). `windows.json` records the desktop with each window: on
focus, every 30 seconds, and at quit, because dragging a window to another
desktop sends the app no event. On launch a saved window is created hidden,
put on its desktop, then shown; one that belongs on a desktop not in view is
shown without taking the keyboard, so the screen does not switch desktops.
macOS has no public API for any of this: `native/spaces/spaces.mm` is a small
native addon around the window-server calls AppKit uses itself. If it is not
built, or a future macOS stops honouring the calls, windows just open on the
desktop in view. A desktop that has since been removed is treated the same
way. Full-screen windows come back as ordinary windows on the last ordinary
desktop they were seen on.

### Sending images to Claude

- **Paste**: take a screenshot to the clipboard (⌘⌃⇧4) and press ⌘V in the
  terminal. When Claude Code is running it receives the image directly as an
  attachment; in a plain shell the image is saved to a temp PNG and its path
  is pasted instead.
- **Paste a copied file**: when the clipboard holds a file rather than a
  picture (a screenshot tool that saves the shot and copies the file, or Copy
  in Finder), ⌘V inserts the path, exactly as a drop would. Several copied
  files give several paths.
- **Drag and drop**: drop image files (or any files) onto the terminal pane to
  insert their paths. Images dragged from a browser are saved to a temp file
  first.

### Shortcuts

| Action | Keys |
| --- | --- |
| New terminal (default folder) | ⌘N |
| New terminal in a chosen folder | ⌘⇧N, or right-click **New Terminal** |
| New window (empty) | ⌥⌘N |
| Move the terminal in front to another window | File → Move Terminal to New Window / Next Window |
| Close terminal (asks first if a program is running) | ⌘W |
| Close window | ⌘⇧W |
| Rename terminal | ⌘R, or double-click its name |
| Toggle sidebar | ⌘⇧L, or the icon in the title bar |
| Filter the sidebar by project | ⌘F (Enter opens the first match, Esc clears) |
| Back / forward through the terminals you were in | ⌘[ / ⌘], or the arrows in the title bar |
| Toggle sidebar order (manual / attention first) | ⌘⇧A, or the label in the sidebar header |
| Next / previous terminal | ⌘⇧] / ⌘⇧[ |
| Jump to terminal 1–8, last | ⌘1 … ⌘8, ⌘9 |
| Copy selection (or send ^C if nothing selected) | ⌘C |
| Paste (text, a screenshot or copied files from the clipboard) | ⌘V |
| Newline in the Claude Code input box without submitting | ⇧↩ |
| Clear terminal (at a shell prompt the cleared output is gone for good; under a running program it returns on reload) | ⌘K |
| Font size | ⌘= / ⌘- / ⌘0 |
| Reload the UI (terminals keep running) | ⌘⇧R |
| Relaunch the app (terminals keep running) | ⌘⌥R |
| Quit, leaving terminals running in the background | ⌘Q |
| Quit and close every terminal | ⌘⌥Q |

## Files

| File | Purpose |
| --- | --- |
| `src/main.js` | Electron main process: windows and which terminals each one has, app menu, client for the terminal host, clipboard/drop helpers. |
| `src/pty-host.js` | Long-lived terminal host: owns the PTYs (node-pty), buffers scrollback, tracks each shell's cwd and program, snapshots and restores terminals. |
| `src/emoji.js` | The project-emoji picker: the app's one LLM call (`claude -p`, haiku), with the shared preamble and inbox check. Runnable on its own as the test path. |
| `native/spaces/spaces.mm`, `binding.gyp` | Native addon: which desktop a window is on, and putting a window on one. Built by `npm run rebuild` into `native/spaces/build/` (not committed). |
| `src/preload.js` | The small IPC bridge exposed to the page as `window.api`. |
| `src/renderer/index.html` | The page: sidebar, title bar, terminal pane. |
| `src/renderer/renderer.js` | The UI: xterm.js terminals, sidebar state and ordering, attention tracking, emoji display, rename drafts. |
| `src/renderer/styles.css` | Styling, light and dark. |
| `test/ui.js` | UI regression test (`npm run test-ui`): the real app with its own scratch host and an offscreen window. |
| `build/icon.svg` | Source of the app icon. |
| `build/render-icon.js` | Renders `icon.svg` to `icon.png` with Electron (`npx electron build/render-icon.js`). |
| `build/sign.sh` | Signs an app bundle with the keychain's code-signing certificate (ad hoc if there is none); `install_app` runs it on the copy in `/Applications`. |
| `build/make-icns.sh` | Turns `icon.png` into `icon.iconset/` and `icon.icns` with `iconutil`. |
| `build/icon.png`, `build/icon.icns`, `build/icon.iconset/` | Rendered icon artifacts, committed so a build needs no rendering step. |
| `package.json` | Scripts (`start`, `rebuild`, `test-emoji`, `test-ui`, `package`, `install_app`) and dependencies: Electron, node-pty, xterm.js and its fit/web-links addons, electron-packager and electron-rebuild. |
| `dist/` (ignored) | Output of `npm run package`. |

Dependencies, and why: Electron because the point is a native-feeling window
with a menu bar and shortcuts; node-pty because a real PTY is the only way to
run full-screen programs like Claude Code; xterm.js because writing a
terminal emulator is not the project.

## Runtime locations

- Installed app: `/Applications/Agent Coding.app` (a copy of the source tree
  plus Electron; made by `npm run install_app`).
- App data: `~/Library/Application Support/Agent Coding/`
  - `pty-host.sock` – the host's unix socket
  - `pty-host.log` – the host's log, one timestamped line per event
    (Develop → Show Host Log)
  - `pty-host-state/` – the terminal snapshot (`sessions.json` plus one
    `scrollback-<id>.txt` per terminal)
  - `windows.json` – the open windows (number and position), restored on launch
  - `Local Storage/` – Electron's localStorage, where the renderer keeps font
    size, sidebar width and collapsed state, sort mode, the project → emoji
    map (`projectEmojiPicks`), rename drafts (`renameDraft:<id>`) and each
    window's sidebar filter (`sidebarFilter:<window number>`)
- Main-process log (emoji picker, LLM inbox checks): `~/Library/Logs/agent-coding-ui.log`
- Pasted and dropped images: `$TMPDIR/agent-coding-ui-images/`
- Shared LLM pieces it reads at runtime: `~/Documents/agent-coding/shared/`
  (`llm-system-prompt-preamble.md`, `llm_contact.py`, `.venv/bin/python3`)
- Claude Code's own session files, read to find resumable sessions:
  `~/.claude/sessions/<pid>.json`

## Common tasks

Run from the source tree (development):

```
npm install
npm start
```

`npm install` rebuilds `node-pty` against Electron automatically. If you ever
see a native module error, run `npm run rebuild`.

Install as an app:

```
npm run install_app
```

builds `Agent Coding.app` (with the icon from `build/icon.svg`) into
`dist/` and copies it to `/Applications`. Re-run it after changing the code
to update the installed copy; `npm start` still runs straight from the source
tree for development. Then relaunch the app (⌘⌥R if it is running; the
terminals survive). Do not run this while a session you care about is in the
middle of something unless you are happy to relaunch.

Re-render the icon:

```
npx electron build/render-icon.js
sh build/make-icns.sh
```

Test the LLM path end to end (preamble, `claude -p`, inbox check) without the
app; prints the emoji picked for a folder, or says why not and points at the
log:

```
npm run test-emoji -- ~/Documents/agent-coding/some-project
node src/emoji.js ~/Documents/agent-coding/some-project 🍎 🍋   # extra args = emojis to avoid
```

Test the UI end to end (about 40 seconds). It runs the real app in an offscreen
window with its own terminal host and shells under the temp dir, so it shows
nothing, takes no focus and does not touch the running app or its terminals;
it prints one PASS/FAIL line per check:

```
npm run test-ui
```

Tail the logs:

```
tail -f ~/Library/Logs/agent-coding-ui.log
tail -f ~/Library/Application\ Support/Agent\ Coding/pty-host.log
```

Stop: ⌘Q leaves terminals running in the host; ⌘⌥Q closes them all and
drops the snapshot. To restart the host after editing `pty-host.js`: Develop →
Restart Terminal Host (or accept the prompt on next launch).

## Settings that matter

- The `claude` command must be installed (`~/.local/bin/claude`,
  `/opt/homebrew/bin`, `/usr/local/bin` or on `PATH`) and logged in; the
  emoji picker runs it headless. Without it the placeholder emoji stays and
  nothing else is affected.
- The inbox check needs a Python 3.10+ `python3`: the shared venv
  (`~/Documents/agent-coding/shared/.venv`) or Homebrew. See Gotchas.
- `/Applications/Agent Coding.app` is signed by `build/sign.sh` with the first
  code-signing certificate in the keychain (the Apple Development one). It needs
  no permission of its own, but everything run in its terminals is attributed to
  it, so a command that takes a screenshot or drives another app asks for
  **Screen Recording** / **Accessibility** / **Automation** under "Agent Coding"
  in System Settings → Privacy & Security. Grant once; the grant survives
  rebuilds. If a prompt keeps returning although Settings shows the app allowed,
  the entry belongs to an older signature: `tccutil reset ScreenCapture
  com.electron.agent-coding`, relaunch, and grant again.

## Gotchas learned

- A relaunch put a dot on every Claude terminal (2026-12-18). On reattach the
  app pokes each program to repaint and ignored output for 1.5 s after the
  replay, but with ~20 terminals replaying at once the repaint arrived later,
  and its screen differed from the replay, so it read as news. The poke is
  two resizes, so there are two repaints. Now everything that goes quiet
  within 8 s of the replay counts as seen; `test/ui.js` covers it with a fake
  program that repaints 2.5 s after each resize.

- Desktops (2026-11-22, macOS 26.6). Only the program that owns a window can
  move it to another desktop: `CGSMoveWindowsToManagedSpace` called from a
  separate helper process returns normally and does nothing. Called in-process
  on a window that is not shown yet it works, and `showInactive()` afterwards
  keeps the window there without switching desktops. Reading which desktop a
  window is on works from any process.
- Desktop ids (`ManagedSpaceID`) are what the calls take, but the uuid is what
  to store; the first desktop of a display has an empty uuid, so the display's
  identifier is stored with it.
- Electron has no API for a window's window-server number; it is the middle
  part of `win.getMediaSourceId()` ("window:1234:0").
- The UI test sets `AGENT_CODING_NO_SPACES=1`: restoring a desktop calls
  `show()`, which would put the hidden test windows on screen.

- A copied file is not a copied picture. A screenshot tool that copies the
  file leaves only a reference on the clipboard: Electron reports the single
  format `text/uri-list`, `readText()` is empty and no `image/…` format is
  listed, so ⌘V did nothing at all (2026-11-22). The paths are read from the
  pasteboard types `NSFilenamesPboardType` (a property list, every file) and
  `public.file-url` (one file).
- A scratch Electron script that throws at load puts up the "JavaScript error
  occurred in the main process" box on screen and hangs until it is clicked.
  In throwaway scripts, replace `dialog.showErrorBox` first.

- Windows (2026-11-22). The first version showed every terminal in every
  window; Eli wanted separate sets, and that also turned out far simpler. The
  shared version needs one answer per terminal query instead of one per
  window, one pty size for copies in windows of different sizes, and the
  attention dot kept in step. If windows ever share a terminal, expect all
  three.
- An empty window never called `updateTitle()`, the only place that shows "No
  terminal open", so it was a blank pane. The page now calls it once on load.
- The window list must not be saved when the last window closes or the app
  quits with none left: that writes an empty list and the next launch forgets
  the windows. It is saved while windows are open and left alone after.
- Finding out which windows to reopen by asking the host for its terminals at
  launch would be wrong: the host starts resuming Claude sessions at the first
  `list` request, before any window can answer their colour query (the dark
  colours gotcha below). Hence `windows.json`, which needs no host.

- Until 2026-11-14 the app was ad-hoc signed. macOS files a privacy grant under
  the app's designated requirement, which for an ad-hoc signature is the
  binary's hash, so every `install_app` orphaned the grants: "Agent Coding would
  like to record this computer's screen" kept appearing for any terminal command
  that took a screenshot, although Settings listed the app as allowed. Signed
  with a certificate the requirement is bundle id + certificate, which a rebuild
  does not change. Check with `codesign -d -r- "/Applications/Agent Coding.app"`:
  it should name the certificate, not a `cdhash`.
- `codesign` cannot sign the bundle inside `dist/`: `~/Documents` is
  iCloud-synced and re-adds `com.apple.FinderInfo` to the bundle the moment
  `xattr -cr` removes it ("resource fork, Finder information, or similar
  detritus not allowed"). Only the copy in `/Applications` is signed.

- The installed app is a *copy* of the source tree. Editing `src/` changes
  nothing in `/Applications` until `npm run install_app`; ⌘⇧R / ⌘⌥R only
  reload what is in the installed copy (or in the source tree, if you ran
  `npm start`).
- `/usr/bin/python3` on macOS is 3.9 and `shared/llm_contact.py` uses 3.10
  syntax (`dict | None`), so it crashes with a `TypeError`. `emoji.js` looks
  for the shared venv and Homebrew first and only falls back to `/usr/bin`.
  If the checker fails, the reply is still scanned for `@ELI:` locally so a
  message is never silently dropped.
- The host is started with `ELECTRON_RUN_AS_NODE=1` so node-pty's Electron
  build loads. The shells it spawns must *not* inherit that variable, or
  Electron-based CLIs launched from them (e.g. `code`) misbehave; the host
  deletes it from its environment first.
- If the app is launched from inside a Claude Code session (for example a
  "restart the app" command), it inherits `CLAUDECODE` / `CLAUDE_*`
  variables. Any `claude` started in a terminal would then run as a child of
  that session. Terminals, and the emoji picker's `claude -p`, always get a
  clean environment with those stripped.
- node-pty reports the foreground program by its executable's file name. The
  `claude` command is a symlink to `~/.local/share/claude/versions/<version>`,
  so it shows up as e.g. `2.1.318`; the host maps that back to `claude`.
- `~/.claude/sessions/<pid>.json` files can go stale and the pid be reused by
  something else; the host checks the process is really Claude Code before
  trusting one. A session that never got a message has no transcript and
  cannot be resumed.
- Shift+Enter: xterm.js would send a plain carriage return, indistinguishable
  from Enter, so the app sends a line feed instead (what Ctrl+J sends).
  Claude Code's input box treats it as a newline; a shell treats it like Enter.
- Claude Code repaints its chrome (status row, suggested follow-up, footer
  hints) on its own schedule and repaints everything when the terminal loses
  focus. Treating any output as "unread" made the attention dot fire
  constantly; the fix compares the transcript text above the input box with
  what was last read, and ignores output for a short window after a known
  repaint trigger.
- Scrollback is raw terminal output, so it contains the questions programs
  asked the terminal (Claude Code asks for the background colour and device
  attributes at startup). Replaying it into xterm.js makes xterm answer them
  again, and the answers went to whatever was now in the pty: after a restart
  that is a bare shell, which printed `11;rgb:ffff/ffff/ffff1;2c` at its
  prompt. The renderer drops everything xterm emits while a replay is being
  written.
- Dropping those answers had a side effect, found 2026-11-19: after a host
  restart the host typed `claude --resume` before the UI had attached, so
  Claude Code's own background-colour question was already in the scrollback
  and its answer was dropped too. With no answer Claude Code assumes a dark
  terminal: dark bars behind your messages and a near-black side panel on the
  white window. The host now waits for the UI's first `list` request before
  resuming Claude Code, so the question arrives live. A session already stuck
  in dark colours stays that way until Claude Code is restarted in it.
- The host finds each terminal's Claude Code conversation by running `ps`. `ps`
  fails or times out now and then, mostly around sleep and wake, and the host
  took that to mean every conversation had ended (the log showed all terminals
  "ended" at once and back three seconds later). On 2026-11-14 that landed 15 ms
  before a host shutdown: the snapshot was saved with no conversations and
  nothing was resumed. A failed `ps` now changes nothing. A restored terminal
  also keeps its conversation in the snapshot until Claude Code has had a
  minute to start, so two restarts in a row still resume it.
- Socket data must be decoded as a stream (`setEncoding('utf8')`), not chunk by
  chunk with `buf.toString()`: a multi-byte character split across two chunks
  becomes two `�`. Box-drawing lines in Claude Code's output hit this on most
  reloads.
- `renderItem` runs whenever a terminal's state changes, which for a working
  Claude Code is every second or two. Anything it rewrites must leave an open
  rename field alone, and nothing may move the keyboard to the terminal while
  that field has it: the double-click that opens the field also selects the
  terminal, and that focus call lands after the field is open.
- Menu shortcuts fire whatever has the keyboard. ⌘C with nothing selected sends
  Ctrl+C to the terminal by design, so the Copy, Paste and Select All handlers
  check for the rename field first; otherwise ⌘C in the field interrupts the
  program running in the terminal. For the same reason the main process sends
  them to the terminal page only while its window has the keyboard: with the
  folder picker, a dialog or DevTools in front, ⌘V used to paste into the
  terminal behind it.
- A file dropped on a part of the window that does not handle the drop makes
  Electron navigate to that file and replace the UI. The page cancels file
  drops everywhere outside the terminal pane.
- Typing `!` to a test shell from a script: zsh expands `$!.json` as history
  ("event not found") before `setopt nobanghist` on the same line takes effect.
  Send the `setopt` as its own line first.
- Claude Code's `cd` moves nothing the host can see from outside: not the
  `claude` process's working directory, not the shell that started it, not the
  `cwd` in `~/.claude/sessions/<pid>.json` (all three stay at the folder it
  was started in; checked 2026-11-21). The only record is the `cwd` field on
  each entry of the conversation's transcript, so the host reads the last
  256 KB of the transcript when it changes and takes the newest entry's
  folder. After a resume the name shows the folder of the last entry until
  the conversation writes a new one.
- Programs with focus reporting redraw on blur; after reattaching a terminal
  the app pokes it with a resize so it repaints, and counts that repaint as
  already seen.
- The emoji picker runs `claude -p` from the temp dir, not the project, so it
  never shows up as a session of the project itself; and with
  `--no-session-persistence` so it leaves no transcript.
- Haiku sometimes ignores the "must not be any of these" list and returns an
  emoji already in use, and gave the same answer on every launch (sleep-bandit
  got 🌙 for a week). The picker now says which pick was taken and asks once
  more; if that fails too the placeholder stays until the next launch.
- `npm run package` passes `--ignore` patterns to electron-packager so `dist/`,
  the iconset and the icon renderer stay out of the bundle; anything new under
  `src/` is packaged automatically. `test/` is ignored the same way.
