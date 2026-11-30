// Agent Coding: a Typora-style Electron wrapper around terminal sessions for
// running Claude Code. This is the Electron main process: it opens the window,
// builds the app menu, and acts as the client of the long-lived terminal host
// (src/pty-host.js) that owns the shells, so the UI can reload or relaunch
// without killing them.
//
// Config/state: ~/Library/Application Support/Agent Coding/ (UI settings live in
//   the renderer's localStorage there; the host's socket, snapshot and log sit
//   next to it as pty-host.sock, pty-host-state/ and pty-host.log).
// Log (this process and the emoji picker): ~/Library/Logs/agent-coding-ui.log.
// Installed copy: /Applications/Agent Coding.app (npm run install_app).

const { app, BrowserWindow, ipcMain, Menu, dialog, shell, nativeTheme, clipboard, webContents, screen } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { fileURLToPath } = require('url');
const { suggestEmoji } = require('./emoji');

const DEFAULT_CWD = path.join(os.homedir(), 'Documents', 'agent-coding');
const PTY_HOST_PATH = path.join(__dirname, 'pty-host.js');

// Any number of windows can be open (File > New Window), each with its own
// set of terminals. A window has a number (`key`) that its terminals carry in
// their saved details (`meta.window`), which is how each terminal finds its
// window again after a reload or relaunch. `windows` is in order of opening;
// `mainWindow` is the one used last, where menu commands and dialogs go.
const windows = [];
let mainWindow = null;
const owner = new Map(); // terminal id -> key of the window showing it

// Desktops (Mission Control spaces): a small native addon that says which
// desktop a window is on and can put a window on one (native/spaces/spaces.mm
// says why it has to be native). Without it, or if macOS stops honouring it,
// windows simply reopen on the desktop in view.
let spaces = null;
if (!process.env.AGENT_CODING_NO_SPACES) {
  try {
    spaces = require(path.join(__dirname, '..', 'native', 'spaces', 'build', 'Release', 'spaces.node'));
    if (typeof spaces.moveWindow !== 'function') spaces = null; // this macOS lacks one of the calls
  } catch (_) {
    spaces = null;
  }
}
const listSpaces = () => {
  try {
    return JSON.parse(spaces.list());
  } catch (_) {
    return [];
  }
};
// The window server's number for a window, which Electron only gives out
// inside the id it uses for screen capture ("window:1234:0").
const windowNumber = (win) => Number(win.getMediaSourceId().split(':')[1]) || 0;

// The desktop a window is on, in a form that still means something after a
// reboot: the ids are only numbered for the session, the uuids last. (The
// first desktop of a display has an empty uuid, hence the display with it.)
function spaceOf(win) {
  // Minimised or hidden, the window server may place it on whatever desktop
  // is in view; that is not where it lives.
  if (!spaces || win.isMinimized() || !win.isVisible()) return null;
  try {
    const id = spaces.windowSpace(windowNumber(win));
    const s = listSpaces().find((x) => x.id === id && x.type === 0);
    return s ? { id: s.id, uuid: s.uuid, display: s.display } : null;
  } catch (_) {
    return null;
  }
}

// Put a window that is not shown yet on the desktop it was saved on, then
// show it. Without taking the keyboard when that desktop is not the one in
// view: activating a window there would make macOS switch desktops.
function showOnSpace(win, saved) {
  let shown = false;
  try {
    const all = listSpaces().filter((s) => s.type === 0);
    const s = saved && (all.find((x) => x.uuid === saved.uuid && x.display === saved.display) || (saved.uuid ? null : all.find((x) => x.id === saved.id)));
    if (s) {
      spaces.moveWindow(windowNumber(win), s.id);
      if (!s.current) {
        win.showInactive();
        shown = true;
      }
    }
  } catch (_) {}
  if (!shown) win.show();
  return !shown; // true when it is on the desktop in view
}

