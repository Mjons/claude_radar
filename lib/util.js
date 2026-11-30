'use strict';
// Small pure helpers shared by the engine. No Electron, no I/O.

function clip(s, n) {
  if (typeof s !== 'string') return '';
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// Wrapper tags Claude Code / the VS Code extension put around context that is not the user's own words.
const WRAPPERS = /<(ide_opened_file|ide_selection|ide_diagnostics|system-reminder|pasted_content|local-command-caveat|local-command-stdout|local-command-stderr|command-message|command-args|user-prompt-submit-hook)\b[^>]*>[\s\S]*?<\/\1>/g;

function cleanPrompt(text) {
  if (typeof text !== 'string') return '';
  let t = text.replace(WRAPPERS, ' ');
  t = t.replace(/<command-name>([\s\S]*?)<\/command-name>/g, '$1');
  return clip(t, 180);
}

function baseName(p) {
  if (typeof p !== 'string' || !p) return '';
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

// Comparable form of a path: forward slashes, no trailing slash, lower-cased when it is a Windows path.
function normPath(p) {
  if (typeof p !== 'string') return '';
  let s = p.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-zA-Z]:/.test(s) || process.platform === 'win32') s = s.toLowerCase();
  return s;
}

function isInside(child, parent) {
  const c = normPath(child), p = normPath(parent);
  if (!c || !p) return false;
  return c === p || c.startsWith(p + '/');
}

function toolLabel(name) {
  if (typeof name !== 'string' || !name) return 'tool';
  if (name.startsWith('mcp__')) return name.split('__').slice(1).join(' · ');
  return name;
}

function toolSummary(name, input) {
  input = input && typeof input === 'object' ? input : {};
  const f = (k) => (typeof input[k] === 'string' ? input[k] : '');
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return clip(f('command'), 140);
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit':
      return baseName(f('file_path') || f('notebook_path'));
    case 'Grep':
    case 'Glob':
      return clip(f('pattern'), 80);
    case 'WebFetch':
      return clip(f('url'), 100);
    case 'WebSearch':
      return clip(f('query'), 100);
    case 'Agent':
    case 'Task':
      return clip(f('description') || f('prompt'), 100);
    case 'AskUserQuestion': {
      const q = Array.isArray(input.questions) ? input.questions[0] : null;
      return clip((q && (q.question || q.header)) || f('question'), 160);
    }
    case 'ExitPlanMode':
      return 'Plan ready for review';
    case 'Skill':
      return clip(f('skill') || f('command'), 60);
    default: {
      for (const k of Object.keys(input)) {
        if (typeof input[k] === 'string' && input[k]) return clip(input[k], 100);
      }
      return '';
    }
  }
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// Longer, single-paragraph description of a tool call for the expanded row.
function toolDetail(name, input) {
  input = input && typeof input === 'object' ? input : {};
  const f = (k) => (typeof input[k] === 'string' ? input[k] : '');
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return clip(f('command'), 700);
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit':
      return clip(f('file_path') || f('notebook_path'), 300);
    case 'Agent':
    case 'Task':
      return clip([f('description'), f('prompt')].filter(Boolean).join(': '), 500);
    case 'AskUserQuestion': {
      const q = Array.isArray(input.questions) ? input.questions[0] : null;
      if (!q) return clip(f('question'), 400);
      const opts = Array.isArray(q.options) ? q.options.map((o) => (o && (o.label || o.title)) || '').filter(Boolean) : [];
      return clip((q.question || q.header || '') + (opts.length ? '  [' + opts.join(' / ') + ']' : ''), 600);
    }
    case 'WebFetch':
      return clip([f('url'), f('prompt')].filter(Boolean).join(' \u2014 '), 400);
    default:
      return toolSummary(name, input);
  }
}

function headLines(text, max) {
  const lines = String(text || '').split(/\r?\n/);
  const out = lines.slice(0, max).map((l) => (l.length > 200 ? l.slice(0, 200) + '\u2026' : l));
  return { text: out.join('\n'), total: lines.length, cut: lines.length > max || lines.some((l) => l.length > 200) };
}

// Exact text of a pending tool call for the Approve / Deny box.
//   text     what to show (newlines preserved)
//   note     caption under the box when only part of an edit is shown
//   tooLong  true when a command could not be shown in full: Approve is then disabled
function formatToolInput(name, input, truncated) {
  input = input && typeof input === 'object' ? input : {};
  const f = (k) => (typeof input[k] === 'string' ? input[k] : '');
  const BOX_MAX = 6000;
  let text = '';
  let partial = false;
  if (name === 'Bash' || name === 'PowerShell') {
    text = f('command');
    if (input.run_in_background === true) text += '\n# runs in the background';
  } else if (name === 'Edit') {
    const a = headLines(f('old_string'), 8);
    const b = headLines(f('new_string'), 8);
    partial = a.cut || b.cut;
    text = f('file_path') + '\n' + a.text.split('\n').map((l) => '- ' + l).join('\n') + '\n' + b.text.split('\n').map((l) => '+ ' + l).join('\n');
  } else if (name === 'MultiEdit') {
    const edits = Array.isArray(input.edits) ? input.edits : [];
    const parts = [f('file_path'), edits.length + ' edit' + (edits.length === 1 ? '' : 's')];
    for (const e of edits.slice(0, 2)) {
      const a = headLines(e && e.old_string, 4);
      const b = headLines(e && e.new_string, 4);
      if (a.cut || b.cut) partial = true;
      parts.push(a.text.split('\n').map((l) => '- ' + l).join('\n') + '\n' + b.text.split('\n').map((l) => '+ ' + l).join('\n'));
    }
    if (edits.length > 2) partial = true;
    text = parts.join('\n');
  } else if (name === 'Write' || name === 'NotebookEdit') {
    const h = headLines(f('content') || f('new_source'), 12);
    partial = h.cut;
    text = (f('file_path') || f('notebook_path')) + '\n(' + h.total + ' line' + (h.total === 1 ? '' : 's') + ')\n' + h.text;
  } else if (name === 'WebFetch') {
    text = [f('url'), f('prompt')].filter(Boolean).join('\n');
  } else if (name === 'WebSearch') {
    text = f('query');
  } else {
    try { text = JSON.stringify(input, null, 2); } catch (e) { text = ''; }
  }
  const isEdit = EDIT_TOOLS.has(name);
  const over = text.length > BOX_MAX;
  const tooLong = !isEdit && (!!truncated || over);
  if (isEdit && (truncated || over)) partial = true;
  if (over) text = text.slice(0, BOX_MAX) + '\n\u2026';
  let note = '';
  if (tooLong) note = 'Too long to show in full here. Open it in the editor to approve.';
  else if (partial) note = 'Showing the start of this change only.';
  return { text, note, tooLong };
}

// "2.1.233" >= "2.1.200". Unknown / malformed versions compare as false.
function semverGte(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10));
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10));
  if (pa.length < 3 || pa.some(Number.isNaN)) return false;
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return true;
    if (pa[i] < pb[i]) return false;
  }
  return true;
}

function fmtAge(ms) {
  if (!(ms > 0)) return 'now';
  const s = Math.floor(ms / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm';
  const h = Math.floor(m / 60);
  if (h < 48) return h + 'h';
  return Math.floor(h / 24) + 'd';
}

module.exports = { clip, cleanPrompt, baseName, normPath, isInside, toolLabel, toolSummary, toolDetail, formatToolInput, semverGte, fmtAge, EDIT_TOOLS };
