'use strict';
// Scenario tests for the state engine, the hook script and the settings merger.
// Run: node test/run.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'radar-test-'));
let passed = 0;
let failed = 0;
const failures = [];

function eq(actual, expected, label) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed++;
  else {
    failed++;
    failures.push(label + '\n      expected ' + JSON.stringify(expected) + '\n      got      ' + JSON.stringify(actual));
  }
}
function ok(cond, label) { eq(!!cond, true, label); }

const { Engine } = require('../lib/engine');
const { Tail } = require('../lib/tail');
const util = require('../lib/util');

const BASE = Date.now() - 30 * 60 * 1000; // scenarios start 30 minutes ago
const iso = (ms) => new Date(ms).toISOString();
let sandboxN = 0;

function sandbox() {
  const dir = path.join(ROOT, 'sb' + (++sandboxN));
  const claudeDir = path.join(dir, '.claude');
  const radarDir = path.join(dir, '.claude-radar');
  fs.mkdirSync(path.join(claudeDir, 'projects'), { recursive: true });
  fs.mkdirSync(path.join(radarDir, 'events'), { recursive: true });
  const engine = new Engine({ claudeDir, radarDir });
  const sb = {
    dir, claudeDir, radarDir, engine,
    tfile(sid, project) {
      const pdir = path.join(claudeDir, 'projects', project || 'C--work-alpha');
      fs.mkdirSync(pdir, { recursive: true });
      return path.join(pdir, sid + '.jsonl');
    },
    // append transcript entries; file mtime is set to the last entry's time
    tx(sid, entries, opts) {
      const file = sb.tfile(sid, opts && opts.project);
      const cwd = (opts && opts.cwd) || 'C:\\work\\alpha';
      const version = (opts && opts.version) || '2.1.300';
      let last = 0;
      const lines = entries.map((e) => {
        last = e._ts;
        const o = Object.assign({ sessionId: sid, cwd, version, timestamp: iso(e._ts), uuid: 'u' + Math.random() }, e);
        delete o._ts;
        return JSON.stringify(o);
      });
      fs.appendFileSync(file, lines.join('\n') + '\n');
      fs.utimesSync(file, last / 1000, last / 1000);
      return file;
    },
    ev(sid, events, opts) {
      const file = path.join(radarDir, 'events', sid + '.jsonl');
      const tfile = sb.tfile(sid, opts && opts.project);
      const lines = events.map((e) => JSON.stringify(Object.assign({ session_id: sid, cwd: 'C:\\work\\alpha', transcript_path: tfile, permission_mode: 'default' }, e)));
      fs.appendFileSync(file, lines.join('\n') + '\n');
    },
    async snap(now) {
      engine.scanEvents(now);
      engine.scanRegistry(now);
      await engine.scanProjects(now);
      engine.scanIde();
      engine.update(now);
      return engine.list(now);
    },
    async one(sid, now) {
      const list = await sb.snap(now);
      return list.find((s) => s.id === sid) || null;
    },
  };
  return sb;
}