// Which windows were open, and where, so a relaunch brings them all back.
const windowsFile = () => path.join(app.getPath('userData'), 'windows.json');
function readSavedWindows() {
  try {
    const saved = JSON.parse(fs.readFileSync(windowsFile(), 'utf8'));
    return Array.isArray(saved) ? saved.filter((w) => w && Number.isInteger(w.key) && w.key > 0) : [];
  } catch (_) {
    return [];
  }
}
// False for a saved position on a display that is no longer connected.
function onScreen(b) {
  if (!b || !(b.width > 0 && b.height > 0)) return false;
  return screen.getAllDisplays().some(({ workArea: a }) => b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y >= a.y - 10 && b.y < a.y + a.height - 80);
}
let saveWindowsTimer = null;
let lastSavedWindows = '';
function saveWindows(only = windows) {
  clearTimeout(saveWindowsTimer);
  try {
    const list = only
      .filter((w) => !w.isDestroyed())
      .map((w) => {
        // A window in full screen or minimised has no ordinary desktop just
        // now: keep the last one it was seen on.
        w.lastSpace = spaceOf(w) || w.lastSpace || null;
        return { key: w.windowKey, bounds: w.getNormalBounds(), space: w.lastSpace };
      });
    const text = JSON.stringify(list);
    if (text === lastSavedWindows) return;
    fs.writeFileSync(windowsFile(), text);
    lastSavedWindows = text;
  } catch (_) {}
}
const saveWindowsSoon = () => {
  clearTimeout(saveWindowsTimer);
  saveWindowsTimer = setTimeout(() => saveWindows(), 500);
};

// `empty`: do not start a terminal in it when it has none (a new window, as
// opposed to the app's first one). `key` and `bounds`: a window being restored.
function createWindow({ key, bounds, space, empty = false } = {}) {
  // A new window opens a little down and right of the one in use.
  const from = !bounds && mainWindow && !mainWindow.isDestroyed() ? mainWindow.getNormalBounds() : null;
  const place = bounds || (from ? { x: from.x + 28, y: from.y + 28, width: from.width, height: from.height } : {});
  const win = new BrowserWindow({
    ...place,
    width: place.width || 1200,
    height: place.height || 800,
    minWidth: 600,
    minHeight: 400,
    show: !(space && spaces), // a window going back to its desktop is placed first, then shown
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 14, y: 14 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1e1e' : '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.windowKey = key || windows.reduce((m, w) => Math.max(m, w.windowKey), 0) + 1;
  win.lastSpace = space || null;
  win.inView = space && spaces ? showOnSpace(win, space) : true;
  windows.push(win);
  mainWindow = win;

  // The window's number goes in the URL so the page can key its own saved state
  // (the sidebar filter) to this window, which keeps its number across relaunches.
  const query = { window: String(win.windowKey) };
  if (empty) query.empty = '1';
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query });

  win.on('focus', () => {
    mainWindow = win;
    saveWindowsSoon(); // it may have been dragged to another desktop since
  });
  win.on('resize', saveWindowsSoon);
  win.on('move', saveWindowsSoon);
  win.on('close', (e) => closingWindow(win, e));
  win.on('closed', () => {
    windows.splice(windows.indexOf(win), 1);
    if (mainWindow === win) mainWindow = windows[windows.length - 1] || null;
    // Closing the last window quits the app, and so does ⌘Q: the windows
    // open at that moment are the ones to bring back, so the list stays.
    if (!quitting && windows.length) {
      saveWindows();
      // Its number will be handed out again; the next window to get it must
      // not start with this one's filter. localStorage is shared, so any
      // window can forget it.
      windows[0].webContents.executeJavaScript(`localStorage.removeItem('sidebarFilter:${win.windowKey}')`).catch(() => {});
    }
  });
  saveWindowsSoon();
  return win;
}

