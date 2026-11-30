'use strict';
// Global hotkey test: presses real key combinations on the (virtual) display and checks the result.
// Needs X11 + python-xlib; pass the key-sender script path in RADAR_SENDKEY. Dev-only.
process.argv.push('--demo');
require('../main.js');
const { app, BrowserWindow } = require('electron');
const { execFileSync } = require('child_process');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (label, cond, extra) => results.push({ ok: !!cond, label, extra });
const press = (combo) => execFileSync('python3', [process.env.RADAR_SENDKEY, combo], { stdio: 'ignore' });

app.whenReady().then(async () => {
  await wait(1200);
  const w = BrowserWindow.getAllWindows()[0];
  const js = (code) => w.webContents.executeJavaScript(code);
  const rows = () => js("Array.from(document.querySelectorAll('.row')).map(r => [r.querySelector('.num').textContent, r.querySelector('.proj').textContent, r.querySelector('.ttl').textContent, r.querySelector('.badge').textContent.trim(), r.classList.contains('has-req') ? 'REQ' : ''].join('|'))");
  try {
    await wait(700);
    let r = await rows();
    check('demo request is up', r[0].endsWith('|APPROVE|REQ'), r[0]);
    await js("document.getElementById('btn-collapse').click()");
    await wait(500);
    press('ctrl+alt+y');
    await wait(600);
    const foot = await js("document.getElementById('foot').textContent");
    await js("document.getElementById('btn-collapse').click()");
    await wait(600);
    r = await rows();
    check('approve hotkey refuses while the widget is collapsed (command not visible)', r[0].endsWith('|APPROVE|REQ') && /Open the widget/.test(foot), [r[0], foot]);

    press('ctrl+alt+y');
    await wait(900);
    r = await rows();
    const sf = r.find((x) => x.includes('Ship the new checkout'));
    check('approve hotkey approves the top request when it is on screen', sf && sf.includes('|WORKING|') && !sf.endsWith('REQ'), sf);

    const five = r.find((x) => x.startsWith('5|'));
    press('ctrl+alt+5');
    await wait(800);
    const after = (await rows()).find((x) => x.includes(five.split('|')[2]));
    check('row hotkey 5 opens row 5 (a finished session becomes SEEN)', five.includes('YOUR TURN') && after.includes('|SEEN|'), [five, after]);

    const before = await rows();
    press('ctrl+alt+j');
    await wait(600);
    check('jump hotkey still works', (await rows()).length === before.length);
  } catch (e) {
    check('no exception', false, String((e && e.stack) || e));
  }
  const failed = results.filter((x) => !x.ok);
  for (const x of results) console.log((x.ok ? 'ok   ' : 'FAIL ') + x.label + (x.ok ? '' : '  -> ' + JSON.stringify(x.extra)));
  console.log(results.length - failed.length + ' passed, ' + failed.length + ' failed');
  app.exit(failed.length ? 1 : 0);
});