const U = (ts, text, extra) => Object.assign({ _ts: ts, type: 'user', message: { role: 'user', content: text } }, extra || {});
const AT = (ts, text) => ({ _ts: ts, type: 'assistant', message: { role: 'assistant', model: 'claude-x', content: [{ type: 'text', text }] } });
const TU = (ts, id, name, input) => ({ _ts: ts, type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: input || {} }] } });
const TR = (ts, id, content) => ({ _ts: ts, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: content || 'ok' }] } });
const INT = (ts) => ({ _ts: ts, type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
const E = (ts, name, fields) => Object.assign({ ts, hook_event_name: name }, fields || {});
const S = 1000;
const M = 60 * S;

async function main() {
  // ---------- util ----------
  eq(util.semverGte('2.1.233', '2.1.233'), true, 'semver equal');
  eq(util.semverGte('2.1.300', '2.1.233'), true, 'semver greater');
  eq(util.semverGte('2.1.99', '2.1.233'), false, 'semver smaller');
  eq(util.semverGte(null, '2.1.233'), false, 'semver unknown');
  eq(util.isInside('C:\\Work\\Alpha\\src', 'c:/work/alpha'), true, 'isInside ignores case and slashes');
  eq(util.isInside('C:\\work\\alphabet', 'C:\\work\\alpha'), false, 'isInside needs a path boundary');
  eq(util.cleanPrompt('<ide_opened_file>The user opened x.js</ide_opened_file>\nFix the login bug'), 'Fix the login bug', 'cleanPrompt strips IDE wrapper');
  eq(util.toolSummary('Bash', { command: 'npm run build' }), 'npm run build', 'toolSummary bash');
  eq(util.toolSummary('Edit', { file_path: 'C:\\work\\alpha\\src\\app.js' }), 'app.js', 'toolSummary edit');
  eq(util.toolLabel('mcp__github__create_issue'), 'github \u00b7 create_issue', 'toolLabel mcp');

  // ---------- tail ----------
  {
    const f = path.join(ROOT, 'tail.jsonl');
    fs.writeFileSync(f, '{"a":1}\n{"a":2}\n{"a":');
    const t = new Tail(f, { initialBytes: 1024 });
    eq(t.read().map((x) => x.a), [1, 2], 'tail reads complete lines only');
    fs.appendFileSync(f, '3}\n{"a":4}\n');
    eq(t.read().map((x) => x.a), [3, 4], 'tail joins a line split across reads');
    eq(t.read(), [], 'tail returns nothing when unchanged');
    fs.writeFileSync(f, '{"a":9}\n');
    eq(t.read().map((x) => x.a), [9], 'tail restarts after truncation');
    const big = path.join(ROOT, 'big.jsonl');
    fs.writeFileSync(big, JSON.stringify({ pad: 'x'.repeat(5000) }) + '\n' + '{"a":7}\n');
    const t2 = new Tail(big, { initialBytes: 100 });
    eq(t2.read().map((x) => x.a), [7], 'tail starting mid-line skips the partial line');
    eq(new Tail(path.join(ROOT, 'nope.jsonl')).read(), null, 'tail on a missing file returns null');
  }

  // ---------- transcript-only sessions (no hooks) ----------
  {
    const sb = sandbox();
    const t = BASE;
    sb.tx('s1', [U(t, 'Add a dark mode toggle')]);
    let r = await sb.one('s1', t + 2 * S);
    eq(r && r.state, 'working', 'no hooks: prompt -> working');
    eq(r.title, 'Add a dark mode toggle', 'title falls back to the first prompt');
    eq(r.project, 'alpha', 'project is the cwd folder name');
    sb.tx('s1', [TU(t + 5 * S, 'tu1', 'Bash', { command: 'npm test' })]);
    r = await sb.one('s1', t + 8 * S);
    eq([r.state, r.detail], ['working', 'Bash \u00b7 npm test'], 'no hooks: open Bash -> working with tool detail');
    r = await sb.one('s1', t + 5 * S + 100 * S);
    eq([r.state, r.maybe], ['working', true], 'no hooks: long-open Bash is flagged as maybe-waiting');
    sb.tx('s1', [TR(t + 120 * S, 'tu1'), AT(t + 125 * S, 'All tests pass. Dark mode is in.')]);
    r = await sb.one('s1', t + 127 * S);
    eq(r.state, 'working', 'no hooks: fresh assistant text is still working');
    r = await sb.one('s1', t + 140 * S);
    eq(r.state, 'working', 'no hooks: 15s of silence is not enough to call it done');
    r = await sb.one('s1', t + 150 * S);
    eq([r.state, r.group, r.detail], ['done', 'turn', 'All tests pass. Dark mode is in.'], 'no hooks: quiet after text -> done');
    sb.tx('s1', [U(t + 200 * S, 'One more thing'), Object.assign(AT(t + 204 * S, 'Sure, done.'), { message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sure, done.' }] } })]);
    r = await sb.one('s1', t + 205 * S);
    eq([r.state, r.detail], ['done', 'Sure, done.'], 'no hooks: stop_reason end_turn -> done immediately');
  }
  {
    const sb = sandbox();
    const t = BASE;
    sb.tx('q1', [U(t, 'Refactor auth'), TU(t + 3 * S, 'a1', 'AskUserQuestion', { questions: [{ question: 'JWT or sessions?' }] })]);
    let r = await sb.one('q1', t + 4 * S);
    eq(r.state, 'working', 'question tool younger than the grace period is not flagged yet');
    r = await sb.one('q1', t + 10 * S);
    eq([r.state, r.group, r.detail], ['question', 'blocked', 'JWT or sessions?'], 'open AskUserQuestion -> question');
    sb.tx('p1', [U(t, 'Plan it'), TU(t + 3 * S, 'p1', 'ExitPlanMode', { plan: 'do things' })]);
    r = await sb.one('p1', t + 10 * S);
    eq(r.state, 'plan', 'open ExitPlanMode -> plan');
    sb.tx('e1', [U(t, 'Edit it'), TU(t + 3 * S, 'e1', 'Edit', { file_path: 'C:\\work\\alpha\\a.js' })]);
    r = await sb.one('e1', t + 10 * S);
    eq(r.state, 'working', 'open Edit under 20s -> working');
    r = await sb.one('e1', t + 30 * S);
    eq([r.state, r.inferred, r.detail], ['permission', true, 'Edit \u00b7 a.js'], 'open Edit over 20s -> inferred permission');
    sb.tx('i1', [U(t, 'Go'), TU(t + 2 * S, 'i1', 'Bash', { command: 'sleep 99' }), INT(t + 9 * S)]);
    r = await sb.one('i1', t + 12 * S);
    eq([r.state, r.detail], ['done', 'Interrupted \u2014 waiting for you'], 'interrupt -> done');
    sb.tx('w1', [U(t, 'Think hard')]);
    r = await sb.one('w1', t + 25 * M);
    eq(r.state, 'stalled', 'prompt with no reply for 25 min -> stalled');
  }

  // ---------- hooked sessions ----------
  {
    const sb = sandbox();
    const t = BASE;
    sb.ev('h1', [E(t, 'SessionStart', { source: 'startup' })]);
    let r = await sb.one('h1', t + 1 * S);
    eq([r.state, r.title], ['idle', 'New session'], 'SessionStart only -> idle new session');
    sb.tx('h1', [U(t + 10 * S, 'Ship the export feature')]);
    sb.ev('h1', [E(t + 10 * S + 400, 'UserPromptSubmit', { prompt: 'Ship the export feature' })]);
    r = await sb.one('h1', t + 12 * S);
    eq([r.state, r.detail], ['working', 'Thinking\u2026'], 'UserPromptSubmit -> working');
    sb.tx('h1', [AT(t + 14 * S, 'Let me build it.'), TU(t + 15 * S, 'b1', 'Bash', { command: 'npm run build' })]);
    sb.ev('h1', [E(t + 15 * S + 500, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm run build' } })]);
    r = await sb.one('h1', t + 17 * S);
    eq([r.state, r.group, r.detail], ['permission', 'blocked', 'Bash \u00b7 npm run build'], 'PermissionRequest (manual mode) -> permission right away');
    sb.ev('h1', [E(t + 21 * S + 500, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })]);
    r = await sb.one('h1', t + 60 * S);
    eq(r.state, 'permission', 'confirmed permission stays red while unanswered');
    sb.tx('h1', [TR(t + 70 * S, 'b1')]);
    r = await sb.one('h1', t + 71 * S);
    eq(r.state, 'working', 'tool result lands -> back to working');
    sb.tx('h1', [AT(t + 80 * S, 'Export feature shipped.')]);
    r = await sb.one('h1', t + 200 * S);
    eq(r.state, 'working', 'hooked session waits for Stop, not for silence');
    sb.ev('h1', [E(t + 201 * S, 'Stop', { last_assistant_message: 'Export feature shipped.' })]);
    r = await sb.one('h1', t + 202 * S);
    eq([r.state, r.group, r.detail], ['done', 'turn', 'Export feature shipped.'], 'Stop -> done with the last message');
    // mark seen
    sb.engine.markSeen('h1', t + 210 * S);
    r = await sb.one('h1', t + 211 * S);
    eq([r.state, r.seen, r.group], ['idle', true, 'idle'], 'clicking a done session marks it seen -> idle');
    // next turn brings it back
    sb.tx('h1', [U(t + 300 * S, 'Now add tests')]);
    sb.ev('h1', [E(t + 300 * S + 300, 'UserPromptSubmit', { prompt: 'Now add tests' }), E(t + 320 * S, 'Stop', { last_assistant_message: 'Tests added.' })]);
    r = await sb.one('h1', t + 321 * S);
    eq([r.state, r.detail], ['done', 'Tests added.'], 'a newer Stop is unseen again');
    sb.ev('h1', [E(t + 400 * S, 'SessionEnd', { reason: 'other' })]);
    r = await sb.one('h1', t + 401 * S);
    eq(r, null, 'SessionEnd hides the session');
    sb.engine.flushUi();
  }
  {
    // answered within the 6s window: no notification ever arrives
    const sb = sandbox();
    const t = BASE;
    sb.tx('qa', [U(t, 'Build'), TU(t + 2 * S, 'x1', 'Bash', { command: 'npm run long-build' })], { version: '2.1.300' });
    sb.ev('qa', [E(t + 500, 'UserPromptSubmit', { prompt: 'Build' }), E(t + 2 * S + 500, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm run long-build' } })]);
    let r = await sb.one('qa', t + 5 * S);
    eq(r.state, 'permission', 'quick-answer: red during the first seconds');
    r = await sb.one('qa', t + 20 * S);
    eq([r.state, r.detail], ['working', 'Bash \u00b7 npm run long-build'], 'quick-answer: no notification after 12s -> approved, working');
    // same thing on an old version that never sends the notification: stay conservative
    sb.tx('old', [U(t, 'Build'), TU(t + 2 * S, 'x1', 'Bash', { command: 'npm run long-build' })], { version: '2.1.150' });
    sb.ev('old', [E(t + 500, 'UserPromptSubmit', { prompt: 'Build' }), E(t + 2 * S + 500, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm run long-build' } })]);
    r = await sb.one('old', t + 60 * S);
    eq(r.state, 'permission', 'old version without notifications: keep showing permission');
  }
  {
    // auto mode: wait for the notification before going red
    const sb = sandbox();
    const t = BASE;
    sb.tx('au', [U(t, 'Go'), TU(t + 2 * S, 'x1', 'Bash', { command: 'git push' })]);
    sb.ev('au', [E(t + 500, 'UserPromptSubmit', { prompt: 'Go', permission_mode: 'auto' }), E(t + 2 * S + 500, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'git push' }, permission_mode: 'auto' })]);
    let r = await sb.one('au', t + 4 * S);
    eq(r.state, 'working', 'auto mode: unconfirmed permission request is not shown as blocked');
    sb.ev('au', [E(t + 9 * S, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash', permission_mode: 'auto' })]);
    r = await sb.one('au', t + 10 * S);
    eq(r.state, 'permission', 'auto mode: notification confirms -> permission');
    // a question is always shown, whatever the mode
    sb.tx('aq', [U(t, 'Go'), TU(t + 2 * S, 'k1', 'AskUserQuestion', { questions: [{ question: 'Which DB?' }] })]);
    sb.ev('aq', [E(t + 500, 'UserPromptSubmit', { prompt: 'Go', permission_mode: 'auto' }), E(t + 2 * S + 300, 'PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which DB?' }] }, permission_mode: 'auto' })]);
    r = await sb.one('aq', t + 3 * S);
    eq([r.state, r.detail], ['question', 'Which DB?'], 'auto mode: AskUserQuestion shows immediately');
    sb.tx('aq', [TR(t + 40 * S, 'k1', 'Postgres')]);
    r = await sb.one('aq', t + 41 * S);
    eq(r.state, 'working', 'answered question -> working');
  }
  {
    // parallel tools: another tool finishing must not clear the pending one
    const sb = sandbox();
    const t = BASE;
    sb.tx('par', [U(t, 'Go'), TU(t + 2 * S, 'r1', 'Read', { file_path: 'a.js' }), TU(t + 2 * S, 'b1', 'Bash', { command: 'rm -rf dist' })], { version: '2.1.100' });
    sb.ev('par', [E(t + 500, 'UserPromptSubmit', { prompt: 'Go' }), E(t + 2 * S + 500, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm -rf dist' } })]);
    sb.tx('par', [TR(t + 4 * S, 'r1')], { version: '2.1.100' });
    let r = await sb.one('par', t + 30 * S);
    eq(r.state, 'permission', 'parallel: sibling tool result does not clear the pending Bash');
    sb.tx('par', [TR(t + 40 * S, 'b1')], { version: '2.1.100' });
    r = await sb.one('par', t + 41 * S);
    eq(r.state, 'working', 'parallel: the pending tool finishing clears it');
  }
  {
    // interrupt while hooked (Stop never fires on interrupts)
    const sb = sandbox();
    const t = BASE;
    sb.tx('hi', [U(t, 'Go'), TU(t + 2 * S, 'x1', 'Bash', { command: 'sleep 999' })]);
    sb.ev('hi', [E(t + 500, 'UserPromptSubmit', { prompt: 'Go' })]);
    sb.tx('hi', [INT(t + 30 * S)]);
    let r = await sb.one('hi', t + 31 * S);
    eq([r.state, r.group], ['done', 'turn'], 'hooked interrupt -> done');
    // rejected permission prompt
    sb.tx('rej', [U(t, 'Go'), TU(t + 2 * S, 'x1', 'Bash', { command: 'rm x' })]);
    sb.ev('rej', [E(t + 500, 'UserPromptSubmit', { prompt: 'Go' }), E(t + 2 * S + 500, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm x' } }), E(t + 9 * S, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })]);
    sb.tx('rej', [{ _ts: t + 50 * S, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x1', is_error: true, content: "The user doesn't want to proceed with this tool use." }, { type: 'text', text: '[Request interrupted by user for tool use]' }] } }]);
    r = await sb.one('rej', t + 51 * S);
    eq(r.state, 'done', 'rejected tool -> done (your turn)');
    // hooks missed a turn: transcript shows a newer prompt after Stop
    sb.tx('miss', [U(t, 'One'), AT(t + 5 * S, 'Done one.')]);
    sb.ev('miss', [E(t + 500, 'UserPromptSubmit', { prompt: 'One' }), E(t + 6 * S, 'Stop', { last_assistant_message: 'Done one.' })]);
    r = await sb.one('miss', t + 7 * S);
    eq(r.state, 'done', 'baseline done');
    sb.tx('miss', [U(t + 60 * S, 'Two')]);
    r = await sb.one('miss', t + 62 * S);
    eq(r.state, 'working', 'newer transcript activity overrides a stale Stop');
    // StopFailure
    sb.tx('err', [U(t, 'Go')]);
    sb.ev('err', [E(t + 500, 'UserPromptSubmit', { prompt: 'Go' }), E(t + 8 * S, 'StopFailure', { error_type: 'rate_limit' })]);
    r = await sb.one('err', t + 9 * S);
    eq([r.state, r.group, r.detail], ['error', 'blocked', 'rate_limit'], 'StopFailure -> error');
    // notification without a preceding PermissionRequest
    sb.tx('no', [U(t, 'Go'), TU(t + 2 * S, 'x1', 'WebFetch', { url: 'https://example.com' })]);
    sb.ev('no', [E(t + 500, 'UserPromptSubmit', { prompt: 'Go' }), E(t + 9 * S, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use WebFetch' })]);
    r = await sb.one('no', t + 10 * S);
    eq([r.state, r.detail], ['permission', 'WebFetch'], 'notification alone -> permission with the tool parsed from the message');
    // finished long ago: demotes to idle on its own
    sb.tx('age', [U(t - 200 * M, 'Old'), AT(t - 199 * M, 'Old done.')]);
    sb.ev('age', [E(t - 200 * M + 500, 'UserPromptSubmit', { prompt: 'Old' }), E(t - 199 * M, 'Stop', { last_assistant_message: 'Old done.' })]);
    r = await sb.one('age', t);
    eq([r.state, r.seen], ['idle', false], 'done for over 2h -> idle');
  }

  {
    // subagent permission prompts + resume after an editor reload
    const sb = sandbox();
    const t = BASE;
    const tfile = sb.tx('sub', [U(t, 'Use two agents'), TU(t + 2 * S, 'ag1', 'Agent', { description: 'audit deps' }), TU(t + 2 * S, 'ag2', 'Agent', { description: 'write docs' })], { version: '2.1.100' });
    sb.ev('sub', [E(t + 500, 'UserPromptSubmit', { prompt: 'Use two agents' }), E(t + 10 * S, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm audit fix' }, agent_id: 'a111' }), E(t + 16 * S, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })]);
    const subDir = path.join(tfile.replace(/\.jsonl$/, ''), 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    const subFile = path.join(subDir, 'agent-a111.jsonl');
    fs.writeFileSync(subFile, '{}\n');
    fs.utimesSync(subFile, (t + 9 * S) / 1000, (t + 9 * S) / 1000);
    sb.tx('sub', [TR(t + 20 * S, 'ag2')], { version: '2.1.100' });
    let r = await sb.one('sub', t + 30 * S);
    eq([r.state, r.detail], ['permission', 'Bash \u00b7 npm audit fix'], 'subagent prompt stays red while a sibling agent finishes');
    fs.appendFileSync(subFile, '{}\n');
    fs.utimesSync(subFile, (t + 40 * S) / 1000, (t + 40 * S) / 1000);
    r = await sb.one('sub', t + 43 * S);
    eq(r.state, 'working', 'subagent transcript moving again clears its prompt');
    // resume keeps "your turn"
    sb.tx('res', [U(t, 'One'), AT(t + 5 * S, 'Done one.')]);
    sb.ev('res', [E(t + 500, 'UserPromptSubmit', { prompt: 'One' }), E(t + 6 * S, 'Stop', { last_assistant_message: 'Done one.' }), E(t + 60 * S, 'SessionStart', { source: 'resume' })]);
    r = await sb.one('res', t + 61 * S);
    eq(r.state, 'done', 'a finished session is still your turn after resume');
  }

  // ---------- ordering, dismiss, visibility ----------
  {
    const sb = sandbox();
    const t = BASE;
    const now = t + 10 * M;
    // working (recent), done (older), done (newer), permission (newer), question (older), idle
    sb.tx('w', [U(now - 20 * S, 'working one')]);
    sb.ev('w', [E(now - 20 * S + 300, 'UserPromptSubmit', { prompt: 'working one' })]);
    sb.tx('d-old', [U(t, 'a'), AT(t + 5 * S, 'done a')]);
    sb.ev('d-old', [E(t + 300, 'UserPromptSubmit', { prompt: 'a' }), E(t + 6 * S, 'Stop', { last_assistant_message: 'done a' })]);
    sb.tx('d-new', [U(t + 5 * M, 'b'), AT(t + 5 * M + 5 * S, 'done b')]);
    sb.ev('d-new', [E(t + 5 * M + 300, 'UserPromptSubmit', { prompt: 'b' }), E(t + 5 * M + 6 * S, 'Stop', { last_assistant_message: 'done b' })]);
    sb.tx('perm', [U(t + 8 * M, 'c'), TU(t + 8 * M + 2 * S, 'x', 'Bash', { command: 'deploy' })]);
    sb.ev('perm', [E(t + 8 * M + 300, 'UserPromptSubmit', { prompt: 'c' }), E(t + 8 * M + 3 * S, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'deploy' } }), E(t + 8 * M + 9 * S, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })]);
    sb.tx('ques', [U(t + 2 * M, 'd'), TU(t + 2 * M + 2 * S, 'y', 'AskUserQuestion', { questions: [{ question: 'Which?' }] })]);
    sb.ev('ques', [E(t + 2 * M + 300, 'UserPromptSubmit', { prompt: 'd' }), E(t + 2 * M + 3 * S, 'PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?' }] } })]);
    sb.ev('idle', [E(now - 60 * S, 'SessionStart', { source: 'startup' })]);
    let list = await sb.snap(now);
    eq(list.map((s) => s.id), ['perm', 'ques', 'd-old', 'd-new', 'w', 'idle'], 'order: permission, question, done (oldest first), working, idle');
    sb.engine.dismiss('d-old', now);
    list = await sb.snap(now + S);
    ok(!list.some((s) => s.id === 'd-old'), 'dismissed session is hidden');
    sb.tx('d-old', [U(now + 30 * S, 'again')]);
    sb.ev('d-old', [E(now + 30 * S + 300, 'UserPromptSubmit', { prompt: 'again' })]);
    list = await sb.snap(now + 31 * S);
    ok(list.some((s) => s.id === 'd-old' && s.state === 'working'), 'dismissed session comes back on new activity');
    const tick = sb.engine.tick(now + 32 * S);
    eq(tick.counts.blocked, 2, 'counts: blocked');
    eq(tick.hooksSeen, true, 'hooksSeen is reported');
    sb.engine.flushUi();
  }
  {
    // age cut-off, registry liveness, IDE locks
    const sb = sandbox();
    const now = Date.now();
    sb.tx('ancient', [U(now - 30 * 3600 * S, 'x'), AT(now - 30 * 3600 * S + 5 * S, 'y')]);
    sb.tx('live', [U(now - 20 * 3600 * S, 'still open'), AT(now - 20 * 3600 * S + 5 * S, 'ok')]);
    fs.mkdirSync(path.join(sb.claudeDir, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(sb.claudeDir, 'sessions', process.pid + '.json'), JSON.stringify({ pid: process.pid, sessionId: 'live', cwd: 'C:\\work\\alpha', startedAt: now, kind: 'interactive', entrypoint: 'claude-vscode' }));
    fs.mkdirSync(path.join(sb.claudeDir, 'ide'), { recursive: true });
    fs.writeFileSync(path.join(sb.claudeDir, 'ide', '51234.lock'), JSON.stringify({ pid: process.pid, workspaceFolders: ['c:\\work\\alpha'], ideName: 'Visual Studio Code', transport: 'ws', authToken: 'SECRET' }));
    let list = await sb.snap(now);
    ok(!list.some((s) => s.id === 'ancient'), 'sessions older than the window are not listed');
    // 'live' is 20h old (outside the 12h window) but the registry says its process is running
    list = await sb.snap(now + S);
    const live = list.find((s) => s.id === 'live');
    ok(live && live.live, 'a registry-live session is listed however old it is');
    eq(live && live.ideFolder, 'c:\\work\\alpha', 'session is matched to the open IDE workspace');
    eq(live && live.entrypoint, 'claude-vscode', 'entrypoint comes from the registry');
    ok(!JSON.stringify(sb.engine.diagnostics(now)).includes('SECRET'), 'IDE auth token is never retained');
    // process exits: registry entry disappears
    fs.unlinkSync(path.join(sb.claudeDir, 'sessions', process.pid + '.json'));
    sb.engine.t.reg = 0;
    list = await sb.snap(now + 20 * S);
    ok(!list.some((s) => s.id === 'live'), 'session disappears once its process is gone');
  }
  {
    // closed-window rule: finished sessions outside any open IDE workspace hide after the grace period
    const sb = sandbox();
    const now = Date.now();
    fs.mkdirSync(path.join(sb.claudeDir, 'ide'), { recursive: true });
    fs.writeFileSync(path.join(sb.claudeDir, 'ide', '50000.lock'), JSON.stringify({ pid: process.pid, workspaceFolders: ['C:\\work\\alpha'], ideName: 'Visual Studio Code' }));
    sb.tx('in-ide', [U(now - 40 * M, 'a'), AT(now - 40 * M + 5 * S, 'b')]);
    sb.tx('closed', [U(now - 40 * M, 'a'), AT(now - 40 * M + 5 * S, 'b')], { project: 'C--work-beta', cwd: 'C:\\work\\beta' });
    sb.tx('closed-busy', [U(now - 40 * M, 'a'), TU(now - 40 * M + 5 * S, 'q', 'AskUserQuestion', { questions: [{ question: 'Still there?' }] })], { project: 'C--work-beta', cwd: 'C:\\work\\beta' });
    const list = await sb.snap(now);
    ok(list.some((s) => s.id === 'in-ide'), 'finished session in an open workspace stays listed');
    ok(!list.some((s) => s.id === 'closed'), 'finished session whose window is closed is hidden after the grace period');
    ok(list.some((s) => s.id === 'closed-busy' && s.state === 'question'), 'a blocked session is never hidden by the closed-window rule');
  }
  {
    // sidechain + meta + local-command entries are ignored for state
    const sb = sandbox();
    const t = BASE;
    sb.tx('side', [
      U(t, 'Real prompt'),
      AT(t + 3 * S, 'Real answer.'),
      Object.assign(U(t + 5 * S, 'subagent prompt'), { isSidechain: true }),
      Object.assign(U(t + 6 * S, 'meta caveat'), { isMeta: true }),
      U(t + 7 * S, '<local-command-stdout>Set model to opus</local-command-stdout>'),
      { _ts: t + 8 * S, type: 'system', subtype: 'turn_duration', durationMs: 3000 },
      { _ts: t + 9 * S, type: 'custom-title', customTitle: 'Checkout flow' },
    ]);
    const r = await sb.one('side', t + 60 * S);
    eq([r.state, r.title, r.detail], ['done', 'Checkout flow', 'Real answer.'], 'sidechain/meta/local entries do not disturb state; custom title wins');
    // parked copies of old transcripts and old-style subagent files are not sessions
    const pdir = path.dirname(sb.tfile('side'));
    for (const name of ['side.orphaned-20261127-ab12.jsonl', 'side.jsonl.superseded-20261127', 'agent-a1b2c3.jsonl']) {
      fs.writeFileSync(path.join(pdir, name), JSON.stringify({ type: 'user', sessionId: 'x', cwd: 'C:\\work\\alpha', timestamp: iso(t + 50 * S), message: { role: 'user', content: 'ghost' } }) + '\n');
    }
    const list = await sb.snap(t + 61 * S);
    eq(list.map((s) => s.id), ['side'], 'orphaned / superseded / agent transcript files are ignored');
  }

  {
    // file watcher picks up a transcript created after start-up, without a full rescan
    const sb = sandbox();
    const now = Date.now();
    sb.engine.startWatch();
    ok(sb.engine.watching, 'watcher starts');
    await new Promise((r) => setTimeout(r, 150));
    sb.tx('fresh', [U(now - 2 * S, 'brand new session')]);
    await new Promise((r) => setTimeout(r, 400));
    sb.engine.drainDirty(now);
    sb.engine.update(now);
    const list = sb.engine.list(now);
    ok(list.some((s) => s.id === 'fresh' && s.state === 'working'), 'watcher: new transcript appears without a directory scan');
    sb.engine.stopWatch();
  }

  // ---------- hook script ----------
  {
    const rdir = path.join(ROOT, 'hooktest', '.claude-radar');
    const env = Object.assign({}, process.env, { CLAUDE_RADAR_DIR: rdir });
    const hook = path.join(__dirname, '..', 'hook', 'hook.js');
    const payload = { session_id: 'abc-123', transcript_path: 'C:\\x\\abc-123.jsonl', cwd: 'C:\\x', permission_mode: 'default', hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }], big: 'y'.repeat(5000) } };
    let p = spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), env });
    eq([p.status, String(p.stdout), String(p.stderr)], [0, '', ''], 'hook exits 0 and prints nothing');
    const lines = fs.readFileSync(path.join(rdir, 'events', 'abc-123.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    eq(lines.length, 1, 'hook appended one event');
    eq(lines[0].tool_input.questions[0].question, 'Pick one', 'hook keeps the question text');
    ok(lines[0].tool_input.big.length <= 1201, 'hook trims long strings');
    ok(typeof lines[0].ts === 'number' && Math.abs(lines[0].ts - Date.now()) < 5000, 'hook stamps the event time');
    p = spawnSync(process.execPath, [hook], { input: 'not json', env });
    eq([p.status, String(p.stdout)], [0, ''], 'hook swallows bad input');
    p = spawnSync(process.execPath, [hook], { input: JSON.stringify({ session_id: '../../evil', hook_event_name: 'Stop' }), env });
    ok(fs.existsSync(path.join(rdir, 'events', 'evil.jsonl')), 'hook sanitises the session id into a safe file name');
    const huge = { session_id: 'big', hook_event_name: 'Stop', last_assistant_message: 'z'.repeat(300) };
    for (let i = 0; i < 24; i++) huge['f' + i] = 'q'.repeat(1200);
    p = spawnSync(process.execPath, [hook], { input: JSON.stringify(huge), env });
    const bigLine = fs.readFileSync(path.join(rdir, 'events', 'big.jsonl'), 'utf8').trim();
    ok(bigLine.length < 2000 && JSON.parse(bigLine).hook_event_name === 'Stop', 'oversized events are slimmed, not dropped');
    // end to end: a hook-written event drives the engine
    const sb = sandbox();
    const env2 = Object.assign({}, process.env, { CLAUDE_RADAR_DIR: sb.radarDir });
    const tfile = sb.tx('e2e', [U(Date.now() - 5000, 'hello')]);
    spawnSync(process.execPath, [hook], { input: JSON.stringify({ session_id: 'e2e', transcript_path: tfile, cwd: 'C:\\work\\alpha', hook_event_name: 'UserPromptSubmit', prompt: 'hello' }), env: env2 });
    spawnSync(process.execPath, [hook], { input: JSON.stringify({ session_id: 'e2e', transcript_path: tfile, cwd: 'C:\\work\\alpha', hook_event_name: 'Stop', last_assistant_message: 'Hi there.', background_tasks: [1, 2, 3, 4, 5, 6, 7] }), env: env2 });
    const r = await sb.one('e2e', Date.now() + 1000);
    eq([r.state, r.detail, r.bg], ['done', 'Hi there.', 7], 'hook.js output is understood by the engine (incl. background task count)');
  }

  // ---------- several prompts at once, closed prompts ----------
  {
    const sb = sandbox();
    const t = BASE;
    sb.tx('multi', [U(t, 'Go'), TU(t + 2 * S, 'b1', 'Bash', { command: 'npm run a' }), TU(t + 2 * S, 'b2', 'Bash', { command: 'npm run b' })], { version: '2.1.100' });
    sb.ev('multi', [E(t + 500, 'UserPromptSubmit', { prompt: 'Go' }),
      E(t + 3 * S, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm run a' } }),
      E(t + 3 * S + 50, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm run b' } }),
      E(t + 9 * S, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })]);
    let r = await sb.one('multi', t + 10 * S);
    eq([r.state, r.detail], ['permission', 'Bash \u00b7 npm run a'], 'two prompts: the older one is shown first');
    eq(sb.engine.sessions.get('multi').lastUnresolved.length, 2, 'two prompts: both are tracked');
    sb.tx('multi', [TR(t + 20 * S, 'b1')], { version: '2.1.100' });
    r = await sb.one('multi', t + 21 * S);
    eq([r.state, r.detail], ['permission', 'Bash \u00b7 npm run b'], 'two prompts: one tool finishing leaves the other prompt up');
    sb.tx('multi', [TR(t + 30 * S, 'b2')], { version: '2.1.100' });
    r = await sb.one('multi', t + 31 * S);
    eq(r.state, 'working', 'two prompts: both answered -> working');

    sb.tx('closed', [U(t, 'Go'), TU(t + 2 * S, 'c1', 'Bash', { command: 'npm run long' })], { version: '2.1.100' });
    sb.ev('closed', [E(t + 500, 'UserPromptSubmit', { prompt: 'Go' }), E(t + 3 * S, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm run long' } }),
      E(t + 9 * S, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })]);
    r = await sb.one('closed', t + 40 * S);
    eq(r.state, 'permission', 'confirmed prompt is red');
    sb.ev('closed', [E(t + 41 * S, 'RadarPromptClosed', { request_ts: t + 3 * S, tool_name: 'Bash' })]);
    r = await sb.one('closed', t + 42 * S);
    eq([r.state, r.detail], ['working', 'Bash \u00b7 npm run long'], 'hook dropped by Claude Code -> prompt cleared at once, even though the command is still running');
    sb.ev('closed', [E(t + 47 * S, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })]);
    r = await sb.one('closed', t + 48 * S);
    eq([r.state, r.detail], ['permission', 'Bash \u00b7 npm run long'], 'a notification after a close re-opens the prompt with its details');
    sb.ev('closed', [E(t + 50 * S, 'RadarDecision', { request_ts: t + 3 * S, tool_name: 'Bash', behavior: 'allow' })]);
    r = await sb.one('closed', t + 51 * S);
    eq(r.state, 'working', 'your decision in the widget clears the prompt');
    sb.ev('closed', [E(t + 53 * S, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })]);
    r = await sb.one('closed', t + 54 * S);
    eq(r.state, 'permission', 'a decision that did not land (prompt still reported waiting) shows the prompt again');
    sb.tx('closed', [TR(t + 60 * S, 'c1')], { version: '2.1.100' });
    // row numbers
    const list = await sb.snap(t + 61 * S);
    eq(list.map((x) => x.n), [1, 2], 'rows are numbered in display order');
  }

  // ---------- one prompt after another in the same turn ----------
  {
    const sb = sandbox();
    const t = BASE;
    // first Bash prompt: answered in the editor after the notification, tool finishes
    sb.tx('seq', [U(t, 'Build and publish'), TU(t + 2 * S, 's1', 'Bash', { command: 'npm run build' })], { version: '2.1.300' });
    sb.ev('seq', [E(t + 500, 'UserPromptSubmit', { prompt: 'Build and publish' }), E(t + 3 * S, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm run build' } }),
      E(t + 9 * S, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })]);
    let r = await sb.one('seq', t + 10 * S);
    eq([r.state, r.detail], ['permission', 'Bash \u00b7 npm run build'], 'first prompt of the turn is shown');
    sb.tx('seq', [TR(t + 20 * S, 's1')], { version: '2.1.300' });
    r = await sb.one('seq', t + 21 * S);
    eq(r.state, 'working', 'answered in the editor -> working');
    // second Bash prompt in the same turn: the first one must not come back in its place
    sb.tx('seq', [TU(t + 30 * S, 's2', 'Bash', { command: 'npm publish' })], { version: '2.1.300' });
    sb.ev('seq', [E(t + 31 * S, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'npm publish' } })]);
    r = await sb.one('seq', t + 32 * S);
    eq([r.state, r.detail, r.since], ['permission', 'Bash \u00b7 npm publish', t + 31 * S], 'second prompt of the same tool shows its own command, not the first one');
    eq(sb.engine.sessions.get('seq').lastUnresolved, [t + 31 * S], 'only the second prompt counts as open');
    sb.tx('seq', [TR(t + 40 * S, 's2'), TU(t + 50 * S, 's3', 'Bash', { command: 'git push' })], { version: '2.1.300' });
    sb.ev('seq', [E(t + 51 * S, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'git push' } })]);
    r = await sb.one('seq', t + 52 * S);
    eq([r.state, r.detail], ['permission', 'Bash \u00b7 git push'], 'and a third one likewise');
    // the prompt arrives before the transcript has its tool call: still shown, nothing stolen
    sb.tx('lag', [U(t, 'Go'), TU(t + 2 * S, 'l1', 'Bash', { command: 'first' }), TR(t + 5 * S, 'l1')], { version: '2.1.100' });
    sb.ev('lag', [E(t + 500, 'UserPromptSubmit', { prompt: 'Go' }), E(t + 3 * S, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'first' } }),
      E(t + 12 * S, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'second' } })]);
    r = await sb.one('lag', t + 13 * S);
    eq([r.state, r.detail], ['permission', 'Bash \u00b7 second'], 'prompt logged before its tool call reaches the transcript is still the one shown');
    // settled prompts are dropped from memory after two minutes; the one still open stays
    sb.ev('seq', [E(t + 57 * S, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })]);
    r = await sb.one('seq', t + 52 * S + 3 * M);
    eq([r.state, r.detail], ['permission', 'Bash \u00b7 git push'], 'the open prompt is still shown minutes later');
    eq(sb.engine.sessions.get('seq').hook.pendings.map((p) => p.summary), ['git push'], 'settled prompts are pruned');
  }

  // ---------- escalation ----------
  {
    const sb = sandbox();
    const now = Date.now();
    const mk = (id, minsAgo, extra) => {
      const t = now - minsAgo * M;
      sb.tx(id, [U(t - 30 * S, 'Go ' + id), TU(t - 2 * S, 'x', 'Bash', { command: 'deploy ' + id })], { version: '2.1.100' });
      sb.ev(id, [E(t - 30 * S + 300, 'UserPromptSubmit', { prompt: 'Go ' + id }), E(t, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'deploy ' + id } }),
        E(t + 6 * S, 'Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission to use Bash' })].concat(extra || []));
    };
    mk('fresh', 1);
    mk('five', 6);
    mk('long', 16);
    sb.tx('turn', [U(now - 40 * M, 'x'), AT(now - 39 * M, 'done')]);
    sb.ev('turn', [E(now - 40 * M + 300, 'UserPromptSubmit', { prompt: 'x' }), E(now - 39 * M, 'Stop', { last_assistant_message: 'done' })]);
    let list = await sb.snap(now);
    const lv = (id) => list.find((x) => x.id === id).level;
    eq([lv('fresh'), lv('five'), lv('long'), lv('turn')], [0, 1, 2, 0], 'escalation level: under 5 min = 0, 5 min = 1, 15 min = 2, and only for blocked rows');
    sb.engine.cfg.escalateAfterMinutes = 0;
    list = await sb.snap(now);
    eq(list.map((x) => x.level), [0, 0, 0, 0], 'escalation can be switched off');
    sb.engine.cfg.escalateAfterMinutes = 5;

    const { Escalator } = require('../lib/escalation');
    const row = (id, sinceMinsAgo, level, t0, state) => ({ id, project: id, group: 'blocked', state: state || 'permission', since: t0 - sinceMinsAgo * M, level, detail: 'Bash \u00b7 deploy' });
    let T = 1000000000000;
    let e = new Escalator({ repeatMinutes: 30 });
    eq(e.step([row('a', 0, 0, T)], { now: T, widgetVisible: true, notify: true }), null, 'new blocked row while the widget is visible: no notification');
    let n = e.step([row('a', 5, 1, T + 5 * M)], { now: T + 5 * M, widgetVisible: true, notify: true });
    eq([n && n.title, n && n.body, n && n.targetId], ['Claude Radar: a needs you (waiting 5m)', 'Approve: Bash \u00b7 deploy', 'a'], 'crossing 5 minutes notifies, naming the session and what it wants');
    eq(e.step([row('a', 6, 1, T + 6 * M)], { now: T + 6 * M, widgetVisible: true, notify: true }), null, 'no repeat a minute later');
    n = e.step([row('a', 15, 2, T + 15 * M)], { now: T + 15 * M, widgetVisible: true, notify: true });
    ok(n && /waiting 15m/.test(n.title), 'crossing 15 minutes notifies again');
    eq(e.step([row('a', 40, 2, T + 40 * M)], { now: T + 40 * M, widgetVisible: true, notify: true }), null, 'no reminder before the repeat interval');
    n = e.step([row('a', 46, 2, T + 46 * M)], { now: T + 46 * M, widgetVisible: true, notify: true });
    ok(n && /waiting 46m/.test(n.title), 'reminder after the repeat interval');
    eq(e.step([], { now: T + 47 * M, widgetVisible: true, notify: true }), null, 'nothing blocked: nothing to say');
    eq(e.records.size, 0, 'records of resolved prompts are dropped');

    e = new Escalator({ repeatMinutes: 30 });
    n = e.step([row('h', 0, 0, T)], { now: T, widgetVisible: false, notify: true });
    eq(n && n.title, 'Claude Radar: h needs you', 'new blocked row while the widget is hidden: notify right away');
    eq(e.step([row('h', 0, 0, T), row('i', 0, 0, T + 5 * S, 'question')], { now: T + 5 * S, widgetVisible: false, notify: true }), null, 'a second one within 20s is held back');
    n = e.step([row('h', 0, 0, T), row('i', 0, 0, T + 5 * S, 'question')], { now: T + 25 * S, widgetVisible: false, notify: true });
    eq([n && n.title, n && n.body], ['Claude Radar: 2 sessions are blocked on you', 'h: Approve\ni: Question'], 'and then shown as one summary');

    e = new Escalator({ repeatMinutes: 30 });
    const many = [row('p1', 20, 2, T), row('p2', 7, 1, T), row('p3', 1, 0, T), row('p4', 30, 2, T, 'error'), row('p5', 2, 0, T, 'plan')];
    n = e.step(many, { now: T, widgetVisible: true, notify: true });
    eq([n.title, n.body, n.targetId], ['Claude Radar: 5 sessions are blocked on you', 'p4: Error \u00b7 30m\np1: Approve \u00b7 20m\np2: Approve \u00b7 7m\nand 2 more', 'p1'], 'several long waits at start-up: one summary, longest first, opens the top row');
    ok(n.title.length <= 63 && n.body.length <= 255, 'notification text fits the Windows limits');

    e = new Escalator({ repeatMinutes: 0 });
    eq(e.step([row('q', 6, 1, T)], { now: T, widgetVisible: false, notify: false }), null, 'notifications off: nothing is shown');
    eq(e.step([row('q', 7, 1, T + M)], { now: T + M, widgetVisible: false, notify: true }), null, 'turning them on later does not replay a backlog');
    n = e.step([row('q', 15, 2, T + 9 * M)], { now: T + 9 * M, widgetVisible: false, notify: true });
    ok(n && /waiting 15m/.test(n.title), 'but the next level still notifies');
    // answered and blocked again later = a new wait, not a continuation
    e = new Escalator({ repeatMinutes: 30 });
    e.step([row('r', 6, 1, T)], { now: T, widgetVisible: true, notify: true });
    e.step([], { now: T + M, widgetVisible: true, notify: true });
    eq(e.step([row('r', 0, 0, T + 2 * M)], { now: T + 2 * M, widgetVisible: true, notify: true }), null, 'a fresh prompt in the same session starts from zero');
  }

  // ---------- hook <-> widget broker (real hook processes over a real pipe) ----------
  {
    const { Broker } = require('../lib/broker');
    const hook = path.join(__dirname, '..', 'hook', 'hook.js');
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms) => {
      const t0 = Date.now();
      while (Date.now() - t0 < (ms || 4000)) {
        if (fn()) return true;
        await sleep(20);
      }
      return false;
    };
    const sb = sandbox();
    const seen = [];
    const broker = new Broker({ radarDir: sb.radarDir, policy: (q) => q.tool !== 'NoButtonsTool', onEvent: (type, q) => { seen.push(type + ':' + q.tool); sb.engine.onBrokerEvent(type, q); } });
    sb.engine.broker = broker;
    await new Promise((res, rej) => broker.start((e) => (e ? rej(e) : res())));
    const bj = JSON.parse(fs.readFileSync(path.join(sb.radarDir, 'broker.json'), 'utf8'));
    ok(bj.pipe && bj.token.length >= 32 && bj.pid === process.pid, 'broker publishes its pipe and token');
    const env = Object.assign({}, process.env, { CLAUDE_RADAR_DIR: sb.radarDir, CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' });
    const run = (payload, extraEnv, viaShell) => {
      const full = Object.assign({ cwd: 'C:\\work\\alpha', permission_mode: 'default', hook_event_name: 'PermissionRequest' }, payload);
      const c = viaShell
        ? spawn('sh', ['-c', '"$0" "$1"; true', process.execPath, hook], { env: Object.assign({}, env, extraEnv || {}) })
        : spawn(process.execPath, [hook], { env: Object.assign({}, env, extraEnv || {}) });
      let out = '';
      c.stdout.on('data', (d) => { out += d; });
      c.stdin.end(JSON.stringify(full));
      const done = new Promise((r) => c.on('exit', (code) => r({ code, out })));
      return { c, done };
    };
    const ALLOW = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };

    // approve
    const tfile = sb.tx('br1', [U(Date.now() - 4000, 'Deploy'), TU(Date.now() - 2000, 'd1', 'Bash', { command: 'npm run deploy' })]);
    let h1 = run({ session_id: 'br1', transcript_path: tfile, tool_name: 'Bash', tool_input: { command: 'npm run deploy' } });
    ok(await waitFor(() => broker.all().length === 1), 'hook connects and waits');
    let q = broker.all()[0];
    eq([q.sid, q.tool, q.input.command, q.entrypoint], ['br1', 'Bash', 'npm run deploy', 'claude-vscode'], 'request carries the session, tool, exact input and host');
    let snap = sb.engine.tick(Date.now());
    let row = snap.sessions.find((x) => x.id === 'br1');
    eq([row.state, row.req && row.req.text, row.req && row.req.canApprove], ['permission', 'npm run deploy', true], 'the row offers Approve / Deny with the exact command');
    ok(row.req.armedAt > q.recvTs, 'buttons are armed after a short delay');
    ok(broker.decide(q.id, 'allow'), 'decide() accepts a waiting request');
    let res = await h1.done;
    eq([res.code, JSON.parse(res.out)], [0, ALLOW], 'Approve -> hook prints the allow decision');
    eq(broker.decide(q.id, 'allow'), false, 'a request cannot be decided twice');
    row = sb.engine.tick(Date.now()).sessions.find((x) => x.id === 'br1');
    eq([row.state, row.req], ['working', null], 'after Approve the row goes back to working');

    // deny
    const tfile2 = sb.tx('br2', [U(Date.now() - 4000, 'Clean'), TU(Date.now() - 2000, 'd1', 'Bash', { command: 'rm -rf build' })]);
    let h2 = run({ session_id: 'br2', transcript_path: tfile2, tool_name: 'Bash', tool_input: { command: 'rm -rf build' } });
    await waitFor(() => broker.all().length === 1);
    broker.decide(broker.all()[0].id, 'deny');
    res = await h2.done;
    const d = JSON.parse(res.out).hookSpecificOutput.decision;
    eq([d.behavior, d.interrupt, /Stop here and wait/.test(d.message)], ['deny', undefined, true], 'Deny -> hook prints a plain deny that tells Claude to stop (never an interrupt)');

    // policy says no buttons / questions never wait / widget told it to pass
    res = await run({ session_id: 'br3', tool_name: 'NoButtonsTool', tool_input: {} }).done;
    eq([res.code, res.out], [0, ''], 'policy "no buttons" -> hook returns at once with no decision');
    const t0 = Date.now();
    res = await run({ session_id: 'br3', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'x?' }] } }).done;
    ok(res.out === '' && Date.now() - t0 < 2500 && broker.all().length === 0, 'questions are logged but never wait on the widget');
    let h4 = run({ session_id: 'br4', tool_name: 'Bash', tool_input: { command: 'ls' } });
    await waitFor(() => broker.all().length === 1);
    broker.pass(broker.all()[0].id);
    res = await h4.done;
    eq([res.code, res.out], [0, ''], 'pass -> hook exits with no decision');

    // hook killed by Claude Code (you answered in the editor) -> "closed"
    seen.length = 0;
    const tfile5 = sb.tx('br5', [U(Date.now() - 4000, 'Build'), TU(Date.now() - 2000, 'k1', 'Bash', { command: 'npm run build' })], { version: '2.1.100' });
    let h5 = run({ session_id: 'br5', transcript_path: tfile5, tool_name: 'Bash', tool_input: { command: 'npm run build' } });
    await waitFor(() => broker.all().length === 1);
    eq(sb.engine.tick(Date.now()).sessions.find((x) => x.id === 'br5').state, 'permission', 'waiting prompt is red');
    h5.c.kill('SIGKILL');
    ok(await waitFor(() => seen.includes('closed:Bash')), 'a killed hook is reported as closed');
    row = sb.engine.tick(Date.now()).sessions.find((x) => x.id === 'br5');
    eq([row.state, row.req], ['working', null], 'closed prompt clears immediately although the tool is still running');

    // launcher (shell) killed, hook orphaned -> hook notices and exits -> "closed"
    seen.length = 0;
    let h6 = run({ session_id: 'br6', tool_name: 'Bash', tool_input: { command: 'sleep 1' } }, null, true);
    await waitFor(() => broker.all().length === 1);
    h6.c.kill('SIGKILL');
    ok(await waitFor(() => seen.includes('closed:Bash'), 5000), 'an orphaned hook stops waiting by itself');

    // hook reaches its own time limit: prompt stays, buttons go
    seen.length = 0;
    const tfile7 = sb.tx('br7', [U(Date.now() - 4000, 'Wait'), TU(Date.now() - 2000, 'w1', 'Bash', { command: 'make all' })], { version: '2.1.100' });
    res = await run({ session_id: 'br7', transcript_path: tfile7, tool_name: 'Bash', tool_input: { command: 'make all' } }, { RADAR_WAIT_MS: '400' }).done;
    eq([res.code, res.out], [0, ''], 'hook time limit -> no decision');
    ok(seen.includes('expired:Bash') && !seen.includes('closed:Bash'), 'time limit is reported as expired, not closed');
    row = sb.engine.tick(Date.now()).sessions.find((x) => x.id === 'br7');
    eq([row.state, row.req], ['permission', null], 'after the time limit the row stays red, without buttons');

    // answered in the editor within seconds, hook left running: the widget tells it to stop
    const tfile8 = sb.tx('br8', [U(Date.now() - 4000, 'Quick'), TU(Date.now() - 2000, 'q1', 'Bash', { command: 'npm run slow' })], { version: '2.1.300' });
    let h8 = run({ session_id: 'br8', transcript_path: tfile8, tool_name: 'Bash', tool_input: { command: 'npm run slow' } });
    await waitFor(() => broker.all().some((x) => x.sid === 'br8'));
    sb.engine.tick(Date.now());
    row = sb.engine.tick(Date.now() + 13000).sessions.find((x) => x.id === 'br8');
    eq(row.state, 'working', 'no notification after 12s -> treated as answered');
    res = await h8.done;
    eq([res.code, res.out], [0, ''], 'the leftover hook is told to stop waiting');

    // two prompts in one session: answer them one after the other
    const tfile9 = sb.tx('br9', [U(Date.now() - 4000, 'Two'), TU(Date.now() - 2000, 'p1', 'Bash', { command: 'echo one' }), TU(Date.now() - 2000, 'p2', 'Bash', { command: 'echo two' })], { version: '2.1.100' });
    let h9a = run({ session_id: 'br9', transcript_path: tfile9, tool_name: 'Bash', tool_input: { command: 'echo one' } });
    await waitFor(() => broker.all().filter((x) => x.sid === 'br9').length === 1);
    await sleep(15);
    let h9b = run({ session_id: 'br9', transcript_path: tfile9, tool_name: 'Bash', tool_input: { command: 'echo two' } });
    await waitFor(() => broker.all().filter((x) => x.sid === 'br9').length === 2);
    row = sb.engine.tick(Date.now()).sessions.find((x) => x.id === 'br9');
    eq([row.req.text, row.req.more], ['echo one', 1], 'two prompts: the first is offered, with "1 more"');
    broker.decide(row.req.id, 'allow');
    await h9a.done;
    row = sb.engine.tick(Date.now()).sessions.find((x) => x.id === 'br9');
    eq([row.req && row.req.text, row.req && row.req.more], ['echo two', 0], 'two prompts: then the second');
    broker.decide(row.req.id, 'deny');
    res = await h9b.done;
    eq(JSON.parse(res.out).hookSpecificOutput.decision.behavior, 'deny', 'each decision goes to its own request');

    // a command too long to show cannot be approved from the widget
    const longCmd = 'echo ' + 'x'.repeat(7000);
    const tfile10 = sb.tx('br10', [U(Date.now() - 4000, 'Long'), TU(Date.now() - 2000, 'l1', 'Bash', { command: longCmd })], { version: '2.1.100' });
    let h10 = run({ session_id: 'br10', transcript_path: tfile10, tool_name: 'Bash', tool_input: { command: longCmd } });
    await waitFor(() => broker.all().some((x) => x.sid === 'br10'));
    row = sb.engine.tick(Date.now()).sessions.find((x) => x.id === 'br10');
    eq([row.req.canApprove, /Too long/.test(row.req.note)], [false, true], 'over-long command: Approve is disabled');

    // widget quits while a hook waits -> hook gives up, broker.json removed
    broker.stop();
    res = await h10.done;
    eq([res.code, res.out], [0, ''], 'widget quitting -> waiting hook exits with no decision');
    ok(!fs.existsSync(path.join(sb.radarDir, 'broker.json')), 'broker.json is removed on stop');
    const t1 = Date.now();
    res = await run({ session_id: 'br11', tool_name: 'Bash', tool_input: { command: 'ls' } }).done;
    ok(res.out === '' && Date.now() - t1 < 2500, 'no widget -> hook returns immediately');

    // a server that does not know the token cannot make the hook approve anything
    const net = require('net');
    const fakeDir = path.join(ROOT, 'fake', '.claude-radar');
    fs.mkdirSync(fakeDir, { recursive: true });
    const fakePipe = process.platform === 'win32' ? '\\\\.\\pipe\\radar-fake-' + process.pid : path.join(fakeDir, 'fake.sock');
    let forgedSent = false;
    const fake = net.createServer((sock) => {
      sock.setEncoding('utf8');
      sock.on('data', (chunk) => {
        const m = JSON.parse(chunk.split('\n')[0]);
        sock.write(JSON.stringify({ type: 'decision', id: m.id, token: 'not-the-token-not-the-token', behavior: 'allow' }) + '\n');
        sock.write(JSON.stringify({ type: 'decision', id: m.id, behavior: 'allow' }) + '\n');
        forgedSent = true;
        setTimeout(() => sock.write(JSON.stringify({ type: 'pass', id: m.id }) + '\n'), 300);
      });
    });
    await new Promise((r) => fake.listen(fakePipe, r));
    fs.writeFileSync(path.join(fakeDir, 'broker.json'), JSON.stringify({ pipe: fakePipe, token: 'the-real-token-the-real-token-1234' }));
    res = await run({ session_id: 'br12', tool_name: 'Bash', tool_input: { command: 'ls' } }, { CLAUDE_RADAR_DIR: fakeDir }).done;
    eq([forgedSent, res.code, res.out], [true, 0, ''], 'decisions without the right token are ignored');
    fake.close();
    // stale broker.json (widget crashed): connect fails, hook returns
    fs.writeFileSync(path.join(fakeDir, 'broker.json'), JSON.stringify({ pipe: fakePipe + '-gone', token: 'the-real-token-the-real-token-1234' }));
    res = await run({ session_id: 'br13', tool_name: 'Bash', tool_input: { command: 'ls' } }, { CLAUDE_RADAR_DIR: fakeDir }).done;
    eq([res.code, res.out], [0, ''], 'stale broker.json -> hook returns with no decision');
  }

  // ---------- settings merge ----------
  {
    const home = path.join(ROOT, 'cfg');
    const cdir = path.join(home, '.claude');
    const rdir = path.join(home, '.claude-radar');
    fs.mkdirSync(cdir, { recursive: true });
    process.env.CLAUDE_CONFIG_DIR = cdir;
    process.env.CLAUDE_RADAR_DIR = rdir;
    const hc = require('../lib/hooks-config');
    const file = path.join(cdir, 'settings.json');
    const original = {
      permissions: { allow: ['Bash(npm test)'] },
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }],
        PostToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'prettier --write' }] }],
      },
      model: 'opus',
    };
    fs.writeFileSync(file, JSON.stringify(original, null, 2));
    eq(hc.status().installed, false, 'status: not installed at first');
    let r = hc.install({ hookSource: path.join(__dirname, '..', 'hook', 'hook.js'), nodePath: 'C:\\Program Files\\nodejs\\node.exe' });
    ok(r.changed && r.backupFile && fs.existsSync(r.backupFile), 'install writes a backup of the previous settings');
    eq(JSON.parse(fs.readFileSync(r.backupFile, 'utf8')), original, 'backup is the untouched original');
    ok(/^node "/.test(r.command), 'node path with spaces falls back to bare "node"');
    let s = JSON.parse(fs.readFileSync(file, 'utf8'));
    eq(Object.keys(s), ['permissions', 'hooks', 'model'], 'other settings and key order are preserved');
    eq(s.hooks.Stop.length, 2, 'existing Stop hook is kept next to ours');
    eq(s.hooks.Stop[0].hooks[0].command, 'echo mine', 'existing hook untouched');
    eq(s.hooks.PostToolUse, original.hooks.PostToolUse, 'unrelated event untouched');
    eq([s.hooks.PermissionRequest[0].hooks[0].async, s.hooks.PermissionRequest[0].hooks[0].timeout], [undefined, 7200], 'PermissionRequest hook waits (not async) with a long timeout');
    eq(s.hooks.Stop[1].hooks[0].async, true, 'Stop hook is async');
    eq([hc.status().outdated, hc.status().scriptVersion], [false, 2], 'fresh install is current');
    // simulate a v1 install: async PermissionRequest
    const v1 = JSON.parse(fs.readFileSync(file, 'utf8'));
    v1.hooks.PermissionRequest[0].hooks[0].async = true;
    fs.writeFileSync(file, JSON.stringify(v1, null, 2));
    eq(hc.status().outdated, true, 'a v1 install (async PermissionRequest) is reported as outdated');
    r = hc.install({ hookSource: path.join(__dirname, '..', 'hook', 'hook.js'), nodePath: 'C:\\Program Files\\nodejs\\node.exe' });
    eq([r.changed, hc.status().outdated], [true, false], 're-install upgrades a v1 install');
    s = JSON.parse(fs.readFileSync(file, 'utf8'));
    eq(s.hooks.SessionEnd[0].hooks[0].async, undefined, 'SessionEnd hook is synchronous');
    ok(fs.existsSync(path.join(rdir, 'hook.js')), 'hook script copied to the stable location');
    eq(hc.status().installed, true, 'status: installed');
    r = hc.install({ hookSource: path.join(__dirname, '..', 'hook', 'hook.js'), nodePath: 'C:\\Program Files\\nodejs\\node.exe' });
    eq([r.changed, r.backupFile], [false, null], 'second install is a no-op');
    eq(JSON.parse(fs.readFileSync(file, 'utf8')).hooks.Stop.length, 2, 'no duplicate entries after re-install');
    r = hc.install({ nodePath: 'C:\\nvm4w\\nodejs\\node.exe' });
    ok(r.command.startsWith('C:/nvm4w/nodejs/node.exe "'), 'space-free node path is used verbatim (unquoted)');
    const un = hc.uninstall();
    eq(un.removed, 7, 'uninstall removes exactly our 7 entries');
    s = JSON.parse(fs.readFileSync(file, 'utf8'));
    eq(s, original, 'uninstall restores the original settings exactly');
    eq(hc.uninstall().removed, 0, 'second uninstall is a no-op');
    // missing file
    fs.unlinkSync(file);
    r = hc.install({});
    eq(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).hooks).length, 7, 'install creates settings.json when missing');
    // broken JSON: refuse to touch
    fs.writeFileSync(file, '{ "hooks": { oops ');
    let threw = false;
    try { hc.install({}); } catch (e) { threw = true; }
    ok(threw, 'invalid settings.json makes install throw');
    eq(fs.readFileSync(file, 'utf8'), '{ "hooks": { oops ', 'invalid settings.json is left untouched');
    eq(hc.status().installed, false, 'status survives invalid JSON');
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_RADAR_DIR;
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failed) {
    for (const f of failures) console.log('  FAIL  ' + f);
    process.exitCode = 1;
  }
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
