#!/usr/bin/env node
'use strict';
// Command-line hook installer (run with plain Node, no Electron needed).
//   node install.js              add the Claude Radar hooks to Claude Code's settings.json
//   node install.js --uninstall  remove them again
//   node install.js --status     show what is installed
const path = require('path');
const hc = require('./lib/hooks-config');

const arg = process.argv[2] || '';

try {
  if (arg === '--status') {
    const s = hc.status();
    console.log('Settings file : ' + s.file);
    if (s.error) console.log('Could not read: ' + s.error);
    console.log('Hooks         : ' + (s.installed ? 'installed' : s.partial ? 'partly installed (missing: ' + s.missing.join(', ') + ')' : 'not installed'));
    console.log('Hook script   : ' + (s.hookScript ? 'present' : 'missing') + ' (' + path.join(hc.radarDir(), 'hook.js') + ')');
    if (s.hooksDisabled) console.log('Note: "disableAllHooks" is true in settings.json, so no hooks run.');
  } else if (arg === '--uninstall') {
    const r = hc.uninstall();
    if (r.removed) {
      console.log('Removed ' + r.removed + ' Claude Radar hook entr' + (r.removed === 1 ? 'y' : 'ies') + ' from ' + r.file);
      console.log('Backup of the previous file: ' + r.backupFile);
    } else {
      console.log('No Claude Radar hooks found in ' + r.file + ' - nothing changed.');
    }
  } else {
    const r = hc.install({ hookSource: path.join(__dirname, 'hook', 'hook.js'), nodePath: process.execPath });
    console.log('Added Claude Radar hooks to ' + r.file);
    console.log('  events : ' + r.events.join(', '));
    console.log('  command: ' + r.command);
    if (r.backupFile) console.log('  backup : ' + r.backupFile);
    if (r.hooksDisabled) console.log('Note: "disableAllHooks" is true in settings.json, so these will not run until you turn that off.');
    console.log('Running sessions normally pick this up on their own; if one does not, restart that session.');
  }
} catch (e) {
  console.error('Claude Radar hook setup failed: ' + e.message);
  console.error('Nothing was changed. If settings.json has a syntax error, fix it and run this again.');
  process.exit(1);
}
