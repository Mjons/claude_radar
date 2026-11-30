#!/usr/bin/env node
'use strict';
// Claude Radar hook.
// RADAR_HOOK_VERSION=2
//
// Claude Code runs this on a handful of lifecycle events and passes the event as JSON on stdin.
//
// 1. Every event: append a trimmed copy to ~/.claude-radar/events/<session_id>.jsonl so the widget
//    knows which sessions need you. Nothing is printed.
//
// 2. PermissionRequest only (an approve/deny prompt): if the widget is running, hand it the request
//    over a private local pipe and wait. If you click Approve or Deny in the widget, print that
//    decision for Claude Code. In every other case (widget closed, you answered in the editor,
//    time-out, any error) print nothing, which leaves Claude Code's own prompt in charge.
//
// This script never decides anything by itself and always exits 0.
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const RADAR_DIR = process.env.CLAUDE_RADAR_DIR || path.join(os.homedir(), '.claude-radar');
const MAX_STR = 1200; // per-string cap in the log
const MAX_LINE = 12000; // per-event cap in the log
const MAX_REQUEST = 64 * 1024; // most tool input sent to the widget for display
const WAIT_MS = Number(process.env.RADAR_WAIT_MS) || (2 * 3600 - 20) * 1000; // just under the hook's own timeout
const NO_BUTTONS = { AskUserQuestion: 1, ExitPlanMode: 1 }; // these need a real answer in the editor

function trim(v, depth, max) {
  if (typeof v === 'string') return v.length > max ? v.slice(0, max) + '…' : v;
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v)) return depth >= 5 ? [] : v.slice(0, 5).map((x) => trim(x, depth + 1, max));
  if (typeof v === 'object') {
    if (depth >= 5) return {};
    const out = {};
    let n = 0;
    for (const k of Object.keys(v)) {
      if (n++ >= 24) break;
      out[k] = trim(v[k], depth + 1, max);
      if (Array.isArray(v[k]) && v[k].length > 5) out[k + '_total'] = v[k].length;
    }
    return out;
  }
  return undefined;
}

function logEvent(ev, sid, ts) {
  const copy = Object.assign({}, ev);
  delete copy.tool_response; // can be huge and the widget never needs it
  const out = trim(copy, 0, MAX_STR);
  out.ts = ts;
  if (process.env.CLAUDE_CODE_ENTRYPOINT) out.radar_entrypoint = String(process.env.CLAUDE_CODE_ENTRYPOINT).slice(0, 40);
  let line = JSON.stringify(out);
  if (line.length > MAX_LINE) {
    // keep the fields that matter, drop the bulk
    const slim = { ts };
    for (const k of ['hook_event_name', 'session_id', 'cwd', 'transcript_path', 'permission_mode', 'agent_id', 'tool_name', 'notification_type', 'source', 'reason', 'session_title', 'radar_entrypoint']) {
      if (out[k] !== undefined) slim[k] = out[k];
    }
    for (const k of ['prompt', 'message', 'last_assistant_message']) {
      if (typeof out[k] === 'string') slim[k] = out[k].slice(0, 300);
    }
    if (out.tool_input && typeof out.tool_input === 'object') slim.tool_input = trim(out.tool_input, 3, 200);
    line = JSON.stringify(slim);
  }
  const dir = path.join(RADAR_DIR, 'events');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, sid + '.jsonl'), line + '\n');
}

// The widget writes its pipe name and a one-time token here while it is running.
function readBroker() {
  try {
    const b = JSON.parse(fs.readFileSync(path.join(RADAR_DIR, 'broker.json'), 'utf8'));
    if (b && typeof b.pipe === 'string' && typeof b.token === 'string' && b.token.length >= 16) return b;
  } catch (e) { /* widget not running */ }
  return null;
}

function exit0() {
  process.exit(0);
}

