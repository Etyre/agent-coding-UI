// UI regression test: `npm run test-ui`.
//
// Runs the real app (src/main.js) with nothing shared with the installed one:
// its own userData folder under the temp dir (so its own terminal host and
// shells), an offscreen window that never appears or takes focus, a stubbed
// emoji picker (no LLM call) and a stubbed clipboard. It then drives the
// sidebar, the rename field, the Edit menu, drag and drop and a reload, and
// prints one PASS/FAIL line per check. Exit code 1 if any check fails.
//
// Each check is a bug that was once real; see "Gotchas learned" in the README.
const { app, ipcMain, Menu, BrowserWindow, dialog } = require('electron');
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const P = path.join(__dirname, '..');
// Short path: a unix socket path may not exceed 104 characters.
const UD = fs.mkdtempSync(path.join(os.tmpdir(), 'acui-test-'));
fs.writeFileSync(path.join(UD, '.zshrc'), "PS1='t%% '\n");
process.env.ZDOTDIR = UD; // the test shells skip the user's own zsh setup and history
process.env.AGENT_CODING_NO_SPACES = '1'; // never move or show the hidden test windows
app.setPath('userData', UD);
if (app.setActivationPolicy) app.setActivationPolicy('accessory'); // no Dock icon, no focus
const emojiPath = require.resolve(P + '/src/emoji.js');
require.cache[emojiPath] = { id: emojiPath, filename: emojiPath, loaded: true, exports: { suggestEmoji: async () => null } };
class TestBW extends BrowserWindow {
  constructor(o) { super({ ...o, show: false, webPreferences: { ...o.webPreferences, offscreen: true } }); TestBW.last = this; }
  // Hidden, so never really focused; the test says when it should count as focused.
  isFocused() { return TestBW.focused; }
}
TestBW.focused = true;
const origLoad = Module._load;
Module._load = function (req, parent, ...r) {
  const m = origLoad.call(this, req, parent, ...r);
  if (req === 'electron' && parent && parent.filename && parent.filename.endsWith('/src/main.js')) return new Proxy(m, { get: (t, k) => (k === 'BrowserWindow' ? TestBW : t[k]) });
  return m;
};
require(P + '/src/main.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = {};
const findItem = (label, items = Menu.getApplicationMenu().items) => {
  for (const i of items) {
    if (i.label === label) return i;
    const sub = i.submenu && findItem(label, i.submenu.items);
    if (sub) return sub;
  }
  return null;
};
const menu = (label) => findItem(label).click();
let failed = 0;
const check = (name, ok, got) => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  got ' + JSON.stringify(got)}`);
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// Quit through the menu so the test's terminal host is shut down too.
const finish = () => {
  app.on('will-quit', (e) => {
    e.preventDefault();
    setTimeout(() => {
      fs.rmSync(UD, { recursive: true, force: true });
      app.exit(failed ? 1 : 0);
    }, 500);
  });
  menu('Quit and Close All Terminals');
};
setTimeout(() => { check('finished within two minutes', false, out); finish(); }, 120000);

app.whenReady().then(async () => {
  ipcMain.removeHandler('clipboard:read');
  ipcMain.handle('clipboard:read', () => ({ text: 'ZZZ', hasImage: false }));
  let win;
  while (!(win = TestBW.last)) await sleep(100);
  const wc = win.webContents;
  const jsIn = (w) => (code) => Promise.race([w.executeJavaScript(`(async () => { ${code} })()`, true), new Promise((_, rej) => setTimeout(() => rej(new Error('js timeout: ' + code.slice(0, 80))), 15000))]);
  const js = jsIn(wc);
  const PRE = `const li = (id) => document.querySelector('#terminal-list li[data-id="' + id + '"]'); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));`;
  const STATE = `return [...document.querySelectorAll('#terminal-list li')].map((li) => li.dataset.id + ':' + li.querySelector('.name-text').textContent)`;
  const state = () => js(STATE);
  const waitBoot = async () => { for (let i = 0; i < 100; i++) { await sleep(200); try { if ((await state()).length) return; } catch (_) {} } };
  const click = async (x, y, n) => {
    for (let c = 1; c <= n; c++) {
      wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: c });
      wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: c });
      await sleep(40);
    }
  };
  try {
    await waitBoot();
    await sleep(1500);
    for (let i = 0; i < 3; i++) { await js(`document.querySelector('#new-terminal').click()`); await sleep(1500); }
    out.initial = await state();

    // E: drop an item on the lower half of the one right above it: nothing should move.
    await js(`${PRE} const dt = new DataTransfer(); li(2).dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      const r = li(1).getBoundingClientRect(); li(1).dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: r.bottom - 2 }));
      li(2).dispatchEvent(new DragEvent('dragend', { bubbles: true }));`);
    out.E_afterNoopDrag = await state();
    await wc.reload(); await sleep(500); await waitBoot(); await sleep(2500);
    out.E_afterReload = await state();

    // B: real double-click on a name opens the rename field and it keeps focus.
    const pos = await js(`${PRE} const r = li(2).querySelector('.name-text').getBoundingClientRect(); return [Math.round(r.left + 10), Math.round(r.top + r.height / 2)]`);
    await click(pos[0], pos[1], 2);
    await sleep(400);
    out.B_dblclick = await js(`const i = document.querySelector('.name-input'); return { input: !!i, focused: !!i && document.activeElement === i }`);

    // A: the field survives the sidebar item being re-rendered (a program starting in that terminal).
    await js(`${PRE} if (!document.querySelector('.name-input')) li(2).querySelector('.name').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      const i = document.querySelector('.name-input'); i.value = 'half typed'; i.dispatchEvent(new Event('input')); api.writePty(2, 'cat\\r');`);
    await sleep(3000);
    out.A_renameSurvivesRender = await js(`const i = document.querySelector('.name-input'); return { input: !!i, value: i && i.value, sub: document.querySelector('#terminal-list li[data-id="2"] .sub').textContent }`);

    // C: Copy / Paste / Select All act on the rename field, not on the terminal.
    await js(`${PRE} navigator.clipboard.writeText = (t) => { window.__copied = t; return Promise.resolve(); };
      if (!document.querySelector('.name-input')) li(2).querySelector('.name').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      const i = document.querySelector('.name-input'); i.focus(); i.value = 'hello world'; i.select();`);
    menu('Copy'); await sleep(2500);
    out.C_copy = await js(`return { copied: window.__copied || null, sub: document.querySelector('#terminal-list li[data-id="2"] .sub').textContent }`);
    await js(`const i = document.querySelector('.name-input'); if (i) { i.focus(); i.select(); }`);
    menu('Paste'); await sleep(500);
    out.C_paste = await js(`const i = document.querySelector('.name-input'); return i && i.value`);
    await js(`const i = document.querySelector('.name-input'); if (i) { i.focus(); i.setSelectionRange(0, 0); }`);
    menu('Select All'); await sleep(200);
    out.C_selectAll = await js(`const i = document.querySelector('.name-input'); return i && [i.selectionStart, i.selectionEnd]`);
    await js(`const i = document.querySelector('.name-input'); if (i) i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); api.writePty(2, '\\x03'); api.writePty(2, '\\x15');`);
    await sleep(1500);
    out.afterRename = await state();

    // D: a file dropped on the sidebar must not navigate the window.
    out.D_sidebarDropPrevented = await js(`const dt = new DataTransfer(); dt.items.add(new File(['x'], 'a.txt'));
      const ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }); document.querySelector('#sidebar').dispatchEvent(ev); return ev.defaultPrevented`);

    // 8: two files saved in the same second get different names.
    out.sameSecondSaves = await js(`const a = await api.saveTempFile('a.png', new Uint8Array([1])); const b = await api.saveTempFile('b.png', new Uint8Array([2])); return [a, b]`);
    for (const f of out.sameSecondSaves) fs.rmSync(f, { force: true });

    // G: auto names stay with their terminal across a reorder and reload.
    await js(`${PRE} const dt = new DataTransfer(); li(4).dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
      const r = li(1).getBoundingClientRect(); li(1).dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: r.top + 2 }));
      li(4).dispatchEvent(new DragEvent('dragend', { bubbles: true }));`);
    out.G_beforeReload = await state();

    // I: ⌘K at a shell prompt clears the host's copy too. J: multibyte output survives the socket.
    await js(`${PRE} li(1).click(); await sleep(300); api.writePty(1, 'echo CLEARME_$((1+1))\\r'); api.writePty(3, 'print ${'${(l:300000::─:)}'}\\r');`);
    await sleep(3000);
    menu('Clear Terminal'); await sleep(500);
    await wc.reload(); await sleep(500); await waitBoot(); await sleep(3000);
    out.G_afterReload = await state();
    Object.assign(out, await js(`const l = await api.listPtys(); const sb = (id) => l.find((x) => x.id === id).scrollback;
      return { I_clearedTextStillInHost: sb(1).includes('CLEARME_2'), J_len: sb(3).length, J_badChars: (sb(3).match(/\\uFFFD/g) || []).length }`));
    out.J_screenBadChars = await js(`const rows = [...document.querySelectorAll('.term-container')].map((e) => e.textContent); return rows.join('').split('\\uFFFD').length - 1`);

    // Paste reaches the terminal only while the terminal window has the keyboard
    // (not with a dialog, the folder picker or DevTools in front).
    const pastedInTerminals = () => js(`return (await api.listPtys()).filter((x) => x.scrollback.includes('ZZZ')).length`);
    TestBW.focused = false;
    menu('Paste'); await sleep(1000);
    out.pasteWhileUnfocused = await pastedInTerminals();
    TestBW.focused = true;
    menu('Paste'); await sleep(1000);
    out.pasteWhileFocused = await pastedInTerminals();

    // Back and Forward follow the trail of terminals that were in front.
    const front = () => js(`return document.querySelector('#terminal-list li.active').dataset.id + (document.querySelector('#nav-back').disabled ? '' : '<') + (document.querySelector('#nav-forward').disabled ? '' : '>')`);
    await js(`${PRE} for (const id of [1, 2, 3]) { li(id).click(); await sleep(150); }`);
    out.nav = [await front()];
    menu('Back'); await sleep(200); out.nav.push(await front());
    await js(`document.querySelector('#nav-back').click()`); await sleep(200); out.nav.push(await front());
    await js(`document.querySelector('#nav-forward').click()`); await sleep(200); out.nav.push(await front());
    await wc.reload(); await sleep(500); await waitBoot(); await sleep(2500); out.nav.push(await front());
    await js(`${PRE} li(4).click()`); await sleep(200); out.nav.push(await front());
    menu('Back'); await sleep(200); out.nav.push(await front());
    await js(`${PRE} li(1).click()`); await sleep(300);

    // The sidebar filter: hides what does not match, Enter opens the first match,
    // the text survives a reload, ⌘1 follows the filtered list, Escape clears it.
    const shown = `return [...document.querySelectorAll('#terminal-list li:not(.filtered-out)')].map((li) => li.dataset.id).join()`;
    menu('Filter Projects'); await sleep(200);
    out.filterFocused = await js(`return document.activeElement === document.querySelector('#sidebar-filter')`);
    await js(`${PRE} const f = document.querySelector('#sidebar-filter'); f.value = li(3).querySelector('.name-text').textContent; f.dispatchEvent(new Event('input'));
      f.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`); await sleep(300);
    out.filter = { shown: await js(shown), active: await js(`return document.querySelector('#terminal-list li.active').dataset.id`) };
    await wc.reload(); await sleep(500); await waitBoot(); await sleep(2500);
    out.filterAfterReload = { shown: await js(shown), value: await js(`return document.querySelector('#sidebar-filter').value.length > 0`) };
    await js(`${PRE} li(1).click()`); await sleep(200);
    menu('Terminal 1'); await sleep(300);
    out.filterSelect1 = await js(`return document.querySelector('#terminal-list li.active').dataset.id`);
    // With the keyboard in the filter, ⌘1 hands it to the terminal it opens.
    await js(`document.querySelector('#sidebar-filter').focus()`);
    menu('Terminal 1'); await sleep(400);
    out.filterKeyboardLeaves = await js(`return document.activeElement !== document.querySelector('#sidebar-filter')`);
    // A folder path does not make every terminal match.
    await js(`const f = document.querySelector('#sidebar-filter'); f.value = 'zz-no-such-project'; f.dispatchEvent(new Event('input'))`); await sleep(100);
    out.filterNone = await js(`const m = document.querySelector('.filter-empty'); return { shown: [...document.querySelectorAll('#terminal-list li:not(.filtered-out)')].length, msg: !!m && !m.hidden }`);
    await js(`document.querySelector('#sidebar-filter').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`); await sleep(200);
    out.filterCleared = { shown: await js(shown), saved: await js(`return Object.keys(localStorage).filter((k) => k.startsWith('sidebarFilter:')).length`) };
    await js(`${PRE} li(1).click()`); await sleep(300);

    // A copied file is pasted as its path, escaped like a dropped file, and wins over the text.
    ipcMain.removeHandler('clipboard:read');
    ipcMain.handle('clipboard:read', () => ({ text: 'NAMEONLY', hasImage: false, files: ['/tmp/shot 😀.png'] }));
    menu('Paste'); await sleep(1000);
    out.pasteFile = await js(`const l = await api.listPtys(); return { path: l.filter((x) => x.scrollback.includes('/tmp/shot\\\\ \\\\😀.png')).length, text: l.filter((x) => x.scrollback.includes('NAMEONLY')).length }`);
    await js(`api.writePty(1, '\\x15')`);

    // W: windows. A new one is empty and has its own terminals.
    const loaded = async (w) => { for (let i = 0; i < 50; i++) { await sleep(200); try { if (await jsIn(w)(`return !!window.api && document.readyState === 'complete'`)) return; } catch (_) {} } };
    const ptys = () => js(`return (await api.listPtys()).length`);
    menu('New Window');
    const win2 = TestBW.last;
    const js2 = jsIn(win2.webContents);
    await loaded(win2.webContents); await sleep(1500);
    out.W_new = { second: await js2(STATE), first: await state(), empty: await js2(`return document.querySelector('#empty-state').classList.contains('visible')`) };
    await js2(`document.querySelector('#new-terminal').click()`); await sleep(1500);
    out.W_created = { second: await js2(STATE), first: await state() };
    // Output goes to the window that has the terminal.
    await js2(`api.writePty(5, 'echo WIN_$((20+2))\\r')`); await sleep(1000);
    out.W_output = await js2(`return document.querySelector('.term-container.visible').textContent.includes('WIN_22')`);
    // Move a terminal from the first window to the second (menu commands go to the window used last: the second).
    await js2(`${PRE} li(5).click()`);
    menu('Move Terminal to Next Window'); await sleep(2500);
    out.W_movedNext = { second: await js2(STATE), first: await state() };
    await js(`${PRE} li(5).click(); api.writePty(5, 'echo MOVED_$((1+2))\\r')`); await sleep(1500);
    out.W_movedOutput = await js(`return document.querySelector('.term-container.visible').textContent.includes('MOVED_3')`);
    // Each window keeps its own terminals across a reload.
    await js2(`document.querySelector('#new-terminal').click()`); await sleep(1500);
    await wc.reload(); await win2.webContents.reload(); await sleep(500); await waitBoot(); await loaded(win2.webContents); await sleep(3000);
    out.W_reloaded = { second: await js2(STATE), first: await state() };
    // Move to a new window.
    menu('Move Terminal to New Window'); await sleep(500);
    const win3 = TestBW.last;
    await loaded(win3.webContents); await sleep(2500);
    out.W_movedNew = { third: win3 !== win2 && (await jsIn(win3.webContents)(STATE)), second: await js2(STATE) };
    // Closing a window that has terminals asks; "Move to Another Window" keeps them.
    const realBox = dialog.showMessageBox;
    dialog.showMessageBox = async () => ({ response: 0 });
    win3.close(); await sleep(3000);
    out.W_closeMove = { closed: win3.isDestroyed(), first: await state(), second: await js2(STATE), ptys: await ptys() };
    // An empty window just closes, and menu commands return to the window before it.
    dialog.showMessageBox = async () => { out.W_askedForEmpty = true; return { response: 2 }; };
    win2.close(); await sleep(1000);
    out.W_emptyClosed = win2.isDestroyed();
    dialog.showMessageBox = realBox;
    // Closing a terminal that is not in front takes it off the Back trail at once.
    await js(`${PRE} li(6).click(); await sleep(150); li(5).click(); await sleep(150); li(6).click(); await sleep(150); li(5).querySelector('.close').click(); await sleep(400); window.__nav = document.querySelector('#nav-back').disabled + '/' + JSON.parse(sessionStorage.getItem('trail')).trail.slice(-2).join(); li(6).querySelector('.close').click();`); await sleep(1500);
    out.navAfterClose = await js(`return window.__nav`);
    out.W_end = await state();

    // R: a full-screen program whose repaint after a reload arrives late and
    // differs from the replayed screen (Claude Code with many terminals
    // reattaching at once) earns no dot; real output afterwards still does.
    const fake = path.join(UD, 'repaint.py');
    fs.writeFileSync(fake, [
      'import signal, sys, time',
      'n = [0]',
      'def draw(): sys.stdout.write("\\x1b[2J\\x1b[H" + "frame %d\\n" % n[0]); sys.stdout.flush()',
      'def winch(*_): time.sleep(2.5); n[0] += 1; draw()',
      'signal.signal(signal.SIGWINCH, winch)',
      'draw()',
      'for line in sys.stdin: sys.stdout.write("NEWS " + line); sys.stdout.flush()',
    ].join('\n'));
    await js(`${PRE} li(1).click(); await sleep(200); api.writePty(2, 'python3 ${fake}\\r')`); await sleep(4000);
    await wc.reload(); await sleep(500); await waitBoot(); await sleep(9000);
    const dot = () => js(`${PRE} return li(2).classList.contains('attention')`);
    out.R_noDotAfterReload = await dot();
    await sleep(1000); // past the reattach grace
    await js(`api.writePty(2, 'hello\\r')`); await sleep(2500);
    out.R_dotForRealOutput = await dot();
    await js(`api.writePty(2, '\\x03')`); await sleep(500);

    // O: "attention first" puts the latest terminal to need you on top and
    // leaves it there once read; the next one lands above it; a reload keeps it.
    const order = `return [...document.querySelectorAll('#terminal-list li')].map((li) => li.dataset.id).join()`;
    const ring = (id) => js(`${PRE} li(1).click(); await sleep(100); api.writePty(${id}, 'python3 -c "import time,sys; time.sleep(0.3); sys.stdout.write(chr(7)); sys.stdout.flush(); time.sleep(4)"\\r')`);
    menu('Sort Sidebar: Attention First / Manual'); await sleep(200);
    await ring(3); await sleep(1500);
    out.O_jumped = (await js(order)).split(',')[0];
    await js(`${PRE} li(3).click()`); await sleep(400); // read it
    out.O_staysAfterRead = (await js(order)).split(',')[0];
    await sleep(4000); // its program ends: still no move
    await ring(4); await sleep(1500);
    out.O_next = (await js(order)).split(',').slice(0, 2).join();
    await wc.reload(); await sleep(500); await waitBoot(); await sleep(2500);
    out.O_afterReload = (await js(order)).split(',').slice(0, 2).join();
    await sleep(3000);
    menu('Sort Sidebar: Attention First / Manual'); await sleep(200);

    // F: a terminal that fails to start must not leave a blank pane over the others.
    ipcMain.removeHandler('pty:create');
    ipcMain.handle('pty:create', () => { throw new Error('boom'); });
    await js(`document.querySelector('#new-terminal').click()`); await sleep(1000);
    out.F_afterFailedCreate = await js(`return { items: document.querySelectorAll('#terminal-list li').length, panes: document.querySelectorAll('.term-container').length, visible: document.querySelectorAll('.term-container.visible').length }`);
  } catch (err) {
    check('test ran to the end', false, String((err && err.stack) || err).slice(0, 600));
  }
  const names = ['1:agent-coding', '2:agent-coding 2', '3:agent-coding 3', '4:agent-coding 4'];
  const moved = [names[3], names[0], names[1], names[2]];
  check('four terminals get numbered names', same(out.initial, names), out.initial);
  check('dropping an item where it already is moves nothing', same(out.E_afterNoopDrag, names), out.E_afterNoopDrag);
  check('names survive a reload', same(out.E_afterReload, names), out.E_afterReload);
  check('double-click opens the rename field with the keyboard in it', out.B_dblclick && out.B_dblclick.input && out.B_dblclick.focused, out.B_dblclick);
  check('the rename field survives its sidebar item being redrawn', out.A_renameSurvivesRender && out.A_renameSurvivesRender.value === 'half typed', out.A_renameSurvivesRender);
  check('Copy in the rename field copies its text and leaves the program running', out.C_copy && out.C_copy.copied === 'hello world' && /^cat/.test(out.C_copy.sub), out.C_copy);
  check('Paste in the rename field goes into the field', out.C_paste === 'ZZZ', out.C_paste);
  check('Select All in the rename field selects its text', same(out.C_selectAll, [0, 3]), out.C_selectAll);
  check('a file dropped on the sidebar does not navigate the window', out.D_sidebarDropPrevented === true, out.D_sidebarDropPrevented);
  check('two files saved in the same second get different names', out.sameSecondSaves && out.sameSecondSaves[0] !== out.sameSecondSaves[1], out.sameSecondSaves);
  check('dragging reorders the sidebar', same(out.G_beforeReload, moved), out.G_beforeReload);
  check('each name stays with its terminal after a reorder and reload', same(out.G_afterReload, moved), out.G_afterReload);
  check('Clear Terminal at a shell prompt also clears the host scrollback', out.I_clearedTextStillInHost === false, out.I_clearedTextStillInHost);
  check('multi-byte output arrives intact', out.J_len > 300000 && out.J_badChars === 0 && out.J_screenBadChars === 0, [out.J_len, out.J_badChars, out.J_screenBadChars]);
  check('Paste stays out of the terminal while another window of the app has the keyboard', out.pasteWhileUnfocused === 0, out.pasteWhileUnfocused);
  check('Paste goes to the terminal while its window has the keyboard', out.pasteWhileFocused === 1, out.pasteWhileFocused);
  check('Back and Forward retrace the terminals that were in front, across a reload', out.nav && /^3<,2<>,1<?>,2<>,2<>,4<,2<>$/.test(out.nav.join(',')), out.nav);
  check('Filter Projects puts the keyboard in the sidebar filter', out.filterFocused === true, out.filterFocused);
  check('the filter shows only matching terminals and Enter opens the first', same(out.filter, { shown: '3', active: '3' }), out.filter);
  check('the filter text survives a reload', same(out.filterAfterReload, { shown: '3', value: true }), out.filterAfterReload);
  check('⌘1 follows the filtered list', out.filterSelect1 === '3', out.filterSelect1);
  check('a terminal opened from the filter gets the keyboard', out.filterKeyboardLeaves === true, out.filterKeyboardLeaves);
  check('nothing matching hides every terminal and says so', same(out.filterNone, { shown: 0, msg: true }), out.filterNone);
  check('Escape clears the filter and its saved draft', same(out.filterCleared, { shown: '4,1,2,3', saved: 0 }), out.filterCleared);
  check('a copied file is pasted as its path', same(out.pasteFile, { path: 1, text: 0 }), out.pasteFile);
  const W = (k, want) => check(k[1], same(out[k[0]], want), out[k[0]]);
  W(['W_new', 'a new window is empty and takes no terminal from the first'], { second: [], first: moved, empty: true });
  W(['W_created', 'a terminal started in a window belongs to that window only'], { second: ['5:agent-coding'], first: moved });
  check('output reaches the window that has the terminal', out.W_output === true, out.W_output);
  W(['W_movedNext', 'a terminal can be moved to the next window'], { second: [], first: [...moved, '5:agent-coding 5'] });
  check('a moved terminal still works in its new window', out.W_movedOutput === true, out.W_movedOutput);
  W(['W_reloaded', 'each window has its own terminals again after a reload'], { second: ['6:agent-coding'], first: [...moved, '5:agent-coding 5'] });
  W(['W_movedNew', 'a terminal can be moved to a new window'], { third: ['6:agent-coding'], second: [] });
  W(['W_closeMove', 'closing a window can move its terminals to another one, still running'], { closed: true, first: [...moved, '5:agent-coding 5', '6:agent-coding 6'], second: [], ptys: 6 });
  check('an empty window closes without asking', out.W_emptyClosed === true && !out.W_askedForEmpty, [out.W_emptyClosed, out.W_askedForEmpty]);
  check('closing a background terminal removes it from the Back trail', /^false\/\d+,6$/.test(out.navAfterClose || '') && !/5,6$/.test(out.navAfterClose), out.navAfterClose);
  W(['W_end', 'the first window is back to its four terminals'], moved);
  check('a late, different repaint after a reload earns no dot', out.R_noDotAfterReload === false, out.R_noDotAfterReload);
  check('real output after the reload still earns a dot', out.R_dotForRealOutput === true, out.R_dotForRealOutput);
  check('a terminal that needs you jumps to the top', out.O_jumped === '3', out.O_jumped);
  check('and stays there once read', out.O_staysAfterRead === '3', out.O_staysAfterRead);
  check('the next one to need you lands above it', out.O_next === '4,3', out.O_next);
  check('the attention order survives a reload', out.O_afterReload === '4,3', out.O_afterReload);
  check('a terminal that fails to start leaves no empty pane behind', out.F_afterFailedCreate && out.F_afterFailedCreate.panes === 4 && out.F_afterFailedCreate.visible === 1, out.F_afterFailedCreate);
  console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
  finish();
});
