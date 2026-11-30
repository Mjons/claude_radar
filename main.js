'use strict';
// Claude Radar - Electron main process: a small always-on-top window (top-right by default),
// a tray icon, a global "jump to what needs me" hotkey, and the polling loop around lib/engine.js.
const { app, BrowserWindow, Tray, Menu, ipcMain, screen, globalShortcut, nativeImage, shell, clipboard, Notification } = require('electron');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn, execFileSync } = require('child_process');

const argv = process.argv.slice(1);
const DEMO = argv.includes('--demo');
const SHOT = (argv.find((a) => a.startsWith('--screenshot=')) || '').split('=')[1] || '';
const AUTOSTART_ARG = (argv.find((a) => a.startsWith('--autostart=')) || '').split('=')[1] || '';
const FORCE_COLLAPSED = argv.includes('--collapsed');

const QUIT_ARG = argv.includes('--quit');

if (DEMO) {
  // Demo mode never reads or writes your real Claude folders: everything lives in a temp sandbox.
  const demo = require('./test/demo-data').build();
  process.env.CLAUDE_CONFIG_DIR = demo.claudeDir;
  process.env.CLAUDE_RADAR_DIR = demo.radarDir;
  app.setPath('userData', path.join(demo.root, 'userData'));
}

const hooksCfg = require('./lib/hooks-config');
const { Engine, ARM_MS } = require('./lib/engine');
const { Broker } = require('./lib/broker');
const { Escalator } = require('./lib/escalation');
const { formatToolInput } = require('./lib/util');

const CLAUDE_DIR = hooksCfg.claudeDir();
const RADAR_DIR = hooksCfg.radarDir();
const CFG_FILE = path.join(RADAR_DIR, 'config.json');
const CFG_DEFAULTS = {
  width: 340,
  x: null,
  y: null,
  collapsed: false,
  hotkey: 'Control+Alt+J',
  approveButtons: true, // Approve / Deny in the widget (the editor's own prompt keeps working too)
  approveHotkey: 'Control+Alt+Y', // approves the top request, only while its command is on screen
  rowHotkeys: 'Control+Alt', // + 1..9 jumps to that row. Empty string turns row hotkeys off
  escalateAfterMinutes: 5, // blocked this long: the row pulses, the tray icon blinks. 3x this: louder. 0 = off
  escalateRepeatMinutes: 30, // remind again this long after the last notification (0 = no reminders)
  notifications: true, // desktop notification when the widget is hidden or a wait crosses a level
  jumpToTab: false, // also ask the IDE to focus the exact Claude tab (vscode:// deep link)
  sound: false,
  maxIdleShown: 3,
  showWithinHours: 12,
  doneAttentionMinutes: 120,
  closedGraceMinutes: 15,
  ideCommand: '', // override the editor CLI used to focus a window, e.g. "cursor"
};

let cfg = loadCfg();
let win = null;
let tray = null;
let engine = null;
let broker = null;
let brokerOn = false;
let escalator = null;
let blinkTimer = null;
let blinkOn = false;
let balloonTarget = null;
let liveNote = null; // keeps the last Notification object alive until it is clicked or replaced
let rowKeys = []; // accelerators currently registered for rows
let approveKeyOk = false;
let lastPayload = '';
let lastSnap = { sessions: [], counts: { blocked: 0, turn: 0, working: 0, idle: 0 }, hooksSeen: false };
let hooksStatus = { installed: false };
let hooksCheckedAt = 0;
let hotkeyOk = false;
let lastTrayKey = '';
let quitting = false;

function loadCfg() {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch (e) { /* first run */ }
  return Object.assign({}, CFG_DEFAULTS, c && typeof c === 'object' ? c : {});
}
function saveCfg() {
  try {
    fs.mkdirSync(RADAR_DIR, { recursive: true });
    fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2));
  } catch (e) { /* best effort */ }
}

// ---- tiny PNG encoder for the tray dot (no image assets to ship) ---------------------------------