// Closing one window of several: its terminals would be left running with no
// window to show them, so ask what to do with them first. (Closing the last
// window quits the app, which keeps the terminals for the next launch.)
function closingWindow(win, e) {
  if (!quitting && windows.length === 1) saveWindows(); // the last one: this quits the app
  if (quitting || win.closeConfirmed || windows.length < 2) return;
  const ids = [...owner].filter(([, key]) => key === win.windowKey).map(([id]) => id);
  if (!ids.length) return;
  e.preventDefault();
  const n = ids.length === 1 ? 'its terminal' : `its ${ids.length} terminals`;
  dialog
    .showMessageBox(win, {
      type: 'question',
      buttons: ['Move to Another Window', 'Close Terminals', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      message: `Close this window and ${n}?`,
      detail: 'Moving keeps everything in them running, in another window. Closing ends the programs running in them.',
    })
    .then(({ response }) => {
      if (response === 2 || win.isDestroyed()) return;
      const target = windows.find((w) => w !== win && w === mainWindow) || windows.find((w) => w !== win);
      for (const id of ids) {
        if (response === 0) giveTerminal(id, target);
        else killTerminal(id);
      }
      if (response === 0) target.webContents.send('pty:adopt');
      win.closeConfirmed = true;
      win.close();
    });
}

// To the window in use (menu commands).
function send(channel, ...args) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, ...args);
  }
}

function sendAll(channel, ...args) {
  for (const w of windows) {
    if (!w.isDestroyed()) w.webContents.send(channel, ...args);
  }
}

// To the window that shows this terminal. Before any window has listed the
// terminal its owner is not known yet: then to all, and the ones that do not
// have it ignore it.
function sendToOwner(id, channel, ...args) {
  const win = windows.find((w) => w.windowKey === owner.get(id));
  if (!win) return sendAll(channel, id, ...args);
  if (!win.isDestroyed()) win.webContents.send(channel, id, ...args);
}

const windowOf = (event) => BrowserWindow.fromWebContents(event.sender) || mainWindow;

function giveTerminal(id, win) {
  owner.set(id, win.windowKey);
  if (host) host.send({ t: 'meta', id, meta: { window: win.windowKey } });
}

function killTerminal(id) {
  owner.delete(id);
  if (host) host.send({ t: 'kill', id });
}

// ---------- Terminal host client ----------
//
// The PTYs live in a separate long-lived process (src/pty-host.js) so that
// reloading the UI or relaunching this app never kills a running shell. This
// class starts that process if needed and talks to it over a unix socket.

class PtyHost extends EventEmitter {
  constructor(socketPath) {
    super();
    this.socketPath = socketPath;
    this.socket = null;
    this.pending = new Map();
    this.nextReq = 1;
    this.parts = []; // pieces of a line that has not ended yet
    this.info = null;
  }

  async connect() {
    try {
      await this._connectOnce();
    } catch (err) {
      // No host running (or a stale socket file): start one and wait for it.
      try {
        fs.unlinkSync(this.socketPath);
      } catch (_) {}
      this._spawnHost();
      const deadline = Date.now() + 8000;
      let lastErr = err;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
        try {
          await this._connectOnce();
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (lastErr) throw lastErr;
    }
    this.info = await this.request({ t: 'hello' });
    return this.info;
  }

  _spawnHost() {
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true });
    const child = spawn(process.execPath, [PTY_HOST_PATH, this.socketPath], {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    child.unref();
  }

  _connectOnce() {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(this.socketPath);
      const onError = (err) => {
        sock.destroy();
        reject(err);
      };
      sock.once('error', onError);
      sock.once('connect', () => {
        sock.removeListener('error', onError);
        this.socket = sock;
        // Decode as a stream: a character split across two chunks must not
        // turn into two replacement characters.
        sock.setEncoding('utf8');
        sock.on('data', (chunk) => this._onData(chunk));
        const lost = () => {
          if (this.socket !== sock) return;
          this.socket = null;
          for (const p of this.pending.values()) p.reject(new Error('terminal host disconnected'));
          this.pending.clear();
          this.emit('disconnected');
        };
        sock.on('close', lost);
        sock.on('error', lost);
        resolve();
      });
    });
  }

  // Split the stream into lines. Only the new chunk is searched for a line
  // end: the terminal list carries every scrollback, tens of megabytes in
  // thousands of chunks, and rescanning what has piled up on each one is slow.
  _onData(chunk) {
    let start = 0;
    let nl;
    while ((nl = chunk.indexOf('\n', start)) !== -1) {
      this.parts.push(chunk.slice(start, nl));
      const line = this.parts.join('');
      this.parts = [];
      start = nl + 1;
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (msg.t === 'reply') {
        const p = this.pending.get(msg.reqId);
        if (p) {
          this.pending.delete(msg.reqId);
          p.resolve(msg.result);
        }
      } else {
        this.emit('event', msg);
      }
    }
    if (start < chunk.length) this.parts.push(chunk.slice(start));
  }

  send(msg) {
    if (this.socket) this.socket.write(JSON.stringify(msg) + '\n');
  }

  request(msg) {
    return new Promise((resolve, reject) => {
      if (!this.socket) return reject(new Error('terminal host not connected'));
      const reqId = this.nextReq++;
      this.pending.set(reqId, { resolve, reject });
      this.send({ ...msg, reqId });
    });
  }

  // Hash of the pty-host.js on disk, to compare with what the running host loaded.
  static currentVersion() {
    return crypto.createHash('sha1').update(fs.readFileSync(PTY_HOST_PATH)).digest('hex').slice(0, 12);
  }
}

