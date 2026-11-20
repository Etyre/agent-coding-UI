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
const { app, ipcMain, Menu, BrowserWindow } = require('electron');
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const P = path.join(__dirname, '..');
// Short path: a unix socket path may not exceed 104 characters.
const UD = fs.mkdtempSync(path.join(os.tmpdir(), 'acui-test-'));
fs.writeFileSync(path.join(UD, '.zshrc'), "PS1='t%% '\n");
process.env.ZDOTDIR = UD; // the test shells skip the user's own zsh setup and history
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
  const js = (code) => Promise.race([wc.executeJavaScript(`(async () => { ${code} })()`, true), new Promise((_, rej) => setTimeout(() => rej(new Error('js timeout: ' + code.slice(0, 80))), 15000))]);
  const PRE = `const li = (id) => document.querySelector('#terminal-list li[data-id="' + id + '"]'); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));`;
  const state = () => js(`return [...document.querySelectorAll('#terminal-list li')].map((li) => li.dataset.id + ':' + li.querySelector('.name-text').textContent)`);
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
  check('a terminal that fails to start leaves no empty pane behind', out.F_afterFailedCreate && out.F_afterFailedCreate.panes === 4 && out.F_afterFailedCreate.visible === 1, out.F_afterFailedCreate);
  console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
  finish();
});