const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function dotPng(hex, size, ring) {
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const c = (size - 1) / 2;
  const rad = size * 0.4;
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      let a = Math.max(0, Math.min(1, rad - d + 0.5)); // 1px anti-aliased edge
      if (ring) a = Math.min(a, Math.max(0, Math.min(1, d - (rad - size * 0.17) + 0.5))); // hollow centre
      const rim = d > rad - size * 0.09 ? 0.72 : 1; // slightly darker ring
      const o = row + 1 + x * 4;
      raw[o] = Math.round(r * rim);
      raw[o + 1] = Math.round(g * rim);
      raw[o + 2] = Math.round(b * rim);
      raw[o + 3] = Math.round(a * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
const COLORS = { blocked: '#ff5a5f', turn: '#ffb020', working: '#5aa2ff', idle: '#7b8494' };
const iconCache = {};
function trayIcon(kind) {
  if (!iconCache[kind]) {
    iconCache[kind] = kind === 'ring'
      ? nativeImage.createFromBuffer(dotPng(COLORS.blocked, 32, true))
      : nativeImage.createFromBuffer(dotPng(COLORS[kind], 32));
  }
  return iconCache[kind];
}

// While something has been blocked for a long time the tray dot blinks (filled <-> ring).
function setTrayBlink(on) {
  if (!tray) return;
  if (on && !blinkTimer) {
    blinkOn = false;
    blinkTimer = setInterval(() => {
      if (!tray) return;
      blinkOn = !blinkOn;
      try { tray.setImage(trayIcon(blinkOn ? 'ring' : 'blocked')); } catch (e) { /* tray gone */ }
    }, 800);
  } else if (!on && blinkTimer) {
    clearInterval(blinkTimer);
    blinkTimer = null;
    lastTrayKey = ''; // forces the steady icon back on the next update
  }
}

// One desktop notification. Windows: a tray balloon, which the shell shows as a normal toast and
// which needs no app registration. Elsewhere: the standard notification API.
function notifyUser(note) {
  if (process.env.RADAR_NOTE_LOG) {
    // test hook: record what would be shown
    try { fs.appendFileSync(process.env.RADAR_NOTE_LOG, JSON.stringify(note) + '\n'); } catch (e) { /* ignore */ }
  }
  try {
    if (process.platform === 'win32' && tray && typeof tray.displayBalloon === 'function') {
      balloonTarget = note.targetId;
      tray.displayBalloon({ icon: trayIcon('blocked'), iconType: 'custom', title: note.title, content: note.body });
    } else if (Notification.isSupported()) {
      liveNote = new Notification({ title: note.title, body: note.body });
      liveNote.on('click', () => openFromNotification(note.targetId));
      liveNote.show();
    }
  } catch (e) { /* notifications are best effort */ }
}
function openFromNotification(id) {
  if (win && !win.isVisible()) win.showInactive();
  if (id && lastSnap.sessions.some((s) => s.id === id)) openSession(id);
}
function topKind(counts) {
  return counts.blocked ? 'blocked' : counts.turn ? 'turn' : counts.working ? 'working' : 'idle';
}

// ---- window ---------------------------------------------------------------------------------

function defaultPosition(width) {
  const wa = screen.getPrimaryDisplay().workArea;
  return { x: wa.x + wa.width - width - 12, y: wa.y + 12 };
}
function onScreen(x, y, width) {
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return x + width > a.x + 40 && x < a.x + a.width - 40 && y >= a.y - 10 && y < a.y + a.height - 40;
  });
}

function createWindow() {
  const width = Math.max(260, Math.min(600, Number(cfg.width) || 340));
  let pos = defaultPosition(width);
  if (Number.isFinite(cfg.x) && Number.isFinite(cfg.y) && onScreen(cfg.x, cfg.y, width)) pos = { x: cfg.x, y: cfg.y };
  win = new BrowserWindow({
    x: pos.x,
    y: pos.y,
    width,
    height: 46,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    title: 'Claude Radar',
    type: process.platform === 'win32' ? 'toolbar' : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => { win.showInactive(); });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  let moveTimer = null;
  const remember = () => {
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      const b = win.getBounds();
      if (b.x === cfg.x && b.y === cfg.y) return;
      const d = defaultPosition(b.width);
      if (cfg.x === null && b.x === d.x && b.y === d.y) return; // still parked at the default spot
      cfg.x = b.x;
      cfg.y = b.y;
      saveCfg();
    }, 500);
  };
  win.on('moved', remember);
  win.on('move', remember);
  win.on('close', (e) => {
    if (!quitting && tray) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => { win = null; });
}

function setHeight(h) {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const max = Math.max(120, wa.y + wa.height - b.y - 12);
  const height = Math.max(40, Math.min(max, Math.round(h)));
  if (height !== b.height) win.setBounds({ x: b.x, y: b.y, width: b.width, height });
}

