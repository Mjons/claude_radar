'use strict';
// Live test: boots the real app on an empty sandbox, then plays a Claude session into it in real
// time (real hook.js invocations + transcript appends) and checks the window after each step.
// Run: electron test/live-smoke.js   (under xvfb on a headless box)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-live-'));
const claudeDir = path.join(root, '.claude');
const radarDir = path.join(root, '.claude-radar');
const pdir = path.join(claudeDir, 'projects', 'C--dev-shop');
fs.mkdirSync(pdir, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = claudeDir;
process.env.CLAUDE_RADAR_DIR = radarDir;
const noteLog = path.join(root, 'notes.jsonl');
process.env.RADAR_NOTE_LOG = noteLog;

require('../main.js');
const { app, BrowserWindow } = require('electron');
app.setPath('userData', path.join(root, 'userData'));

const SID = '0b7e1c1e-aaaa-4bbb-8ccc-123456789abc';
const tfile = path.join(pdir, SID + '.jsonl');
const hookJs = path.join(__dirname, '..', 'hook', 'hook.js');
const node = process.env.RADAR_NODE || 'node';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (label, cond, extra) => results.push({ ok: !!cond, label, extra });

function hook(name, fields) {
  const payload = Object.assign({ session_id: SID, transcript_path: tfile, cwd: 'C:\\dev\\shop', permission_mode: 'default', hook_event_name: name }, fields || {});
  const p = spawnSync(node, [hookJs], { input: JSON.stringify(payload), env: process.env });
  if (p.status !== 0) throw new Error('hook failed: ' + p.stderr);
}
// A PermissionRequest hook waits for the widget, so it has to run in the background like the real thing.
function hookWaiting(fields) {
  const payload = Object.assign({ session_id: SID, transcript_path: tfile, cwd: 'C:\\dev\\shop', permission_mode: 'default', hook_event_name: 'PermissionRequest' }, fields);
  const c = spawn(node, [hookJs], { env: Object.assign({}, process.env, { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' }) });
  let out = '';
  c.stdout.on('data', (d) => { out += d; });
  c.stdin.end(JSON.stringify(payload));
  return new Promise((r) => c.on('exit', (code) => r({ code, out })));
}
function tx(entry) {
  fs.appendFileSync(tfile, JSON.stringify(Object.assign({ sessionId: SID, cwd: 'C:\\dev\\shop', version: '2.1.300', timestamp: new Date().toISOString(), uuid: String(Math.random()) }, entry)) + '\n');
}

app.whenReady().then(async () => {
  await wait(2500);
  const w = BrowserWindow.getAllWindows()[0];
  const js = (code) => w.webContents.executeJavaScript(code);
  const view = () => js("({ rows: Array.from(document.querySelectorAll('.row')).map(r => [r.querySelector('.proj').textContent, r.querySelector('.ttl').textContent, r.querySelector('.badge').textContent.trim(), r.querySelector('.detail').textContent].join('|')), empty: !!document.querySelector('.empty'), beacon: document.getElementById('beacon').className, alert: document.getElementById('app').classList.contains('alert'), foot: document.getElementById('foot').textContent, footHidden: document.getElementById('foot').hidden })");
  try {
    let v = await view();
    check('empty state when nothing is running', v.empty && v.rows.length === 0, v);
    check('footer offers to install hooks when they are missing', /status hooks/.test(v.foot) && !v.footHidden, v.foot);

    hook('SessionStart', { source: 'startup' });
    await wait(1700);
    v = await view();
    check('SessionStart -> idle "New session" row', v.rows.length === 1 && v.rows[0].startsWith('shop|New session|IDLE'), v.rows);

    tx({ type: 'user', message: { role: 'user', content: 'Add a wishlist page' } });
    hook('UserPromptSubmit', { prompt: 'Add a wishlist page' });
    await wait(1700);
    v = await view();
    check('prompt -> WORKING, titled by the prompt', v.rows[0] && v.rows[0].startsWith('shop|Add a wishlist page|WORKING|Thinking'), v.rows);
    check('beacon is blue while working', /k-working/.test(v.beacon), v.beacon);

    // 1) a prompt you answer in the widget
    tx({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm install swiper' } }] } });
    const waiting = hookWaiting({ tool_name: 'Bash', tool_input: { command: 'npm install swiper' } });
    await wait(700);
    v = await view();
    check('permission request shows up in under a second', v.rows[0] && v.rows[0].includes('|APPROVE|Bash \u00b7 npm install swiper'), v.rows);
    check('widget goes red (beacon + border)', /k-blocked/.test(v.beacon) && v.alert, v);
    const early = await js("(() => { const b = document.querySelector('.row.has-req .approve'); return b ? b.disabled : null; })()");
    check('Approve is not clickable in the first moment', early === true, early);
    await js("document.querySelector('.row.has-req .approve').click()");
    await wait(300);
    check('an early click is ignored', (await js("!!document.querySelector('.row.has-req')")) === true);
    await wait(1100);
    const box = await js("document.querySelector('.row.has-req .req-box').textContent");
    check('the box shows the exact command', box === 'npm install swiper', box);
    await js("document.querySelector('.row.has-req .approve').click()");
    const res = await waiting;
    check('clicking Approve makes the real hook print the allow decision', res.code === 0 && JSON.parse(res.out).hookSpecificOutput.decision.behavior === 'allow', res);
    await wait(500);
    v = await view();
    check('row returns to WORKING right after Approve', v.rows[0] && v.rows[0].includes('|WORKING|') && !v.alert, v.rows);
    tx({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'added 1 package' }] } });

    // 2) a prompt you answer in the editor: the tool result lands, the widget lets the hook go
    tx({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Bash', input: { command: 'npm run build' } }] } });
    const waiting2 = hookWaiting({ tool_name: 'Bash', tool_input: { command: 'npm run build' } });
    await wait(1900);
    v = await view();
    check('second prompt is offered too', v.rows[0] && v.rows[0].includes('|APPROVE|Bash \u00b7 npm run build'), v.rows);
    tx({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'built' }] } });
    const res2 = await Promise.race([waiting2, wait(6000).then(() => null)]);
    check('answered in the editor -> the waiting hook is released with no decision', res2 && res2.code === 0 && res2.out === '', res2);
    v = await view();
    check('and the row is WORKING again', v.rows[0] && v.rows[0].includes('|WORKING|') && !v.alert, v.rows);

    // 3) widget hidden: a new prompt raises a desktop notification, and nothing did before that
    check('no notification while the widget was visible and waits were short', !fs.existsSync(noteLog));
    w.hide();
    await wait(300);
    tx({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_3', name: 'Bash', input: { command: 'npm publish' } }] } });
    const waiting3 = hookWaiting({ tool_name: 'Bash', tool_input: { command: 'npm publish' } });
    await wait(1600);
    const notes = fs.existsSync(noteLog) ? fs.readFileSync(noteLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
    check('hidden widget + new prompt -> one desktop notification naming the session and the command', notes.length === 1 && /shop needs you/.test(notes[0].title) && notes[0].body === 'Approve: Bash \u00b7 npm publish' && notes[0].targetId === SID, notes);
    w.showInactive();
    await wait(500);
    const box3 = await js("(() => { const b = document.querySelector('.row.has-req .req-box'); return b ? b.textContent : null; })()");
    check('a third prompt in the same turn gets buttons for its own command', box3 === 'npm publish', box3);
    tx({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_3', content: 'published' }] } });
    await Promise.race([waiting3, wait(6000)]);

    tx({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Wishlist page is live at /wishlist.' }] } });
    hook('Stop', { last_assistant_message: 'Wishlist page is live at /wishlist.' });
    await wait(1700);
    v = await view();
    check('Stop -> YOUR TURN with the last message', v.rows[0] && v.rows[0].includes('|YOUR TURN|Wishlist page is live at /wishlist.'), v.rows);
    check('beacon is amber', /k-turn/.test(v.beacon), v.beacon);

    hook('SessionEnd', { reason: 'other' });
    await wait(1700);
    v = await view();
    check('SessionEnd -> row removed', v.rows.length === 0 && v.empty, v.rows);
  } catch (e) {
    check('no exception', false, String((e && e.stack) || e));
  }
  const failed = results.filter((x) => !x.ok);
  for (const x of results) console.log((x.ok ? 'ok   ' : 'FAIL ') + x.label + (x.ok ? '' : '  -> ' + JSON.stringify(x.extra)));
  console.log(results.length - failed.length + ' passed, ' + failed.length + ' failed');
  try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  app.exit(failed.length ? 1 : 0);
});