let host = null;

function resolveCwd(requested) {
  const candidates = [requested, DEFAULT_CWD, os.homedir()].filter(Boolean);
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isDirectory()) return c;
    } catch (_) {}
  }
  return os.homedir();
}

async function connectHost() {
  host = new PtyHost(path.join(app.getPath('userData'), 'pty-host.sock'));
  host.on('event', (msg) => {
    switch (msg.t) {
      case 'data':
        return sendToOwner(msg.id, 'pty:data', msg.data);
      case 'exit':
        sendToOwner(msg.id, 'pty:exit', msg.exitCode);
        if (msg.exitCode === 0) owner.delete(msg.id); // its window closes it by itself
        return;
      case 'process':
        return sendToOwner(msg.id, 'pty:process', msg.name);
      case 'cwd':
        return sendToOwner(msg.id, 'pty:cwd', msg.cwd, msg.project);
    }
  });
  host.on('disconnected', () => {
    // Quitting with "close all terminals" shuts the host down on purpose;
    // reconnecting would start a fresh one behind the closing app.
    if (quitting) return;
    sendAll('host:disconnected');
    // Try to come back (e.g. the host was restarted); the UI reattaches on reload.
    setTimeout(() => connectHost().then(() => sendAll('host:reconnected')).catch(() => {}), 1000);
  });
  const info = await host.connect();
  if (info.sessions > 0 && info.version !== PtyHost.currentVersion()) {
    offerHostRestart();
  }
  return info;
}

async function offerHostRestart() {
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'info',
    buttons: ['Keep Running', 'Restart Host'],
    defaultId: 0,
    cancelId: 0,
    message: 'The terminal host code has changed.',
    detail:
      'Your terminals are still running on the old version. Keep them running, or restart the host to pick up the change. Restarting recreates every terminal and resumes its Claude Code session, but any other program running in a terminal is stopped.',
  });
  if (response === 1) restartHost();
}

// Restart the host, keeping its snapshot so the new one recreates the terminals.
async function restartHost() {
  if (!host) return;
  host.removeAllListeners('disconnected');
  host.send({ t: 'shutdown', keepState: true });
  await new Promise((r) => setTimeout(r, 300));
  await connectHost();
  for (const w of windows) w.webContents.reload();
}

// ---------- IPC: terminals ----------

// The terminals of the window that asks. A terminal that belongs to no open
// window (one from before there were several, or whose window is gone) goes
// to the oldest window, so none is ever left running out of sight.
ipcMain.handle('pty:list', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!host || !win) return [];
  const all = (await host.request({ t: 'list' })) || [];
  const keys = new Set(windows.map((w) => w.windowKey));
  return all.filter((x) => {
    const key = x.meta && x.meta.window;
    if (keys.has(key)) owner.set(x.id, key);
    else if (win === windows[0]) giveTerminal(x.id, win);
    return owner.get(x.id) === win.windowKey;
  });
});

ipcMain.handle('pty:create', async (event, opts = {}) => {
  const cwd = resolveCwd(opts.cwd);
  const info = await host.request({ t: 'create', cwd, cols: opts.cols || 80, rows: opts.rows || 24 });
  if (!info || info.error) throw new Error((info && info.error) || 'the terminal host could not start a shell');
  giveTerminal(info.id, windowOf(event));
  return info;
});