function toggleWindow() {
  if (!win) return createWindow();
  if (win.isVisible()) win.hide();
  else win.showInactive();
}

function resetPosition() {
  if (!win) return;
  const b = win.getBounds();
  const p = defaultPosition(b.width);
  win.setBounds({ x: p.x, y: p.y, width: b.width, height: b.height });
  cfg.x = null;
  cfg.y = null;
  saveCfg();
  win.showInactive();
}

// ---- opening a session in its editor window -----------------------------------------------------

function ideCli(ideName) {
  if (cfg.ideCommand && /^[\w.-]+$/.test(cfg.ideCommand)) return cfg.ideCommand;
  const n = (ideName || '').toLowerCase();
  if (n.includes('insiders')) return 'code-insiders';
  if (n.includes('cursor')) return 'cursor';
  if (n.includes('windsurf')) return 'windsurf';
  if (n.includes('kiro')) return 'kiro';
  if (n.includes('antigravity')) return 'antigravity';
  if (n.includes('codium')) return 'codium';
  return 'code';
}
function ideScheme(ideName) {
  const n = (ideName || '').toLowerCase();
  if (n.includes('insiders')) return 'vscode-insiders';
  if (n.includes('cursor')) return 'cursor';
  if (n.includes('windsurf')) return 'windsurf';
  if (n.includes('kiro')) return 'kiro';
  if (n.includes('codium')) return 'vscodium';
  return 'vscode';
}

