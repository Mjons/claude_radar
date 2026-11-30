'use strict';
// Adds / removes the Claude Radar hook entries in Claude Code's settings.json.
// Only entries whose command points at ".claude-radar/hook.js" are ever touched.
const fs = require('fs');
const os = require('os');
const path = require('path');

const MARKER = '.claude-radar/hook.js';
// Events the widget listens to. They run in the background ("async") so they never slow Claude down,
// with two exceptions:
//   PermissionRequest  waits, because it may carry back your Approve / Deny click from the widget.
//                      It runs alongside Claude Code's own prompt, which stays usable the whole time.
//   SessionEnd         has to finish before the process exits.
const EVENTS = [
  { name: 'SessionStart', async: true },
  { name: 'UserPromptSubmit', async: true },
  { name: 'PermissionRequest', async: false, timeout: 2 * 3600 },
  { name: 'Notification', async: true },
  { name: 'Stop', async: true },
  { name: 'StopFailure', async: true },
  { name: 'SessionEnd', async: false },
];
const HOOK_VERSION = 2; // must match RADAR_HOOK_VERSION in hook/hook.js

function claudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}
function radarDir() {
  return process.env.CLAUDE_RADAR_DIR || path.join(os.homedir(), '.claude-radar');
}
function settingsPath() {
  return path.join(claudeDir(), 'settings.json');
}
function fwd(p) {
  return p.replace(/\\/g, '/');
}

// One command line that is valid in Git Bash and in PowerShell (Claude Code may use either on
// Windows): an unquoted program followed by a double-quoted script path.
function hookCommand(nodePath) {
  const hookFile = fwd(path.join(radarDir(), 'hook.js'));
  let node = 'node';
  if (nodePath) {
    const n = fwd(nodePath);
    if (/^[A-Za-z0-9_.:\/-]+$/.test(n)) node = n; // no spaces or shell-special characters: safe unquoted
  }
  return node + ' "' + hookFile + '"';
}

function isOurs(h) {
  return !!h && typeof h.command === 'string' && fwd(h.command).includes(MARKER);
}

function readSettings() {
  const file = settingsPath();
  if (!fs.existsSync(file)) return { file, settings: {}, existed: false };
  const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  if (!raw.trim()) return { file, settings: {}, existed: true };
  const settings = JSON.parse(raw); // throws on invalid JSON: caller reports it and changes nothing
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('settings.json is not a JSON object');
  return { file, settings, existed: true };
}

function strip(settings) {
  let removed = 0;
  if (!settings.hooks || typeof settings.hooks !== 'object') return removed;
  for (const ev of Object.keys(settings.hooks)) {
    const groups = settings.hooks[ev];
    if (!Array.isArray(groups)) continue;
    const kept = [];
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) { kept.push(g); continue; }
      const before = g.hooks.length;
      const hooks = g.hooks.filter((h) => !isOurs(h));
      removed += before - hooks.length;
      if (hooks.length === 0 && before > 0) continue; // the group held only our hook
      kept.push(hooks.length === before ? g : Object.assign({}, g, { hooks }));
    }
    if (kept.length) settings.hooks[ev] = kept;
    else delete settings.hooks[ev];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return removed;
}

function backup(file) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  const dest = file + '.radar-backup-' + stamp;
  fs.copyFileSync(file, dest);
  return dest;
}

function write(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.radar-tmp';
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// opts: { hookSource (path to hook.js to copy), nodePath }
function install(opts) {
  opts = opts || {};
  const rdir = radarDir();
  fs.mkdirSync(path.join(rdir, 'events'), { recursive: true });
  if (opts.hookSource) fs.copyFileSync(opts.hookSource, path.join(rdir, 'hook.js'));
  const { file, settings, existed } = readSettings();
  const before = JSON.stringify(settings);
  strip(settings);
  const command = hookCommand(opts.nodePath);
  if (!settings.hooks || typeof settings.hooks !== 'object') settings.hooks = {};
  for (const ev of EVENTS) {
    if (!Array.isArray(settings.hooks[ev.name])) settings.hooks[ev.name] = [];
    const h = { type: 'command', command, timeout: ev.timeout || 10 };
    if (ev.async) h.async = true;
    settings.hooks[ev.name].push({ hooks: [h] });
  }
  let backupFile = null;
  const changed = JSON.stringify(settings) !== before;
  if (changed) {
    if (existed) backupFile = backup(file);
    write(file, settings);
  }
  return { file, backupFile, changed, command, events: EVENTS.map((e) => e.name), hooksDisabled: settings.disableAllHooks === true };
}

function uninstall() {
  const { file, settings, existed } = readSettings();
  if (!existed) return { file, removed: 0, backupFile: null };
  const probe = JSON.parse(JSON.stringify(settings));
  const removed = strip(probe);
  if (!removed) return { file, removed: 0, backupFile: null };
  const backupFile = backup(file);
  write(file, probe);
  return { file, removed, backupFile };
}

function status() {
  let info;
  try { info = readSettings(); } catch (e) { return { installed: false, events: [], error: e.message, file: settingsPath() }; }
  const found = [];
  const hooks = info.settings.hooks;
  if (hooks && typeof hooks === 'object') {
    for (const ev of Object.keys(hooks)) {
      const groups = Array.isArray(hooks[ev]) ? hooks[ev] : [];
      if (groups.some((g) => g && Array.isArray(g.hooks) && g.hooks.some(isOurs))) found.push(ev);
    }
  }
  const missing = EVENTS.map((e) => e.name).filter((n) => !found.includes(n));
  // Is what is installed the current version? (older installs ran PermissionRequest in the background,
  // which cannot carry a decision back)
  let scriptVersion = 0;
  try {
    const m = /RADAR_HOOK_VERSION=(\d+)/.exec(fs.readFileSync(path.join(radarDir(), 'hook.js'), 'utf8'));
    if (m) scriptVersion = Number(m[1]);
  } catch (e) { /* missing */ }
  let permSync = false;
  const pr = hooks && Array.isArray(hooks.PermissionRequest) ? hooks.PermissionRequest : [];
  for (const g of pr) {
    for (const h of (g && Array.isArray(g.hooks) ? g.hooks : [])) if (isOurs(h) && h.async !== true) permSync = true;
  }
  const outdated = found.length > 0 && (scriptVersion < HOOK_VERSION || !permSync);
  return {
    outdated,
    scriptVersion,
    installed: missing.length === 0,
    partial: found.length > 0 && missing.length > 0,
    events: found,
    missing,
    file: info.file,
    hookScript: fs.existsSync(path.join(radarDir(), 'hook.js')),
    hooksDisabled: info.settings.disableAllHooks === true,
  };
}

module.exports = { install, uninstall, status, hookCommand, EVENTS, MARKER, HOOK_VERSION, claudeDir, radarDir, settingsPath };
