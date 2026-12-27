/* global Terminal, FitAddon, WebLinksAddon */
// Agent Coding renderer: the page inside the Electron window (xterm.js
// terminals, sidebar, title bar). It talks to the main process only through
// window.api (src/preload.js). UI settings and drafts are kept in localStorage,
// which Electron stores under ~/Library/Application Support/Agent Coding/.
//
// Several windows can be open, each running this page with its own set of
// terminals; the main process decides which terminals a window gets.
(() => {
  const api = window.api;

  const THEMES = {
    light: {
      background: '#ffffff',
      foreground: '#2b2b2b',
      cursor: '#2b2b2b',
      cursorAccent: '#ffffff',
      selectionBackground: 'rgba(74, 124, 247, 0.25)',
      black: '#000000',
      red: '#c91b00',
      green: '#00a600',
      yellow: '#b48b00',
      blue: '#2a5bd7',
      magenta: '#a627a4',
      cyan: '#0e7490',
      white: '#bfbfbf',
      brightBlack: '#666666',
      brightRed: '#e5473b',
      brightGreen: '#2bb84a',
      brightYellow: '#c9a000',
      brightBlue: '#4a7cf7',
      brightMagenta: '#c84fcd',
      brightCyan: '#1aa7bd',
      brightWhite: '#e5e5e5',
    },
    dark: {
      background: '#1e1e1e',
      foreground: '#d4d4d4',
      cursor: '#d4d4d4',
      cursorAccent: '#1e1e1e',
      selectionBackground: 'rgba(108, 156, 255, 0.3)',
      black: '#000000',
      red: '#f14c4c',
      green: '#23d18b',
      yellow: '#f5f543',
      blue: '#3b8eea',
      magenta: '#d670d6',
      cyan: '#29b8db',
      white: '#e5e5e5',
      brightBlack: '#666666',
      brightRed: '#f14c4c',
      brightGreen: '#23d18b',
      brightYellow: '#f5f543',
      brightBlue: '#3b8eea',
      brightMagenta: '#d670d6',
      brightCyan: '#29b8db',
      brightWhite: '#ffffff',
    },
  };

  const SHELL_NAMES = new Set(['zsh', 'bash', 'fish', 'sh', '-zsh', '-bash', 'login']);

  // ---------- State ----------

  const terminals = []; // ordered list of session objects
  let activeId = null;
  let fontSize = Number(localStorage.getItem('fontSize')) || 13;
  let defaultCwd = null;
  // Sidebar order: 'manual' (drag to reorder) or 'attention' (needs-you first).
  let sortMode = localStorage.getItem('sortMode') === 'attention' ? 'attention' : 'manual';

  const $ = (sel) => document.querySelector(sel);
  const sidebar = $('#sidebar');
  const list = $('#terminal-list');
  const container = $('#terminals');
  const emptyState = $('#empty-state');
  const titleName = $('#title-name');
  const titleCwd = $('#title-cwd');

  const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const currentTheme = () => (darkQuery.matches ? THEMES.dark : THEMES.light);

  const home = () => defaultCwd ? defaultCwd.replace(/\/Documents\/agent-coding$/, '') : null;
  function prettyPath(p) {
    const h = home();
    if (h && p.startsWith(h)) return '~' + p.slice(h.length);
    return p;
  }

  function uniqueName(base, except = null) {
    const taken = new Set(terminals.filter((t) => t !== except).map((t) => t.name));
    if (!taken.has(base)) return base;
    let n = 2;
    while (taken.has(`${base} ${n}`)) n++;
    return `${base} ${n}`;
  }

  // Is `name` what a terminal in project `base` gets automatically: the
  // project name, or the project name and a number?
  const isAutoName = (name, base) => !!name && !!base && (name === base || (name.startsWith(base + ' ') && /^\d+$/.test(name.slice(base.length + 1))));

  const byId = (id) => terminals.find((t) => t.id === id);

  // ---------- Attention (the notification dot) ----------
  //
  // A terminal asks for attention when something happens that the user has not
  // seen. "Seen" means the terminal is the active one, the window has focus, and
  // its viewport is scrolled to the end of the output. The dot stays until all
  // three hold, so clicking a terminal and then reading down to the bottom is
  // what clears it, not the click alone.
  //
  // Going quiet only earns a dot if the screen now shows something different
  // from what the user last saw (s.seenScreen, the screen's text as of the
  // last moment it was read). Output the user watched arrive, followed by
  // silence after they switched away, is not news. Nor are repaints that leave
  // the text as it was, such as the one programs with focus reporting make
  // when the terminal loses focus; output during a window after such a known
  // repaint trigger is ignored outright and counted as seen
  // (s.ignoreOutputUntil).
  //
  // Claude Code also redraws the chrome at the bottom of its screen on its
  // own schedule: the status row above the input box gains and loses notices
  // (update results, the effort level), the box shows a suggested follow-up a
  // few seconds after a reply, and the footer's key hints come and go. None
  // of that is the conversation moving, so the comparison leaves the chrome
  // out and looks only at the transcript above it.

  const atBottom = (s) => {
    const b = s.term.buffer.active;
    return b.viewportY >= b.baseY;
  };
  const isRead = (s) => s.id === activeId && document.hasFocus() && atBottom(s);

  // The text on screen, row by row. Claude Code repaints in place rather than
  // scrolling, so this (not the scrollback length) is what tells output that
  // changed something from output that merely redrew it.
  function screenText(s) {
    const b = s.term.buffer.active;
    const rows = [];
    for (let r = 0; r < s.term.rows; r++) {
      const line = b.getLine(b.baseY + r);
      rows.push(line ? line.translateToString(true).trimEnd() : '');
    }
    return rows;
  }

  // Claude Code's input box is drawn between two full-width rules near the
  // bottom of the screen, with a status row above it and a footer below.
  // Returns the index of the first of those chrome rows, or the row count
  // when the screen has no such box (a shell, another program, a dialog).
  const isRule = (row) => row.length >= 20 && (row.match(/─/g) || []).length >= row.length * 0.8;
  function chromeTop(rows) {
    const n = rows.length;
    let bottom = -1;
    for (let r = n - 1; r >= Math.max(0, n - 8); r--) {
      if (isRule(rows[r])) {
        bottom = r;
        break;
      }
    }
    if (bottom < 0) return n;
    for (let r = bottom - 1; r >= Math.max(0, bottom - 12); r--) {
      if (isRule(rows[r])) return Math.max(0, r - 1);
    }
    return n;
  }

  // Did the transcript change since the user last read this terminal? The
  // chrome is taken from whichever screen has less of it, so a dialog that
  // replaces the input box (which also draws rules) still counts as news.
  function screenChanged(s) {
    if (s.seenScreen === null) return true;
    const now = screenText(s);
    const top = Math.max(chromeTop(s.seenScreen), chromeTop(now));
    for (let r = 0; r < top; r++) {
      if ((now[r] || '') !== (s.seenScreen[r] || '')) return true;
    }
    return false;
  }

  // A terminal that newly wants you is stamped, so "attention first" can put
  // the latest at the top. The stamp is kept by the host with the name and
  // order, so the sidebar keeps its order across reloads and relaunches.
  // `again` (a bell, a program ending) restamps one that is still unread:
  // it has asked once more, so it goes back on top.
  function markAttention(s, again = false) {
    if (isRead(s) || (s.attention && !again)) return;
    s.attention = true;
    s.attentionAt = Date.now();
    api.setPtyMeta(s.id, { attentionAt: s.attentionAt });
  }

  function clearIfRead(s) {
    if (!s || !isRead(s)) return;
    s.seenScreen = screenText(s);
    if (!s.attention) return;
    s.attention = false;
    renderItem(s);
  }

  // Some output was drawn: if the user is looking, that is what they have now
  // seen; if it is a repaint we chose to ignore, count it as seen as well.
  function noteDrawn(s) {
    if (isRead(s)) clearIfRead(s);
    else if (Date.now() < s.ignoreOutputUntil) s.seenScreen = screenText(s);
  }

  window.addEventListener('focus', () => clearIfRead(byId(activeId)));
  // Losing window focus makes the active terminal's program repaint (see
  // activate); that repaint is not something new to read.
  window.addEventListener('blur', () => {
    const s = byId(activeId);
    if (s) s.ignoreOutputUntil = Date.now() + 600;
  });

  // ---------- Project emojis ----------
  //
  // Every project gets an emoji so terminals are easy to tell apart at a
  // glance. The emoji is chosen to fit the project: the first time a project
  // is seen, the main process asks Claude for one that matches the
  // directory's README, manifest and files. Until that answer arrives (and
  // for good if it never does) a placeholder from a fixed list is shown,
  // picked by hashing the name so it is at least stable within a session.
  // Only Claude's picks are remembered, so a project stuck with a placeholder
  // is asked about again on the next launch. No two projects share an emoji
  // while there are emojis left.

  const PLACEHOLDER_EMOJIS = [
    '🍎', '🍊', '🍋', '🍉', '🍇', '🍓', '🥝', '🥑', '🌽', '🥕', '🍄', '🌵',
    '🌲', '🌻', '🌸', '🍀', '🐙', '🐸', '🦊', '🐼', '🦋', '🐝', '🐢', '🦀',
    '🐳', '🦉', '🐧', '🦄', '🚀', '🛸', '🎈', '🎯', '🎲', '🎸', '🎨', '🧩',
    '🔮', '💎', '🔑', '🧭', '⚓', '🪁', '🏀', '⚽', '🎪', '🧲', '🔔', '🪐',
    '🌈', '⭐', '🔥', '🌊', '🧊', '🍩', '🧁', '🥨', '🍕', '🎁', '📦', '🧸',
  ];
  let emojiMap = {}; // project -> emoji chosen by Claude, persisted
  try {
    emojiMap = JSON.parse(localStorage.getItem('projectEmojiPicks') || '{}') || {};
  } catch (_) {}
  const placeholderEmojis = new Map(); // project -> placeholder, this session only
  const emojiAsked = new Set(); // projects Claude has been asked about this session
  let emojiQueue = Promise.resolve(); // one request at a time, so "taken" lists stay accurate

  function hashString(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
    return h >>> 0;
  }

  const takenEmojis = () => new Set([...Object.values(emojiMap), ...placeholderEmojis.values()]);

  function placeholderFor(project) {
    if (placeholderEmojis.has(project)) return placeholderEmojis.get(project);
    const taken = takenEmojis();
    let i = hashString(project) % PLACEHOLDER_EMOJIS.length;
    for (let n = 0; n < PLACEHOLDER_EMOJIS.length && taken.has(PLACEHOLDER_EMOJIS[i]); n++) i = (i + 1) % PLACEHOLDER_EMOJIS.length;
    placeholderEmojis.set(project, PLACEHOLDER_EMOJIS[i]);
    return PLACEHOLDER_EMOJIS[i];
  }

  function requestEmoji(project, cwd) {
    if (!cwd || emojiAsked.has(project)) return;
    emojiAsked.add(project);
    emojiQueue = emojiQueue
      .then(async () => {
        if (emojiMap[project]) return;
        const taken = takenEmojis();
        taken.delete(placeholderEmojis.get(project));
        const emoji = await api.suggestEmoji({ cwd, project, taken: [...taken] });
        if (!emoji || taken.has(emoji)) return; // keep the placeholder; try again next launch
        emojiMap[project] = emoji;
        placeholderEmojis.delete(project);
        try {
          localStorage.setItem('projectEmojiPicks', JSON.stringify(emojiMap));
        } catch (_) {}
        for (const s of terminals) {
          if (projectKey(s) === project) renderItem(s);
        }
        updateTitle();
      })
      .catch(() => {});
  }

  // Another window got an answer from Claude: show it here too.
  window.addEventListener('storage', (e) => {
    if (e.key !== 'projectEmojiPicks') return;
    try {
      emojiMap = JSON.parse(e.newValue || '{}') || {};
    } catch (_) {
      return;
    }
    for (const project of Object.keys(emojiMap)) placeholderEmojis.delete(project);
    for (const s of terminals) renderItem(s);
    updateTitle();
  });

  const projectKey = (s) => s.project || s.name;

  function emojiFor(s) {
    const project = projectKey(s);
    if (!project) return '';
    if (emojiMap[project]) return emojiMap[project];
    requestEmoji(project, s.cwd);
    return placeholderFor(project);
  }

  const displayName = (s) => `${emojiFor(s)} ${s.name}`.trim();

  // ---------- Ordering ----------

  // The order the sidebar shows (and that ⌘1…9 / next / previous follow).
  // "Attention first" is newest call for attention on top: a terminal jumps
  // up when it wants you and then stays where it is, reading it or its
  // program working does not move it, until another one jumps above it.
  // Terminals that never asked keep the manual order below.
  function displayOrder() {
    if (sortMode !== 'attention') return terminals.slice();
    return terminals
      .map((t, i) => [t, i])
      .sort((a, b) => (b[0].attentionAt || 0) - (a[0].attentionAt || 0) || a[1] - b[1])
      .map(([t]) => t);
  }

  // ---------- Filter ----------
  //
  // The search field at the top of the sidebar hides terminals whose name,
  // project, folder or program does not contain what was typed. The text is a
  // draft like any other field: saved on every keystroke, keyed to this window
  // (its number is stable across relaunches), and cleared only by emptying it
  // or pressing Escape.
  const filterInput = $('#sidebar-filter');
  const windowKey = new URLSearchParams(location.search).get('window') || '1';
  const filterKey = `sidebarFilter:${windowKey}`;
  try {
    filterInput.value = localStorage.getItem(filterKey) || '';
  } catch (_) {}
  const filterText = () => filterInput.value.trim().toLowerCase();

  function matchesFilter(s, q = filterText()) {
    if (!q) return true;
    // Only the part of the folder below the default one (or its last name):
    // the whole path would make "users" or "agent" match every terminal.
    let where = s.cwd || '';
    if (defaultCwd && where.startsWith(defaultCwd + '/')) where = where.slice(defaultCwd.length + 1);
    else where = where.split('/').pop();
    const hay = [s.name, s.project, where, s.process, s.title, emojiMap[projectKey(s)]];
    return hay.some((h) => h && String(h).toLowerCase().includes(q));
  }

  // What ⌘1…9 and next / previous step through: the shown order, less what
  // the filter hides.
  const visibleOrder = () => displayOrder().filter((t) => matchesFilter(t));

  let filterEmptyEl = null;
  function applyFilter() {
    const q = filterText();
    let shown = 0;
    for (const t of terminals) {
      if (!t.li) continue;
      // An item being renamed stays: hiding it would strand its field.
      const ok = matchesFilter(t, q) || !!t.li.querySelector('.name-input');
      t.li.classList.toggle('filtered-out', !ok);
      if (ok) shown++;
    }
    const none = q && terminals.length && !shown;
    if (none && !filterEmptyEl) {
      filterEmptyEl = document.createElement('div');
      filterEmptyEl.className = 'filter-empty';
      list.before(filterEmptyEl);
    }
    if (filterEmptyEl) {
      filterEmptyEl.hidden = !none;
      filterEmptyEl.textContent = 'No matching terminals';
    }
  }

  function clearFilter() {
    if (!filterInput.value) return;
    filterInput.value = '';
    filterInput.dispatchEvent(new Event('input'));
  }

  filterInput.addEventListener('input', () => {
    try {
      if (filterInput.value) localStorage.setItem(filterKey, filterInput.value);
      else localStorage.removeItem(filterKey);
    } catch (_) {}
    applyFilter();
  });
  filterInput.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      clearFilter();
      focusActive();
    } else if (e.key === 'Enter') {
      if (e.isComposing) return; // Enter that confirms an IME composition
      const first = visibleOrder()[0];
      if (first) activate(first.id);
      else focusActive();
    }
  });

  // Re-append the <li>s in display order (cheap; the DOM only moves what changed).
  function layoutList() {
    const ordered = displayOrder();
    ordered.forEach((t, i) => {
      if (!t.li) return;
      if (list.children[i] !== t.li) list.insertBefore(t.li, list.children[i] || null);
      t.li.draggable = sortMode === 'manual';
    });
    applyFilter();
  }

  function saveManualOrder() {
    terminals.forEach((t, i) => api.setPtyMeta(t.id, { order: i }));
  }

  function moveTerminal(s, beforeTarget) {
    const from = terminals.indexOf(s);
    // Dropped right where it already is (just below the item above it).
    if (from === -1 || beforeTarget === s) return;
    terminals.splice(from, 1);
    const to = beforeTarget ? terminals.indexOf(beforeTarget) : terminals.length;
    terminals.splice(to, 0, s);
    saveManualOrder();
    layoutList();
  }

  function setSortMode(mode) {
    sortMode = mode;
    localStorage.setItem('sortMode', mode);
    const btn = $('#sort-toggle');
    btn.textContent = mode === 'attention' ? 'attention first' : 'manual';
    btn.classList.toggle('attention-first', mode === 'attention');
    btn.title =
      mode === 'attention'
        ? 'Sort: the terminal that most recently needed you on top. Click for manual order (drag to reorder).'
        : 'Sort: manual order (drag to reorder). Click to put the terminal that most recently needed you on top.';
    layoutList();
  }

  // ---------- Terminal creation ----------

  async function createTerminal(cwd) {
    // A new terminal should not open hidden by the filter.
    clearFilter();
    const probe = makeTerm();
    let info;
    try {
      info = await api.createPty({ cwd, cols: probe.term.cols, rows: probe.term.rows });
    } catch (err) {
      // No shell: take the empty pane away again, or it sits on top of the
      // terminal that was open.
      console.error('could not start a terminal:', err);
      probe.term.dispose();
      probe.el.remove();
      focusActive();
      return null;
    }
    const session = openSession(info, probe);
    activate(session.id);
    return session;
  }

  // Build an xterm instance in a fresh (temporarily visible) container so the
  // fit addon can measure it.
  function makeTerm() {
    const el = document.createElement('div');
    el.className = 'term-container';
    container.appendChild(el);

    const term = new Terminal({
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim(),
      fontSize,
      lineHeight: 1.2,
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 10000,
      macOptionIsMeta: true,
      allowProposedApi: true,
      theme: currentTheme(),
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon.WebLinksAddon((_e, uri) => api.openExternal(uri)));

    // Temporarily show so fit can measure, then hide if not active.
    el.classList.add('visible');
    term.open(el);
    fit.fit();
    return { term, fit, el };
  }

  // Wire up the UI for a terminal that exists in the host: either one we just
  // created, or one we are reattaching to after a reload / relaunch.
  function openSession(info, { term, fit, el }, scrollback = '') {
    const { id, cwd: realCwd, shell, project, meta = {} } = info;
    const renamed = !!meta.renamed;
    // An automatic name ("project 3") stays with its terminal across reloads
    // rather than being dealt out again by position in the sidebar.
    const base = project || realCwd.split('/').filter(Boolean).pop() || realCwd;
    const keepsName = meta.name && (renamed || isAutoName(meta.name, base)) && !terminals.some((t) => t.name === meta.name);

    const session = {
      id,
      name: keepsName ? meta.name : uniqueName(renamed && meta.name ? meta.name : base),
      renamed, // true once the user picks a name by hand; auto-naming then stops
      project: project || null, // repo / folder name, which also picks the emoji
      cwd: realCwd,
      process: info.process || shell,
      term,
      fit,
      el,
      li: null,
      exited: false,
      // Activity state shown in the sidebar:
      //   idle    – a shell sitting at its prompt
      //   running – a program is producing output
      //   waiting – a program went quiet (or rang the bell): it wants input
      state: 'idle',
      attention: false, // state changed while this terminal was in the background
      seenScreen: null, // screen text as of the last time the user read this terminal
      settleTimer: null,
      ignoreOutputUntil: 0,
      attentionAt: meta.attentionAt || 0, // when it last asked for you (orders "attention first")
      restoredUntil: 0, // output that ends before this is the reattach repaint
      lastOutputAt: 0,
      // Restored by a new host from its snapshot and still at the shell: the
      // host is about to type `claude --resume` here (see onPtyProcess).
      resumeAfter: 0,
      replaying: false, // true while saved scrollback is being written to xterm
    };
    terminals.push(session);

    // While old scrollback is being replayed, xterm answers the queries in it
    // (background colour, device attributes, cursor position) all over again.
    // Those answers must not reach the pty: the program that asked is long
    // past them, and a shell echoes them at its prompt as
    // "11;rgb:ffff/ffff/ffff1;2c". What the user types meanwhile must still
    // get through. xterm tells the two apart, but only on its internal core
    // service; if that ever goes away, typing during a replay is dropped too.
    let typed = false;
    try {
      term._core.coreService.onUserInput(() => {
        typed = true;
      });
    } catch (_) {}
    const toPty = (data) => {
      const fromUser = typed;
      typed = false;
      if (session.replaying && !fromUser) return;
      api.writePty(id, data);
    };
    term.onData(toPty);
    term.onBinary(toPty);
    term.onResize(({ cols, rows }) => api.resizePty(id, cols, rows));
    // Claude Code rings the bell when it finishes and wants you back.
    term.onBell(() => {
      if (session.replaying) return; // a bell from long ago, in the scrollback
      setState(session, 'waiting');
      markAttention(session, true);
      renderItem(session);
    });
    // Scrolling to the end of the output counts as having read it.
    term.onScroll(() => clearIfRead(session));
    term.onTitleChange((title) => {
      // Shells / programs that set the window title (e.g. "claude") show it as subtitle.
      if (title && title.trim()) {
        session.title = title.trim();
        renderItem(session);
      }
    });

    term.attachCustomKeyEventHandler((e) => {
      // Keep ⌘-shortcuts out of the terminal; the app menu handles them.
      if (e.metaKey && !e.ctrlKey && !e.altKey) return false;
      // Shift+Enter inserts a newline instead of submitting. xterm.js would
      // send a plain carriage return, indistinguishable from Enter, so send a
      // line feed instead (what Ctrl+J sends): Claude Code's input box treats
      // it as a newline, and a shell at its prompt treats it like Enter.
      if (e.key === 'Enter' && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.type === 'keydown') api.writePty(id, '\n');
        return false;
      }
      return true;
    });

    session.li = buildItem(session);
    list.appendChild(session.li);
    layoutList();
    if (!scrollback) api.setPtyMeta(id, { order: terminals.length - 1 });
    if (!renamed && session.name !== meta.name) api.setPtyMeta(id, { name: session.name });

    if (scrollback) {
      // Replay what the host buffered, then poke the foreground program so a
      // full-screen app (like Claude Code) repaints itself for the new size.
      session.replaying = true;
      term.write(scrollback, () => {
        session.replaying = false;
        try {
          fit.fit();
        } catch (_) {}
        api.resizePty(id, term.cols, term.rows, true);
        term.scrollToBottom();
        // What was restored counts as seen, and so does the repaint the poke
        // above is about to cause.
        session.seenScreen = screenText(session);
        session.ignoreOutputUntil = Date.now() + 1500;
        // The repaint can come later than that: on a relaunch every terminal
        // replays at once, and the program repaints twice (the poke is two
        // resizes). Output that has stopped by then is the repaint, so it is
        // taken as seen rather than earning a dot (see noteOutput).
        session.restoredUntil = Date.now() + RESTORE_GRACE_MS;
        // The banner is the last thing in a terminal the host has just
        // recreated; anything later in the scrollback means it is old news.
        if (SHELL_NAMES.has(session.process) && scrollback.slice(-4096).includes('[restored from ')) session.resumeAfter = Date.now();
      });
    }
    return session;
  }

  // Reconnect to this window's terminals, which the host kept alive across a
  // reload / relaunch. Also how a terminal moved here from another window
  // arrives (`adopting`): it is then the one not shown yet, it goes to the end
  // of the sidebar and comes to the front.
  async function attachExisting(adopting = false) {
    const existing = ((await api.listPtys()) || []).filter((x) => !byId(x.id));
    if (!existing.length) return false;
    const orderOf = (x) => (x.meta && Number.isFinite(x.meta.order) ? x.meta.order : Number.MAX_SAFE_INTEGER);
    existing.sort((a, b) => orderOf(a) - orderOf(b) || a.id - b.id);
    let last = null;
    for (const info of existing) {
      // Its place in the other window's order means nothing here.
      if (adopting && info.meta) delete info.meta.order;
      const parts = makeTerm();
      last = openSession(info, parts, info.scrollback || '');
    }
    if (adopting) saveManualOrder();
    const remembered = Number(sessionStorage.getItem('activeId'));
    if (adopting && last && !matchesFilter(last)) clearFilter();
    const target = (adopting && last) || byId(remembered) || terminals[0];
    activate(target.id);
    return true;
  }
  api.onAdopt(() => attachExisting(true));

  // ---------- Sidebar items ----------

  let dragging = null; // session being dragged for reordering
  const clearDropMarkers = () => list.querySelectorAll('.drop-before, .drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));

  function buildItem(s) {
    const li = document.createElement('li');
    li.dataset.id = s.id;

    const dot = document.createElement('span');
    dot.className = 'status';
    dot.title = '';

    const label = document.createElement('div');
    label.className = 'label';
    const name = document.createElement('div');
    name.className = 'name';
    const emoji = document.createElement('span');
    emoji.className = 'emoji';
    const nameText = document.createElement('span');
    nameText.className = 'name-text';
    name.append(emoji, nameText);
    const sub = document.createElement('div');
    sub.className = 'sub';
    label.append(name, sub);

    const close = document.createElement('button');
    close.className = 'close';
    close.title = 'Close terminal (⌘W)';
    close.textContent = '×';

    li.append(dot, label, close);

    li.addEventListener('click', (e) => {
      if (e.target === close) return;
      activate(s.id);
    });
    name.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      startRename(s);
    });
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      closeTerminal(s.id);
    });

    // Manual reordering by dragging items.
    li.draggable = sortMode === 'manual';
    li.addEventListener('dragstart', (e) => {
      if (sortMode !== 'manual') return e.preventDefault();
      dragging = s;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/x-terminal-id', String(s.id));
      li.classList.add('dragging');
    });
    li.addEventListener('dragend', () => {
      dragging = null;
      li.classList.remove('dragging');
      clearDropMarkers();
    });
    li.addEventListener('dragover', (e) => {
      if (!dragging || dragging === s) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const r = li.getBoundingClientRect();
      const before = e.clientY < r.top + r.height / 2;
      clearDropMarkers();
      li.classList.add(before ? 'drop-before' : 'drop-after');
    });
    li.addEventListener('drop', (e) => {
      if (!dragging || dragging === s) return;
      e.preventDefault();
      const r = li.getBoundingClientRect();
      const before = e.clientY < r.top + r.height / 2;
      const moved = dragging;
      const target = before ? s : terminals[terminals.indexOf(s) + 1] || null;
      clearDropMarkers();
      moveTerminal(moved, target);
    });

    s.nameEl = nameText;
    s.emojiEl = emoji;
    s.subEl = sub;
    s.statusEl = dot;
    renderItem(s, li);
    return li;
  }

  function renderItem(s, li = s.li) {
    if (!li) return;
    s.emojiEl.textContent = emojiFor(s);
    // Not while the name is being edited: that would throw the field away.
    if (!s.nameEl.querySelector('input')) s.nameEl.textContent = s.name;
    const proc = s.process || '';
    let sub;
    if (s.exited) sub = 'exited';
    else if (proc && !SHELL_NAMES.has(proc)) {
      sub = s.title && s.title !== proc ? `${proc} · ${s.title}` : proc;
      if (s.state === 'waiting') sub += ' · waiting for you';
      else if (s.state === 'running') sub += ' · working';
    } else sub = prettyPath(s.cwd);
    s.subEl.textContent = sub;
    li.classList.toggle('active', s.id === activeId);
    li.classList.toggle('attention', !!s.attention);
    li.classList.toggle('exited', s.exited);
    for (const st of ['idle', 'running', 'waiting']) li.classList.toggle(`state-${st}`, s.state === st);
    if (sortMode === 'attention') layoutList();
    else applyFilter();
    s.statusEl.title = s.exited ? 'Exited' : s.state === 'running' ? 'Working' : s.attention ? 'Waiting for you: unread output' : '';
  }

  // A rename in progress is a draft: it is saved to localStorage on every
  // keystroke, keyed by terminal, and comes back if the UI reloads mid-edit.
  // It is cleared only when the rename is committed or deliberately escaped.
  const renameDraftKey = (s) => `renameDraft:${s.id}`;
  const readRenameDraft = (s) => {
    try {
      return localStorage.getItem(renameDraftKey(s));
    } catch (_) {
      return null;
    }
  };
  const writeRenameDraft = (s, v) => {
    try {
      if (v === null) localStorage.removeItem(renameDraftKey(s));
      else localStorage.setItem(renameDraftKey(s), v);
    } catch (_) {}
  };

  function startRename(s) {
    if (!s.nameEl || s.nameEl.querySelector('input')) return;
    const input = document.createElement('input');
    input.className = 'name-input';
    const draft = readRenameDraft(s);
    input.value = draft !== null ? draft : s.name;
    s.nameEl.textContent = '';
    s.nameEl.appendChild(input);
    s.li.draggable = false; // so dragging inside the field selects text
    input.focus();
    input.select();
    input.addEventListener('input', () => writeRenameDraft(s, input.value));

    const finish = (commit) => {
      if (!input.isConnected) return;
      const v = input.value.trim();
      if (commit && v && v !== s.name) {
        s.name = v;
        s.renamed = true;
        api.setPtyMeta(s.id, { name: v, renamed: true });
      }
      writeRenameDraft(s, null);
      input.remove();
      renderItem(s);
      layoutList(); // makes the item draggable again
      updateTitle();
      focusActive();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
      e.stopPropagation();
    });
    input.addEventListener('blur', () => finish(true));
  }

  // ---------- Activation / layout ----------

  // ---------- Back and forward ----------
  //
  // The trail of terminals this window has had in front, like a browser's
  // history: Back returns to the one before, Forward undoes that, and going
  // somewhere new from the middle drops what was ahead. Kept in
  // sessionStorage, so it survives a reload of the window.
  let trail = [];
  let trailPos = -1;

  function saveTrail() {
    try {
      sessionStorage.setItem('trail', JSON.stringify({ trail, trailPos }));
    } catch (_) {}
  }

  function loadTrail() {
    try {
      const saved = JSON.parse(sessionStorage.getItem('trail') || 'null');
      if (saved && Array.isArray(saved.trail) && saved.trail[saved.trailPos] !== undefined) ({ trail, trailPos } = saved);
    } catch (_) {}
  }

  function noteVisit(id) {
    if (trail[trailPos] === id) return; // arrived by Back or Forward, or already here
    trail = trail.slice(Math.max(0, trailPos - 98), trailPos + 1);
    trail.push(id);
    trailPos = trail.length - 1;
    saveTrail();
  }

  // A terminal that is gone leaves the trail, and what it stood between
  // closes up: A, B, A without B is one stop, not two.
  function forgetVisits(gone) {
    const kept = [];
    let pos = -1;
    trail.forEach((id, i) => {
      if (!gone(id)) {
        if (kept[kept.length - 1] !== id) kept.push(id);
      }
      if (i === trailPos) pos = kept.length - 1;
    });
    trail = kept;
    // The stop in front was the oldest and is gone: stand on the next one, so
    // what lies ahead is still there to go forward to.
    trailPos = kept.length ? Math.max(0, pos) : -1;
    saveTrail();
    updateNavButtons(); // also when the terminal that went was not in front
  }

  function navigate(dir) {
    const to = trail[trailPos + dir];
    if (to === undefined || !byId(to)) return;
    trailPos += dir;
    saveTrail();
    activate(to);
  }

  const navBack = $('#nav-back');
  const navForward = $('#nav-forward');
  function updateNavButtons() {
    navBack.disabled = trailPos <= 0;
    navForward.disabled = trailPos >= trail.length - 1;
  }
  for (const [btn, dir] of [[navBack, -1], [navForward, 1]]) {
    btn.addEventListener('click', () => {
      navigate(dir);
      focusActive();
    });
  }

  function activate(id) {
    const s = byId(id);
    if (!s) return;
    noteVisit(id);
    const previous = byId(activeId);
    if (previous && previous !== s) {
      // Programs with focus reporting on (Claude Code does this) repaint a few
      // bytes when the terminal loses focus. That is not real activity.
      previous.ignoreOutputUntil = Date.now() + 600;
    }
    activeId = id;
    try {
      sessionStorage.setItem('activeId', String(id));
    } catch (_) {}
    for (const t of terminals) {
      t.el.classList.toggle('visible', t.id === id);
    }
    for (const t of terminals) renderItem(t);
    updateTitle();
    requestAnimationFrame(() => {
      fitActive();
      // Not while a name is being edited: the double-click that opens the
      // rename field also selects the terminal, and this runs after it.
      if (!document.querySelector('.name-input')) s.term.focus();
      clearIfRead(s); // already at the end: nothing left to read
    });
  }

  function fitActive() {
    const s = byId(activeId);
    if (!s) return;
    try {
      s.fit.fit();
    } catch (_) {}
  }

  function focusActive() {
    const s = byId(activeId);
    if (s) s.term.focus();
  }

  // The text field that has the keyboard, if any (the rename field).
  const editingInput = () => (document.activeElement && document.activeElement.tagName === 'INPUT' ? document.activeElement : null);

  function updateTitle() {
    const s = byId(activeId);
    emptyState.classList.toggle('visible', terminals.length === 0);
    updateNavButtons();
    if (!s) {
      titleName.textContent = '';
      titleCwd.textContent = '';
      document.title = 'Agent Coding';
      return;
    }
    titleName.textContent = displayName(s);
    titleCwd.textContent = prettyPath(s.cwd);
    document.title = `${displayName(s)} — Agent Coding`;
  }

  new ResizeObserver(() => fitActive()).observe(container);

  // ---------- Closing ----------

  async function closeTerminal(id) {
    const s = byId(id);
    if (!s) return;
    const running = s.process && !SHELL_NAMES.has(s.process) && !s.exited;
    if (running) {
      const ok = await api.confirm(
        `Close "${s.name}"?`,
        `"${s.process}" is still running in this terminal and will be terminated.`
      );
      if (!ok) {
        focusActive();
        return;
      }
    }
    removeSession(s, true);
  }

  function removeSession(s, kill) {
    const idx = terminals.indexOf(s);
    if (idx === -1) return;
    // Where it sits on screen, so closing it selects the one below it there.
    const before = visibleOrder();
    const shownAt = before.indexOf(s);
    if (kill) api.killPty(s.id);
    clearTimeout(s.settleTimer);
    writeRenameDraft(s, null);
    terminals.splice(idx, 1);
    forgetVisits((id) => id === s.id);
    s.term.dispose();
    s.el.remove();
    s.li.remove();
    applyFilter(); // may leave nothing matching
    if (activeId === s.id) {
      const rest = before.filter((t) => t !== s);
      const next = (shownAt >= 0 && (rest[shownAt] || rest[rest.length - 1])) || terminals[Math.min(idx, terminals.length - 1)];
      activeId = null;
      if (next) activate(next.id);
      else updateTitle();
    }
  }

  // ---------- PTY events ----------

  const QUIET_MS = 1500; // no output for this long = the program is waiting
  const RESTORE_GRACE_MS = 8000; // after a reattach, see openSession

  const isProgram = (s) => s.process && !SHELL_NAMES.has(s.process) && !s.exited;

  function setState(s, state) {
    if (s.state === state) return;
    s.state = state;
    renderItem(s);
  }

  function noteOutput(s) {
    if (Date.now() < s.ignoreOutputUntil) return;
    s.lastOutputAt = Date.now();
    if (!isProgram(s)) {
      setState(s, 'idle');
      return;
    }
    setState(s, 'running');
    clearTimeout(s.settleTimer);
    s.settleTimer = setTimeout(() => {
      if (!isProgram(s)) return setState(s, 'idle');
      // Output that stopped during the scrollback replay or the reattach
      // grace was the repaint, not news. (A replay still going has no
      // seenScreen yet, so a comparison would always say "changed".)
      if (s.replaying || s.lastOutputAt < s.restoredUntil) s.seenScreen = screenText(s);
      else if (screenChanged(s)) markAttention(s);
      setState(s, 'waiting');
      renderItem(s);
    }, QUIET_MS);
  }

  api.onPtyData((id, data) => {
    const s = byId(id);
    if (!s) return;
    s.term.write(data, () => noteDrawn(s));
    noteOutput(s);
  });

  api.onPtyExit((id, code) => {
    const s = byId(id);
    if (!s) return;
    s.exited = true;
    clearTimeout(s.settleTimer);
    s.state = 'idle';
    s.term.write(`\r\n\x1b[2m[process exited with code ${code}]\x1b[0m\r\n`);
    renderItem(s);
    // Close cleanly-exited shells automatically, like Terminal.app does.
    if (code === 0) setTimeout(() => removeSession(s, false), 300);
  });

  // The shell changed directory: follow it in the sidebar unless the user
  // renamed this terminal themselves.
  api.onPtyCwd((id, cwd, project) => {
    const s = byId(id);
    if (!s) return;
    s.cwd = cwd;
    if (project) s.project = project;
    if (!s.renamed && project && !isAutoName(s.name, project)) {
      s.name = uniqueName(project, s);
      api.setPtyMeta(id, { name: s.name });
    }
    renderItem(s);
    if (id === activeId) updateTitle();
  });

  api.onPtyProcess((id, name) => {
    const s = byId(id);
    if (!s) return;
    const wasProgram = isProgram(s);
    s.process = name;
    if (SHELL_NAMES.has(name)) {
      s.title = null;
      clearTimeout(s.settleTimer);
      // A program just finished while you were not looking: worth a look.
      if (wasProgram) markAttention(s, true);
      s.state = 'idle';
    } else if (!wasProgram) {
      // The host resuming Claude after a restart: about twenty of them start
      // at once and take a while to draw the conversation. That is not news.
      if (s.resumeAfter && Date.now() - s.resumeAfter < 60000) s.restoredUntil = Date.now() + 2 * RESTORE_GRACE_MS;
      s.resumeAfter = 0;
      noteOutput(s); // a program just started
    }
    renderItem(s);
  });

  // ---------- Theme / font ----------

  function applyTheme() {
    const theme = currentTheme();
    for (const t of terminals) t.term.options.theme = theme;
  }
  darkQuery.addEventListener('change', applyTheme);
  api.onThemeChanged(() => setTimeout(applyTheme, 50));

  function setFontSize(delta) {
    fontSize = delta === 0 ? 13 : Math.min(28, Math.max(9, fontSize + delta));
    localStorage.setItem('fontSize', String(fontSize));
    for (const t of terminals) t.term.options.fontSize = fontSize;
    fitActive();
  }

  // ---------- Sidebar: toggle & resize ----------

  function setSidebarCollapsed(collapsed) {
    sidebar.style.setProperty('--sidebar-width', sidebar.offsetWidth + 'px');
    sidebar.classList.toggle('collapsed', collapsed);
    localStorage.setItem('sidebarCollapsed', collapsed ? '1' : '0');
    setTimeout(fitActive, 200);
  }
  $('#toggle-sidebar').addEventListener('click', () => {
    setSidebarCollapsed(!sidebar.classList.contains('collapsed'));
    focusActive();
  });
  if (localStorage.getItem('sidebarCollapsed') === '1') {
    sidebar.style.transition = 'none';
    setSidebarCollapsed(true);
    requestAnimationFrame(() => (sidebar.style.transition = ''));
  }
  const savedWidth = Number(localStorage.getItem('sidebarWidth'));
  if (savedWidth) sidebar.style.width = savedWidth + 'px';

  (() => {
    const resizer = $('#sidebar-resizer');
    let startX = 0;
    let startW = 0;
    const onMove = (e) => {
      const w = Math.min(480, Math.max(160, startW + (e.clientX - startX)));
      sidebar.style.width = w + 'px';
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      localStorage.setItem('sidebarWidth', String(sidebar.offsetWidth));
      focusActive();
    };
    resizer.addEventListener('mousedown', (e) => {
      startX = e.clientX;
      startW = sidebar.offsetWidth;
      document.body.style.cursor = 'col-resize';
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
      e.preventDefault();
    });
  })();

  // ---------- Buttons & menu ----------

  async function newTerminalInFolder() {
    const folder = await api.pickFolder();
    if (folder) createTerminal(folder);
    else focusActive();
  }

  const newBtn = $('#new-terminal');
  newBtn.addEventListener('click', () => createTerminal(defaultCwd));
  newBtn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    newTerminalInFolder();
  });

  const step = (dir) => {
    if (terminals.length < 2) return;
    const order = visibleOrder();
    if (!order.length) return;
    const idx = order.findIndex((t) => t.id === activeId);
    // From a terminal the filter hides, step to the first / last match.
    const next = idx === -1 ? order[dir > 0 ? 0 : order.length - 1] : order[(idx + dir + order.length) % order.length];
    activate(next.id);
  };

  api.onMenu('new-terminal', () => createTerminal(defaultCwd));
  api.onMenu('new-terminal-in-folder', newTerminalInFolder);
  api.onMenu('close-terminal', () => activeId != null && closeTerminal(activeId));
  api.onMenu('rename-terminal', () => {
    const s = byId(activeId);
    if (!s) return;
    if (!matchesFilter(s)) clearFilter(); // a field in a hidden item cannot take the keyboard
    startRename(s);
  });
  api.onMenu('move-terminal', async (where) => {
    const s = byId(activeId);
    // The terminal keeps running in the host; only this window lets go of it.
    if (s && (await api.moveTerminal(s.id, where))) removeSession(s, false);
  });
  api.onMenu('reveal-folder', () => {
    const s = byId(activeId);
    if (s) api.revealPath(s.cwd);
  });
  api.onMenu('toggle-sidebar', () => setSidebarCollapsed(!sidebar.classList.contains('collapsed')));
  api.onMenu('back', () => navigate(-1));
  api.onMenu('forward', () => navigate(1));
  api.onMenu('next-terminal', () => step(1));
  api.onMenu('prev-terminal', () => step(-1));
  api.onMenu('select-index', (n) => {
    const order = visibleOrder();
    const t = n === 9 ? order[order.length - 1] : order[n - 1];
    if (t) activate(t.id);
  });
  api.onMenu('find', () => {
    if (sidebar.classList.contains('collapsed')) setSidebarCollapsed(false);
    filterInput.focus();
    filterInput.select();
  });
  api.onMenu('toggle-sort', () => setSortMode(sortMode === 'attention' ? 'manual' : 'attention'));
  api.onMenu('font-size', (d) => setFontSize(d));
  api.onMenu('clear-terminal', () => {
    const s = byId(activeId);
    if (!s) return;
    s.term.clear();
    // At a shell prompt the host forgets the scrollback too, so it does not
    // come back on the next reload. Not under a running program: its early
    // output set up the screen and would be lost to a reload.
    if (!isProgram(s)) api.clearPty(s.id);
  });
  // Copy, Paste and Select All belong to a text field (the rename field or
  // the sidebar filter) while it has the keyboard. Sent to the terminal instead, ⌘C would interrupt the program
  // running there and ⌘V would paste into it.
  api.onMenu('copy', async () => {
    const input = editingInput();
    if (input) {
      const sel = input.value.slice(input.selectionStart, input.selectionEnd);
      if (sel) await navigator.clipboard.writeText(sel);
      return;
    }
    const s = byId(activeId);
    if (!s) return;
    const sel = s.term.getSelection();
    if (sel) {
      await navigator.clipboard.writeText(sel);
      s.term.clearSelection();
    } else {
      api.writePty(s.id, '\x03'); // no selection: behave like Ctrl+C
    }
  });
  api.onMenu('paste', async () => {
    const input = editingInput();
    if (input) {
      const { text } = await api.readClipboard();
      if (!text) return;
      input.setRangeText(text.replace(/\s*[\r\n]+\s*/g, ' '), input.selectionStart, input.selectionEnd, 'end');
      input.dispatchEvent(new Event('input')); // saves the draft
      return;
    }
    const s = byId(activeId);
    if (s) pasteClipboard(s);
  });
  api.onMenu('select-all', () => {
    const input = editingInput();
    if (input) return input.select();
    const s = byId(activeId);
    if (s) s.term.selectAll();
  });

  // ---------- Images: paste & drag-and-drop ----------

  // Escape a path the way Terminal.app / iTerm do when you drop a file, which
  // is the form Claude Code expects when it looks for image paths in a prompt.
  // (The `u` flag keeps an emoji in a name whole; without it each half gets its own backslash.)
  const shellEscape = (p) => p.replace(/[^A-Za-z0-9_\-./~]/gu, (c) => '\\' + c);

  function pastePaths(s, paths) {
    if (!paths.length) return;
    s.term.paste(paths.map(shellEscape).join(' ') + ' ');
    s.term.focus();
  }

  // Programs that read the clipboard themselves when they receive Ctrl+V.
  // Claude Code does this and turns a screenshot into a real image attachment.
  const readsClipboardOnCtrlV = (s) => /claude|node/i.test(s.process || '');

  async function pasteClipboard(s) {
    const { text, hasImage, files } = await api.readClipboard();
    // Copied files (a screenshot tool that copies the file, or Copy in
    // Finder) go in as paths, exactly as if they had been dropped here.
    // Before the text: Finder also puts the file's name there.
    if (files && files.length) return pastePaths(s, files);
    if (text) {
      s.term.paste(text);
      return;
    }
    if (!hasImage) return;
    if (readsClipboardOnCtrlV(s)) {
      // Let Claude Code grab the image from the clipboard itself.
      api.writePty(s.id, '\x16');
      return;
    }
    // Plain shell: save the image and paste its path.
    const file = await api.saveClipboardImage();
    if (file) pastePaths(s, [file]);
  }

  async function filesToPaths(fileList) {
    const paths = [];
    for (const file of fileList) {
      const p = api.pathForFile(file);
      if (p) {
        paths.push(p);
        continue;
      }
      // No path on disk (e.g. an image dragged out of a browser): save it first.
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const saved = await api.saveTempFile(file.name || 'image.png', bytes);
        if (saved) paths.push(saved);
      } catch (_) {}
    }
    return paths;
  }

  (() => {
    const main = $('#main');
    let depth = 0;
    const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');

    main.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth++;
      main.classList.add('drop-target');
    });
    main.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    main.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) main.classList.remove('drop-target');
    });
    // A file dropped anywhere else (the sidebar, the title bar) would make the
    // window navigate to that file and replace the whole UI.
    for (const type of ['dragover', 'drop']) {
      document.addEventListener(type, (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        if (!main.contains(e.target)) e.dataTransfer.dropEffect = 'none';
      });
    }
    main.addEventListener('drop', async (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      main.classList.remove('drop-target');
      const s = byId(activeId);
      if (!s) return;
      const paths = await filesToPaths(Array.from(e.dataTransfer.files));
      pastePaths(s, paths);
    });
  })();

  $('#sort-toggle').addEventListener('click', () => {
    setSortMode(sortMode === 'attention' ? 'manual' : 'attention');
    focusActive();
  });
  setSortMode(sortMode);

  // Clicking anywhere in the main pane refocuses the terminal.
  $('#main').addEventListener('mousedown', (e) => {
    if (e.target.closest('button')) return;
    setTimeout(focusActive, 0);
  });

  // ---------- Boot ----------

  api.onHostDisconnected(() => {
    for (const t of terminals) t.term.write('\r\n\x1b[2m[terminal host disconnected]\x1b[0m\r\n');
  });
  api.onHostReconnected(() => location.reload());

  (async () => {
    defaultCwd = await api.defaultCwd();
    loadTrail();
    const attached = await attachExisting();
    forgetVisits((id) => !byId(id)); // closed while this window was not looking
    // A window opened with New Window stays empty until asked for a terminal.
    const startsEmpty = new URLSearchParams(location.search).has('empty');
    if (!attached && !startsEmpty) await createTerminal(defaultCwd);
    updateTitle(); // shows "No terminal open" in a window left empty
  })();
})();