// "code <folder>" brings the window that already has that folder open to the front.
function focusFolder(folder, ideName) {
  if (!folder) return false;
  const cli = ideCli(ideName);
  let child;
  try {
    if (process.platform === 'win32') {
      // The editor CLI is a .cmd shim on Windows, so it has to go through cmd.exe.
      // Only a plain quoted path is ever passed: anything cmd could expand is refused.
      if (/["%\r\n]/.test(folder)) return false;
      child = spawn(cli + ' "' + folder + '"', { shell: true, stdio: 'ignore', windowsHide: true });
    } else {
      child = spawn(cli, [folder], { stdio: 'ignore' });
    }
  } catch (e) {
    return false;
  }
  child.on('error', () => toast('Could not run "' + cli + '". Is it on your PATH?'));
  child.on('exit', (code) => {
    if (code) toast('Could not run "' + cli + '". Add it to PATH, or set "ideCommand" in the settings file.');
  });
  child.unref();
  return true;
}

function openSession(id, opts) {
  const s = lastSnap.sessions.find((x) => x.id === id);
  if (!s) return;
  const folder = s.ideFolder || s.cwd;
  const focused = focusFolder(folder, s.ideName);
  if (!focused) toast(folder ? 'Could not open ' + folder : 'This session has not recorded its folder yet');
  if ((opts && opts.tab) || cfg.jumpToTab) {
    // The deep link lands in whichever editor window is focused, so give the focus a moment to settle.
    const url = ideScheme(s.ideName) + '://anthropic.claude-code/open?session=' + encodeURIComponent(s.id);
    setTimeout(() => { shell.openExternal(url).catch(() => {}); }, focused ? 900 : 0);
  }
  if (s.state === 'done') engine.markSeen(s.id, Date.now());
  pushState(true);
}

function jumpNext() {
  const next = lastSnap.sessions.find((s) => s.group === 'blocked') || lastSnap.sessions.find((s) => s.group === 'turn');
  if (next) openSession(next.id);
  else toast('All clear — nothing needs you');
  if (win && !win.isVisible()) win.showInactive();
}

function toast(text) {
  if (win && !win.isDestroyed()) win.webContents.send('toast', text);
}

// ---- hooks ----------------------------------------------------------------------------------

function refreshHooksStatus(force) {
  const now = Date.now();
  if (!force && now - hooksCheckedAt < 30000) return;
  hooksCheckedAt = now;
  try { hooksStatus = hooksCfg.status(); } catch (e) { hooksStatus = { installed: false, error: e.message }; }
}
function findNode() {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['node'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const first = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0];
    return first || null;
  } catch (e) {
    return null;
  }
}
function installHooks() {
  if (DEMO) return toast('Demo mode: hooks are not touched');
  const node = findNode();
  if (!node) return toast('Node.js was not found on PATH — install Node, then run Install.cmd');
  try {
    const r = hooksCfg.install({ hookSource: path.join(__dirname, 'hook', 'hook.js'), nodePath: node });
    toast(r.changed ? 'Hooks updated in Claude Code settings (backup saved)' : 'Hooks were already up to date');
  } catch (e) {
    toast('Could not update settings.json: ' + e.message);
  }
  refreshHooksStatus(true);
  pushState(true);
  rebuildTrayMenu();
}
function removeHooks() {
  if (DEMO) return toast('Demo mode: hooks are not touched');
  try {
    const r = hooksCfg.uninstall();
    toast(r.removed ? 'Hooks removed (backup saved)' : 'No Claude Radar hooks were installed');
  } catch (e) {
    toast('Could not update settings.json: ' + e.message);
  }
  refreshHooksStatus(true);
  pushState(true);
  rebuildTrayMenu();
}

// ---- start with Windows -------------------------------------------------------------------------

function loginArgs() {
  return { path: process.execPath, args: ['"' + app.getAppPath() + '"'], name: 'Claude Radar' };
}
function getAutostart() {
  try { return !!app.getLoginItemSettings(loginArgs()).openAtLogin; } catch (e) { return false; }
}
function setAutostart(on) {
  try { app.setLoginItemSettings(Object.assign({ openAtLogin: !!on }, loginArgs())); } catch (e) { /* unsupported platform */ }
}

// ---- hotkey -----------------------------------------------------------------------------------

function registerHotkey() {
  hotkeyOk = false;
  approveKeyOk = false;
  if (cfg.hotkey) {
    try { globalShortcut.unregister(cfg.hotkey); hotkeyOk = globalShortcut.register(cfg.hotkey, jumpNext); } catch (e) { hotkeyOk = false; }
  }
  if (cfg.approveHotkey) {
    try { globalShortcut.unregister(cfg.approveHotkey); approveKeyOk = globalShortcut.register(cfg.approveHotkey, approveTop); } catch (e) { approveKeyOk = false; }
  }
}

// Row hotkeys are only held while that row exists, so unused combinations stay free for other apps.
function syncRowHotkeys(count) {
  const prefix = typeof cfg.rowHotkeys === 'string' ? cfg.rowHotkeys.trim() : '';
  const want = [];
  if (prefix) for (let i = 1; i <= Math.min(9, count); i++) want.push(prefix + '+' + i);
  for (const acc of rowKeys) {
    if (!want.includes(acc)) {
      try { globalShortcut.unregister(acc); } catch (e) { /* ignore */ }
    }
  }
  const next = [];
  for (const acc of want) {
    if (rowKeys.includes(acc)) { next.push(acc); continue; }
    const n = Number(acc.slice(-1));
    try { if (globalShortcut.register(acc, () => jumpRow(n))) next.push(acc); } catch (e) { /* taken by another app */ }
  }
  rowKeys = next;
}

function jumpRow(n) {
  const s = lastSnap.sessions.find((x) => x.n === n);
  if (s) openSession(s.id);
}

// ---- approve / deny from the widget ---------------------------------------------------------------

// Should this waiting prompt get buttons? Headless / scripted sessions keep Claude Code's own behaviour.
function approvalPolicy(q) {
  if (!cfg.approveButtons) return false;
  const reg = engine && engine.registry.get(q.sid);
  const ep = String(q.entrypoint || (reg && reg.entrypoint) || '').toLowerCase();
  if (/^sdk/.test(ep)) return false;
  return true;
}

function startBroker() {
  if (brokerOn || !broker) return;
  brokerOn = true;
  broker.start((err) => {
    if (err) {
      brokerOn = false;
      toast('Approve / Deny is unavailable: ' + err.message);
    }
    if (DEMO && !err) demoPrompt();
  });
}
function stopBroker() {
  if (!brokerOn || !broker) return;
  brokerOn = false;
  broker.stop();
}

// The only place a decision is ever sent from. Called for a button click or the approve hotkey.
function decide(id, behavior) {
  const q = broker && broker.requests.get(id);
  if (!q || q.state !== 'open') return toast('That prompt is no longer waiting');
  if (behavior !== 'allow' && behavior !== 'deny') return;
  if (Date.now() - q.recvTs < ARM_MS) return; // appeared a moment ago: ignore, it may be a mis-click
  if (behavior === 'allow' && formatToolInput(q.tool, q.input, q.truncated).tooLong) {
    return toast('Too long to approve from here. Open it in the editor.');
  }
  broker.decide(id, behavior);
}

function approveTop() {
  const s = lastSnap.sessions.find((x) => x.req);
  if (!s) return toast('Nothing is waiting for approval');
  if (!win || !win.isVisible() || cfg.collapsed || FORCE_COLLAPSED) {
    if (win && !win.isVisible()) win.showInactive();
    return toast('Open the widget so the command is visible, then approve');
  }
  const q = broker && broker.requests.get(s.req.id);
  if (!q || Date.now() - q.recvTs < 1500) return; // must have been on screen for a moment
  if (!s.req.canApprove) return toast('Too long to approve from here. Open it in the editor.');
  decide(s.req.id, 'allow');
}

// Demo mode: a real hook process waits on the demo broker, so the buttons can be tried for real.
function demoPrompt() {
  const hook = path.join(__dirname, 'hook', 'hook.js');
  const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' });
  const send = (payload) => {
    try {
      const c = spawn(process.execPath, [hook], { env, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      c.on('error', () => {});
      c.stdin.end(JSON.stringify(Object.assign({ session_id: 'demo-permission', cwd: 'C:\\dev\\storefront', permission_mode: 'default' }, payload)));
    } catch (e) { /* demo only */ }
  };
  send({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm run deploy:staging -- --env=staging --confirm', description: 'Deploy the checkout build to staging' } });
  setTimeout(() => send({ hook_event_name: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' }), 800);
}

// ---- menus ------------------------------------------------------------------------------------

function menuTemplate() {
  const c = lastSnap.counts;
  return [
    { label: 'Claude Radar' + (DEMO ? ' (demo data)' : ''), enabled: false },
    { label: c.blocked + ' blocked on you · ' + c.turn + ' your turn · ' + c.working + ' working', enabled: false },
    { type: 'separator' },
    Object.assign({ label: 'Jump to what needs me', click: jumpNext }, hotkeyOk ? { accelerator: cfg.hotkey, registerAccelerator: false } : {}),
    { label: win && win.isVisible() ? 'Hide widget' : 'Show widget', click: toggleWindow },
    { label: 'Collapse to a single bar', type: 'checkbox', checked: !!cfg.collapsed, click: (m) => setCollapsed(m.checked) },
    { label: 'Move back to top-right', click: resetPosition },
    { label: 'Bring back dismissed sessions', click: () => { engine.restoreAll(); pushState(true); } },
    { type: 'separator' },
    { label: 'Approve / Deny buttons in the widget', type: 'checkbox', checked: !!cfg.approveButtons, click: (m) => { cfg.approveButtons = m.checked; saveCfg(); if (m.checked) startBroker(); else stopBroker(); pushState(true); } },
    { label: 'Clicking a session also opens its exact Claude tab', type: 'checkbox', checked: !!cfg.jumpToTab, click: (m) => { cfg.jumpToTab = m.checked; saveCfg(); } },
    { label: 'Play a sound when a session gets blocked', type: 'checkbox', checked: !!cfg.sound, click: (m) => { cfg.sound = m.checked; saveCfg(); pushState(true); } },
    { label: 'Escalate sessions blocked over ' + (Number(cfg.escalateAfterMinutes) || 5) + ' minutes', type: 'checkbox', checked: Number(cfg.escalateAfterMinutes) > 0, click: (m) => setEscalation(m.checked) },
    { label: 'Notify me when the widget is hidden or a wait drags on', type: 'checkbox', checked: !!cfg.notifications, click: (m) => { cfg.notifications = m.checked; saveCfg(); } },
    { label: 'Start with Windows', type: 'checkbox', checked: getAutostart(), visible: process.platform === 'win32' || process.platform === 'darwin', click: (m) => setAutostart(m.checked) },
    { type: 'separator' },
    hooksStatus.installed && hooksStatus.outdated
      ? { label: 'Update status hooks (needed for Approve / Deny)', click: installHooks }
      : hooksStatus.installed
        ? { label: 'Status hooks: installed (click to remove)', click: removeHooks }
        : { label: 'Install status hooks (precise alerts)', click: installHooks },
    { label: 'Open settings file', click: () => { saveCfg(); shell.openPath(CFG_FILE); } },
    { label: 'Save diagnostics…', click: saveDiagnostics },
    { type: 'separator' },
    { label: 'Quit Claude Radar', click: () => { quitting = true; app.quit(); } },
  ];
}
function rebuildTrayMenu() {
  if (tray) tray.setContextMenu(Menu.buildFromTemplate(menuTemplate()));
}
function setEscalation(on) {
  if (on) cfg.escalateAfterMinutes = Number(cfg.escalateWas) > 0 ? Number(cfg.escalateWas) : 5;
  else {
    cfg.escalateWas = Number(cfg.escalateAfterMinutes) || 5;
    cfg.escalateAfterMinutes = 0;
  }
  if (engine) engine.cfg.escalateAfterMinutes = cfg.escalateAfterMinutes;
  saveCfg();
  pushState(true);
  rebuildTrayMenu();
}
function setCollapsed(v) {
  cfg.collapsed = !!v;
  saveCfg();
  pushState(true);
  rebuildTrayMenu();
}
function saveDiagnostics() {
  const file = path.join(RADAR_DIR, 'diagnostics.json');
  const d = engine.diagnostics(Date.now());
  d.escalation = { afterMinutes: cfg.escalateAfterMinutes, repeatMinutes: cfg.escalateRepeatMinutes, notifications: cfg.notifications, blinking: !!blinkTimer };
  d.app = { version: app.getVersion(), electron: process.versions.electron, platform: process.platform, hotkey: cfg.hotkey, hotkeyOk, approveHotkey: cfg.approveHotkey, approveKeyOk, rowKeys, approveButtons: cfg.approveButtons, brokerOn, demo: DEMO };
  d.hooks = hooksStatus;
  d.shown = lastSnap.sessions;
  try {
    fs.writeFileSync(file, JSON.stringify(d, null, 2));
    shell.showItemInFolder(file);
  } catch (e) {
    toast('Could not write diagnostics: ' + e.message);
  }
}

function createTray() {
  try {
    tray = new Tray(trayIcon('idle'));
    tray.setToolTip('Claude Radar');
    tray.on('click', toggleWindow);
    tray.on('balloon-click', () => openFromNotification(balloonTarget));
    rebuildTrayMenu();
  } catch (e) {
    tray = null; // no tray on this desktop: the window's own menu button still works
  }
}

// ---- state push -------------------------------------------------------------------------------

function pushState(force) {
  if (!engine) return;
  refreshHooksStatus(false);
  lastSnap = engine.tick(Date.now());
  syncRowHotkeys(lastSnap.sessions.filter((x) => x.n > 0).length);
  const maxLevel = lastSnap.sessions.reduce((m, x) => Math.max(m, x.level || 0), 0);
  if (escalator) {
    const note = escalator.step(lastSnap.sessions, { now: Date.now(), widgetVisible: !!(win && win.isVisible()), notify: !!cfg.notifications });
    if (note) notifyUser(note);
  }
  setTrayBlink(maxLevel >= 1);
  const payload = {
    sessions: lastSnap.sessions,
    counts: lastSnap.counts,
    collapsed: FORCE_COLLAPSED || !!cfg.collapsed,
    sound: !!cfg.sound,
    maxIdleShown: cfg.maxIdleShown,
    hotkey: hotkeyOk ? cfg.hotkey.replace('Control', 'Ctrl') : '',
    approveKey: approveKeyOk ? cfg.approveHotkey.replace('Control', 'Ctrl') : '',
    rowKeys: rowKeys.length ? String(cfg.rowHotkeys).replace('Control', 'Ctrl') : '',
    hooks: { installed: !!hooksStatus.installed, outdated: !!hooksStatus.outdated, seen: lastSnap.hooksSeen, disabled: !!hooksStatus.hooksDisabled },
    demo: DEMO,
  };
  const json = JSON.stringify(payload);
  if (force || json !== lastPayload) {
    lastPayload = json;
    if (win && !win.isDestroyed()) win.webContents.send('state', payload);
  }
  const c = lastSnap.counts;
  const key = topKind(c) + '|' + c.blocked + '|' + c.turn + '|' + c.working;
  if (tray && key !== lastTrayKey) {
    lastTrayKey = key;
    if (!blinkTimer) tray.setImage(trayIcon(topKind(c)));
    tray.setToolTip('Claude Radar — ' + c.blocked + ' blocked on you, ' + c.turn + ' your turn, ' + c.working + ' working');
    rebuildTrayMenu();
  }
}

// ---- ipc --------------------------------------------------------------------------------------

ipcMain.on('ready', () => pushState(true));
ipcMain.on('open', (e, id, opts) => { if (typeof id === 'string') openSession(id, opts && typeof opts === 'object' ? { tab: !!opts.tab } : null); });
ipcMain.on('decide', (e, id, behavior) => { if (typeof id === 'string' && typeof behavior === 'string') { decide(id, behavior); pushState(true); } });
ipcMain.on('dismiss', (e, id) => { if (typeof id === 'string') { engine.dismiss(id, Date.now()); pushState(true); } });
ipcMain.on('resize', (e, h) => { if (Number.isFinite(h)) setHeight(h); });
ipcMain.on('toggle-collapse', () => setCollapsed(!cfg.collapsed));
ipcMain.on('install-hooks', installHooks);
ipcMain.on('menu', () => { if (win) Menu.buildFromTemplate(menuTemplate()).popup({ window: win }); });
ipcMain.on('row-menu', (e, id) => {
  const s = lastSnap.sessions.find((x) => x.id === id);
  if (!s || !win) return;
  const sess = engine.sessions.get(id);
  Menu.buildFromTemplate([
    { label: s.project + ' — ' + s.title.slice(0, 48), enabled: false },
    { type: 'separator' },
    { label: 'Go to its editor window', click: () => openSession(id) },
    { label: 'Open the exact Claude tab', click: () => openSession(id, { tab: true }) },
    { type: 'separator' },
    { label: 'Mark as seen', enabled: s.state === 'done', click: () => { engine.markSeen(id, Date.now()); pushState(true); } },
    { label: 'Dismiss until it does something new', click: () => { engine.dismiss(id, Date.now()); pushState(true); } },
    { type: 'separator' },
    { label: 'Copy session ID', click: () => clipboard.writeText(id) },
    { label: 'Show transcript file', enabled: !!(sess && sess.file), click: () => shell.showItemInFolder(sess.file) },
  ]).popup({ window: win });
});

// ---- app lifecycle ------------------------------------------------------------------------------

app.setName('Claude Radar');
if (process.platform === 'win32') app.setAppUserModelId('com.claude-radar.widget');

// The demo may run next to the real widget; the real one is single-instance.
if (!DEMO && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (e, args) => {
    // e.g. Install.cmd / Uninstall.cmd run again while the widget is already up
    const list = Array.isArray(args) ? args : [];
    if (list.includes('--autostart=on')) setAutostart(true);
    if (list.includes('--autostart=off')) setAutostart(false);
    rebuildTrayMenu();
    if (list.includes('--quit')) {
      quitting = true;
      app.quit();
    } else if (win) {
      win.showInactive();
    }
  });
  app.whenReady().then(() => {
    if (AUTOSTART_ARG === 'on') setAutostart(true);
    if (AUTOSTART_ARG === 'off') setAutostart(false);
    if (QUIT_ARG) {
      quitting = true;
      app.quit();
      return;
    }
    broker = new Broker({
      radarDir: RADAR_DIR,
      policy: approvalPolicy,
      onEvent: (type, q) => {
        engine.onBrokerEvent(type, q);
        pushState(true); // show / clear the buttons right away instead of on the next poll
      },
    });
    engine = new Engine({ claudeDir: CLAUDE_DIR, radarDir: RADAR_DIR, cfg, broker });
    escalator = new Escalator({ repeatMinutes: cfg.escalateRepeatMinutes });
    engine.pruneEvents(Date.now());
    if (cfg.approveButtons) startBroker();
    engine.startWatch();
    refreshHooksStatus(true);
    registerHotkey();
    createWindow();
    createTray();
    setInterval(() => pushState(false), 1000);
    screen.on('display-metrics-changed', () => {
      if (win && !win.isDestroyed()) {
        const b = win.getBounds();
        if (!onScreen(b.x, b.y, b.width)) resetPosition();
      }
    });
    if (SHOT) {
      setTimeout(async () => {
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(SHOT, img.toPNG());
        } catch (e) {
          console.error('screenshot failed', e);
        }
        quitting = true;
        app.quit();
      }, 3500);
    }
  });
  app.on('window-all-closed', () => { /* keep running in the tray */ });
  app.on('before-quit', () => {
    quitting = true;
    stopBroker();
    if (engine) {
      engine.flushUi();
      engine.stopWatch();
    }
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
}