// Move a terminal to a new window ('new') or to the next one that is open
// ('next'). Returns false when there is nowhere to move it; on true the
// window that asked takes the terminal out of its own sidebar.
ipcMain.handle('pty:move', (event, id, where) => {
  const from = BrowserWindow.fromWebContents(event.sender);
  if (!from || owner.get(id) !== from.windowKey) return false;
  if (where === 'new') {
    // The new window finds the terminal when it lists its own on loading.
    const to = createWindow({ empty: true });
    giveTerminal(id, to);
    return true;
  }
  const to = windows[(windows.indexOf(from) + 1) % windows.length];
  if (to === from) return false;
  giveTerminal(id, to);
  to.webContents.send('pty:adopt');
  to.focus();
  return true;
});

ipcMain.on('pty:write', (_event, id, data) => host && host.send({ t: 'write', id, data }));
ipcMain.on('pty:resize', (_event, id, cols, rows, force) => host && host.send({ t: 'resize', id, cols, rows, force: !!force }));
ipcMain.on('pty:kill', (_event, id) => killTerminal(id));
ipcMain.on('pty:clear', (_event, id) => host && host.send({ t: 'clear', id }));
ipcMain.on('pty:meta', (_event, id, meta) => host && host.send({ t: 'meta', id, meta }));

// ---------- IPC: dialogs / app ----------

