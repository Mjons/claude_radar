'use strict';
// UI smoke test: boots the real app on demo data and clicks through it.
// Run: electron test/ui-smoke.js   (under xvfb on a headless box)
process.argv.push('--demo');
require('../main.js');
const { app, BrowserWindow, ipcMain } = require('electron');
let crashed = null;
process.on('uncaughtException', (e) => { crashed = e; });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(label, cond, extra) {
  results.push({ ok: !!cond, label, extra });
}

app.whenReady().then(async () => {
  await wait(2500);
  const w = BrowserWindow.getAllWindows()[0];
  const js = (code) => w.webContents.executeJavaScript(code);
  const rows = () => js("Array.from(document.querySelectorAll('.row')).map(r => [r.querySelector('.proj').textContent, r.querySelector('.ttl').textContent, r.querySelector('.badge').textContent.trim(), r.className].join('|'))");
  const clickRow = (ttl, sel) => js("(() => { const r = Array.from(document.querySelectorAll('.row')).find(r => r.querySelector('.ttl').textContent === " + JSON.stringify(ttl) + "); if (!r) return false; (" + JSON.stringify(sel || '') + " ? r.querySelector(" + JSON.stringify(sel || '.l1') + ") : r).click(); return true; })()");
  try {
    let r = await rows();
    check('11 rows shown at start (4 blocked, 2 your turn, 2 working, 3 of 5 idle)', r.length === 11, r.length);
    check('first row is the approval', r[0].startsWith('storefront|Ship the new checkout|APPROVE'), r[0]);
    check('window is sized to its content', w.getBounds().height > 600, w.getBounds().height);

    // escalation: the 6-minute-old question is louder, the fresh prompt is not
    const esc = await js("({ rows: Array.from(document.querySelectorAll('.row')).filter(r => /esc-/.test(r.className)).map(r => r.querySelector('.ttl').textContent + ':' + (r.classList.contains('esc-1') ? 1 : 2)), card: document.getElementById('app').classList.contains('esc'), pill: (document.querySelector('.chip.k-blocked.hot') || {}).textContent || '', anim: getComputedStyle(Array.from(document.querySelectorAll('.row')).find(r => r.querySelector('.ttl').textContent === 'Auth refactor')).animationName })");
    check('only the long-blocked row is escalated', esc.rows.join(',') === 'Auth refactor:1', esc.rows);
    check('escalated row pulses and the header shows the longest wait', esc.card && esc.pill === '4 \u00b7 6m' && esc.anim === 'row-esc', esc);

    // row numbers
    const nums = await js("Array.from(document.querySelectorAll('.row .num')).map(n => n.hidden ? '' : n.textContent)");
    check('visible rows are numbered 1-9', nums.slice(0, 9).join('') === '123456789', nums.join(','));

    // approve / deny
    const reqView = () => js("(() => { const r = document.querySelector('.row.has-req'); if (!r) return null; return { box: r.querySelector('.req-box').textContent, approveDisabled: r.querySelector('.approve').disabled, denyDisabled: r.querySelector('.deny').disabled, hint: r.querySelector('.req-hint').textContent, ttl: r.querySelector('.ttl').textContent }; })()");
    await wait(1600);
    let rq = await reqView();
    check('the blocked row shows the exact command', rq && rq.box === 'npm run deploy:staging -- --env=staging --confirm', rq);
    check('Approve and Deny are enabled once armed', rq && !rq.approveDisabled && !rq.denyDisabled, rq);
    const otherReq = await js("document.querySelectorAll('.row.has-req').length");
    check('only the session with a waiting hook gets buttons', otherReq === 1, otherReq);
    const before = w.getBounds();
    await js("document.querySelector('.row.has-req .req-box').click()");
    await wait(300);
    check('clicking inside the request box does not jump or decide', (await reqView()) !== null);
    await js("document.querySelector('.row.has-req .approve').click()");
    await wait(900);
    r = await rows();
    const sf = r.find((x) => x.includes('Ship the new checkout'));
    check('Approve sends the decision and the row goes back to WORKING', sf && sf.includes('|WORKING|') && (await reqView()) === null, sf);
    check('window shrinks back after the request box is gone', w.getBounds().height < before.height, [before.height, w.getBounds().height]);

    // hover to expand
    const h0 = w.getBounds().height;
    await js("(() => { const r = Array.from(document.querySelectorAll('.row')).find(r => r.querySelector('.ttl').textContent === 'Auth refactor'); r.dispatchEvent(new MouseEvent('mouseenter')); })()");
    await wait(600);
    const ex = await js("(() => { const r = Array.from(document.querySelectorAll('.row')).find(r => r.querySelector('.ttl').textContent === 'Auth refactor'); return { open: r.classList.contains('open'), full: r.querySelector('.full').textContent, meta: r.querySelector('.meta').textContent, shown: getComputedStyle(r.querySelector('.more-info')).display }; })()");
    check('hover opens the row', ex.open && ex.shown === 'block', ex);
    check('open row shows the full question and where the session lives', /JWT or session cookies\?/.test(ex.full) && /C:\\dev\\api-server/.test(ex.meta), ex);
    check('window grows to fit the open row', w.getBounds().height > h0, [h0, w.getBounds().height]);
    await js("(() => { const r = Array.from(document.querySelectorAll('.row')).find(r => r.querySelector('.ttl').textContent === 'Auth refactor'); r.dispatchEvent(new MouseEvent('mouseleave')); })()");
    await wait(500);
    check('leaving closes it again', w.getBounds().height === h0, [h0, w.getBounds().height]);

    check('clicked a "your turn" row', await clickRow('Quickstart rewrite'));
    await wait(500);
    r = await rows();
    const q = r.find((x) => x.includes('Quickstart rewrite'));
    check('clicking a finished session marks it seen', q && q.includes('|SEEN|') && q.includes('g-idle'), q);

    check('clicked dismiss', await clickRow('Cart badge bug', '.x'));
    await wait(500);
    r = await rows();
    check('dismissed session is gone', !r.some((x) => x.includes('Cart badge bug')), r.length);

    await js("document.querySelector('.more').click()");
    await wait(300);
    r = await rows();
    check('"more idle" expands the idle group', r.filter((x) => x.includes('g-idle')).length === 6, r.filter((x) => x.includes('g-idle')).length);

    await js("document.getElementById('btn-collapse').click()");
    await wait(600);
    check('collapse shrinks the window to the bar', w.getBounds().height === 40, w.getBounds().height);
    await js("document.getElementById('btn-collapse').click()");
    await wait(600);
    check('expand restores the list', w.getBounds().height > 500, w.getBounds().height);
    check('window stays always-on-top', w.isAlwaysOnTop());
    const b = w.getBounds();
    const wa = require('electron').screen.getPrimaryDisplay().workArea;
    check('window sits in the top-right corner', b.x === wa.x + wa.width - b.width - 12 && b.y === wa.y + 12, JSON.stringify(b));
    // menus build without throwing (they stay open under a headless display; exit closes them)
    const firstId = await js("'demo-permission'");
    ipcMain.emit('row-menu', {}, firstId);
    ipcMain.emit('menu', {});
    ipcMain.emit('install-hooks', {});
    await wait(500);
    const footer = await js("document.getElementById('foot').textContent");
    check('hook install is refused in demo mode', /Demo mode/.test(footer), footer);
    check('no uncaught exception in the main process', !crashed, crashed && String(crashed.stack));
  } catch (e) {
    check('no exception', false, String(e && e.stack || e));
  }
  const failed = results.filter((x) => !x.ok);
  for (const x of results) console.log((x.ok ? 'ok   ' : 'FAIL ') + x.label + (x.ok ? '' : '  -> ' + JSON.stringify(x.extra)));
  console.log(results.length - failed.length + ' passed, ' + failed.length + ' failed');
  app.exit(failed.length ? 1 : 0);
});