function askWidget(ev, sid, ts) {
  const broker = readBroker();
  if (!broker) return exit0();

  let input = ev.tool_input && typeof ev.tool_input === 'object' ? ev.tool_input : {};
  let truncated = false;
  if (JSON.stringify(input).length > MAX_REQUEST) {
    input = trim(input, 0, 4000);
    truncated = true;
  }
  const id = sid.slice(0, 8) + '-' + ts.toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const request = {
    type: 'permission', id, ts, pid: process.pid, session_id: sid,
    tool_name: String(ev.tool_name || ''), tool_input: input, truncated,
    agent_id: typeof ev.agent_id === 'string' ? ev.agent_id : null,
    permission_mode: typeof ev.permission_mode === 'string' ? ev.permission_mode : null,
    cwd: typeof ev.cwd === 'string' ? ev.cwd : null,
    entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ? String(process.env.CLAUDE_CODE_ENTRYPOINT).slice(0, 40) : null,
  };

  let settled = false;
  let buf = '';
  const sock = net.connect(broker.pipe);
  const quit = () => {
    if (settled) return;
    settled = true;
    try { sock.destroy(); } catch (e) { /* ignore */ }
    exit0();
  };
  sock.setEncoding('utf8');
  sock.on('error', quit); // widget gone: Claude Code's own prompt handles it
  sock.on('close', quit);
  sock.on('connect', () => {
    sock.write(JSON.stringify(request) + '\n');
    // Give up shortly before Claude Code would cancel us, and say so, so the widget keeps the row red.
    setTimeout(() => {
      if (settled) return;
      try { sock.write(JSON.stringify({ type: 'timeout', id }) + '\n'); } catch (e) { /* ignore */ }
      setTimeout(quit, 100);
    }, WAIT_MS);
    // If whatever launched us is gone, the prompt was answered or cancelled elsewhere: stop waiting.
    const parent = process.ppid;
    if (parent && parent > 1) {
      setInterval(() => {
        try { process.kill(parent, 0); } catch (e) { if (e.code === 'ESRCH') quit(); }
      }, 700);
    }
  });
  sock.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      if (!msg || msg.id !== id) continue;
      if (msg.type === 'pass') return quit();
      // Only a decision carrying the widget's token counts.
      if (msg.type === 'decision' && msg.token === broker.token && (msg.behavior === 'allow' || msg.behavior === 'deny') && !settled) {
        settled = true;
        const decision = msg.behavior === 'allow'
          ? { behavior: 'allow' }
          // No "interrupt": Claude Code does not cancel a waiting hook when you answer in the editor
          // first, and a late interrupt could then stop a command you had already approved there.
          // The message asks Claude to stop instead; a late plain deny is simply ignored.
          : { behavior: 'deny', message: 'The user denied this request from the Claude Radar widget. Stop here and wait for the user to say how to proceed. Do not retry it or work around it.' };
        const out = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } });
        process.stdout.write(out, () => {
          try { sock.end(); } catch (e) { /* ignore */ }
          exit0();
        });
        setTimeout(exit0, 1500);
        return;
      }
    }
  });
}

function handle(raw) {
  let ev;
  try { ev = JSON.parse(raw); } catch (e) { return exit0(); }
  if (!ev || typeof ev !== 'object' || typeof ev.session_id !== 'string') return exit0();
  const sid = ev.session_id.replace(/[^A-Za-z0-9_-]/g, '');
  if (!sid) return exit0();
  const ts = Date.now();
  try { logEvent(ev, sid, ts); } catch (e) { /* logging is best effort */ }
  if (ev.hook_event_name === 'PermissionRequest' && !NO_BUTTONS[ev.tool_name]) {
    try { return askWidget(ev, sid, ts); } catch (e) { return exit0(); }
  }
  exit0();
}

let data = '';
let started = false;
function start() {
  if (started) return;
  started = true;
  try { handle(data); } catch (e) { exit0(); }
}
process.on('uncaughtException', exit0);
try {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { data += c; });
  process.stdin.on('end', start);
  process.stdin.on('error', start);
  setTimeout(start, 3000).unref(); // stdin never closed: carry on with what we have
} catch (e) {
  exit0();
}