ipcMain.handle('dialog:pickFolder', async (event) => {
  const result = await dialog.showOpenDialog(windowOf(event), {
    title: 'Open terminal in folder',
    defaultPath: DEFAULT_CWD,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('dialog:confirm', async (event, { message, detail }) => {
  const result = await dialog.showMessageBox(windowOf(event), {
    type: 'warning',
    buttons: ['Close', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message,
    detail,
  });
  return result.response === 0;
});

ipcMain.handle('app:defaultCwd', () => DEFAULT_CWD);

ipcMain.on('shell:openExternal', (_event, url) => {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
});

ipcMain.on('shell:revealPath', (_event, p) => {
  if (p) shell.showItemInFolder(p);
});

// ---------- Project emojis ----------
//
// The one LLM call in the app lives in src/emoji.js (plain Node, also runnable
// on its own as the test path). It returns null to keep the placeholder.

//
// Every window asks about the projects it shows, so the answers are kept here
// for as long as the app runs: one project is one call, however many windows.
const emojiAnswers = new Map(); // project -> promise of an emoji or null

ipcMain.handle('emoji:suggest', (_event, opts = {}) => {
  const key = opts.project || opts.cwd;
  if (!emojiAnswers.has(key)) emojiAnswers.set(key, Promise.resolve(suggestEmoji(opts)).catch(() => null));
  return emojiAnswers.get(key);
});

// ---------- Clipboard & dropped images ----------

const IMAGE_DIR = path.join(os.tmpdir(), 'agent-coding-ui-images');

// A path in IMAGE_DIR that is not taken yet. Several files dropped at once are
// saved within the same second, so the timestamp alone is not unique.
function newImagePath(ext) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
  let file = path.join(IMAGE_DIR, `Pasted image ${stamp}.${ext}`);
  for (let n = 2; fs.existsSync(file); n++) file = path.join(IMAGE_DIR, `Pasted image ${stamp} ${n}.${ext}`);
  return file;
}

// Files on the clipboard: what Finder's Copy puts there, and what screenshot
// tools that "copy the file" do. That is a reference to a file on disk, not
// its contents, so there is no text and no image format to read.
function clipboardFiles() {
  const files = [];
  try {
    // Every copied file, as a property list of paths.
    const plist = clipboard.read('NSFilenamesPboardType');
    for (const m of plist.matchAll(/<string>([^<]*)<\/string>/g)) {
      files.push(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&'));
    }
    if (!files.length) {
      const url = clipboard.read('public.file-url');
      if (url.startsWith('file://')) files.push(fileURLToPath(url));
    }
  } catch (_) {} // nothing usable there: fall back to text or image
  // Only files that are really there: not a file since moved, nor Finder's
  // "/.file/id=…" form of reference, which is no use as a path.
  return files.filter((f) => path.isAbsolute(f) && fs.existsSync(f));
}

ipcMain.handle('clipboard:read', () => {
  const text = clipboard.readText();
  const formats = clipboard.availableFormats();
  const hasImage = formats.some((f) => f.startsWith('image/')) && !clipboard.readImage().isEmpty();
  return { text, hasImage, files: clipboardFiles() };
});

// Save the clipboard image as a PNG in a temp folder and return its path.
ipcMain.handle('clipboard:saveImage', () => {
  const img = clipboard.readImage();
  if (img.isEmpty()) return null;
  fs.mkdirSync(IMAGE_DIR, { recursive: true });
  const file = newImagePath('png');
  fs.writeFileSync(file, img.toPNG());
  return file;
});

// Save bytes dropped from e.g. a browser (no path on disk) and return the path.
ipcMain.handle('file:saveTemp', (_event, name, bytes) => {
  fs.mkdirSync(IMAGE_DIR, { recursive: true });
  const ext = (path.extname(name || '') || '.png').slice(1).toLowerCase();
  const file = newImagePath(ext);
  fs.writeFileSync(file, Buffer.from(bytes));
  return file;
});

// ---------- Menu ----------

let quitWithTerminals = false;

// Copy, Paste and Select All are menu items of our own, because in the
// terminal they mean something a text field's do not. A menu shortcut fires
// whatever has the keyboard, though, so they go to the terminal page only
// while its window does. With a dialog, the folder picker or DevTools in
// front, they do what they do in any app; otherwise ⌘V typed into the folder
// picker would paste into the terminal behind it.
function editCommand(name, method, selector) {
  const focused = webContents.getFocusedWebContents();
  const ours = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
  if (ours && mainWindow.isFocused() && (!focused || focused === ours)) return send(`menu:${name}`);
  if (focused && focused !== ours) return focused[method]();
  Menu.sendActionToFirstResponder(selector);
}
let quitting = false;

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { label: 'Quit (Keep Terminals Running)', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
              {
                label: 'Quit and Close All Terminals',
                accelerator: 'CmdOrCtrl+Alt+Q',
                click: () => {
                  quitWithTerminals = true;
                  app.quit();
                },
              },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Terminal', accelerator: 'CmdOrCtrl+N', click: () => send('menu:new-terminal') },
        { label: 'New Terminal in Folder…', accelerator: 'CmdOrCtrl+Shift+N', click: () => send('menu:new-terminal-in-folder') },
        { label: 'New Window', accelerator: 'CmdOrCtrl+Alt+N', click: () => createWindow({ empty: true }) },
        { type: 'separator' },
        { label: 'Move Terminal to New Window', click: () => send('menu:move-terminal', 'new') },
        { label: 'Move Terminal to Next Window', click: () => send('menu:move-terminal', 'next') },
        { type: 'separator' },
        { label: 'Rename Terminal', accelerator: 'CmdOrCtrl+R', click: () => send('menu:rename-terminal') },
        { label: 'Reveal Folder in Finder', click: () => send('menu:reveal-folder') },
        { type: 'separator' },
        { label: 'Close Terminal', accelerator: 'CmdOrCtrl+W', click: () => send('menu:close-terminal') },
        { label: 'Close Window', accelerator: 'CmdOrCtrl+Shift+W', role: 'close' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' }, // for the rename field; a terminal has nothing to cut
        { label: 'Copy', accelerator: 'CmdOrCtrl+C', click: () => editCommand('copy', 'copy', 'copy:') },
        { label: 'Paste', accelerator: 'CmdOrCtrl+V', click: () => editCommand('paste', 'paste', 'paste:') },
        { label: 'Select All', accelerator: 'CmdOrCtrl+A', click: () => editCommand('select-all', 'selectAll', 'selectAll:') },
        { type: 'separator' },
        { label: 'Clear Terminal', accelerator: 'CmdOrCtrl+K', click: () => send('menu:clear-terminal') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Toggle Sidebar', accelerator: 'CmdOrCtrl+Shift+L', click: () => send('menu:toggle-sidebar') },
        { label: 'Filter Projects', accelerator: 'CmdOrCtrl+F', click: () => send('menu:find') },
        { label: 'Sort Sidebar: Attention First / Manual', accelerator: 'CmdOrCtrl+Shift+A', click: () => send('menu:toggle-sort') },
        { type: 'separator' },
        { label: 'Back', accelerator: 'CmdOrCtrl+[', click: () => send('menu:back') },
        { label: 'Forward', accelerator: 'CmdOrCtrl+]', click: () => send('menu:forward') },
        { type: 'separator' },
        { label: 'Next Terminal', accelerator: 'CmdOrCtrl+Shift+]', click: () => send('menu:next-terminal') },
        { label: 'Previous Terminal', accelerator: 'CmdOrCtrl+Shift+[', click: () => send('menu:prev-terminal') },
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({
          label: n === 9 ? 'Last Terminal' : `Terminal ${n}`,
          accelerator: `CmdOrCtrl+${n}`,
          visible: false,
          click: () => send('menu:select-index', n),
        })),
        { type: 'separator' },
        { label: 'Increase Font Size', accelerator: 'CmdOrCtrl+=', click: () => send('menu:font-size', 1) },
        { label: 'Decrease Font Size', accelerator: 'CmdOrCtrl+-', click: () => send('menu:font-size', -1) },
        { label: 'Reset Font Size', accelerator: 'CmdOrCtrl+0', click: () => send('menu:font-size', 0) },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Develop',
      submenu: [
        {
          label: 'Reload UI (Terminals Keep Running)',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: () => mainWindow && mainWindow.webContents.reload(),
        },
        {
          label: 'Relaunch App (Terminals Keep Running)',
          accelerator: 'CmdOrCtrl+Alt+R',
          click: () => {
            app.relaunch();
            app.quit();
          },
        },
        { type: 'separator' },
        {
          label: 'Restart Terminal Host…',
          click: async () => {
            const { response } = await dialog.showMessageBox(mainWindow, {
              type: 'warning',
              buttons: ['Restart Host', 'Cancel'],
              defaultId: 1,
              cancelId: 1,
              message: 'Restart the terminal host?',
              detail:
                'Every terminal is recreated with its scrollback, and Claude Code sessions are resumed. Any other program running in a terminal is stopped.',
            });
            if (response === 0) restartHost();
          },
        },
        { label: 'Show Host Log', click: () => shell.showItemInFolder(path.join(app.getPath('userData'), 'pty-host.log')) },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
    { role: 'windowMenu' }, // Minimize, Zoom, Bring All to Front and the list of open windows
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- Lifecycle ----------

app.whenReady().then(async () => {
  buildMenu();
  try {
    await connectHost();
  } catch (err) {
    dialog.showErrorBox('Terminal host failed to start', String(err && err.message ? err.message : err));
  }
  // The windows that were open last time; the first is the one that starts a
  // terminal when there is none at all.
  const saved = readSavedWindows();
  if (!saved.length) createWindow();
  // A window whose saved position is off every screen opens in the default
  // place, and then on the desktop in view: its old desktop may belong to a
  // display its new position is not on.
  saved.forEach((w, i) => createWindow({ key: w.key, bounds: onScreen(w.bounds) ? w.bounds : null, space: onScreen(w.bounds) ? w.space : null, empty: i > 0 }));
  // Menu commands go to a window that can be seen, if there is one.
  mainWindow = windows.filter((w) => w.inView).pop() || mainWindow;
  // Moving a window to another desktop tells the app nothing, so look now
  // and then; the list is written only when it has changed.
  setInterval(() => windows.length && !quitting && saveWindows(), 30000);

  nativeTheme.on('updated', () => sendAll('theme:changed', nativeTheme.shouldUseDarkColors));

  app.on('activate', () => {
    if (windows.length === 0) createWindow();
  });
});

// Terminals live in the host, so quitting the app leaves them running unless
// the user explicitly asked to close them too. That explicit quit also drops
// the host's snapshot, so the terminals do not come back on the next launch.
app.on('window-all-closed', () => app.quit());

app.on('before-quit', () => {
  quitting = true;
  // With every terminal closed, the extra windows would come back empty.
  if (windows.length) saveWindows(quitWithTerminals ? windows.slice(0, 1) : windows);
  if (quitWithTerminals && host) host.send({ t: 'shutdown', keepState: false });
});
