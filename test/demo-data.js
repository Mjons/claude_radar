'use strict';
// Builds a throw-away sandbox with fake sessions in every state, for `npm run demo`.
// Nothing here touches the real ~/.claude folder.
const fs = require('fs');
const os = require('os');
const path = require('path');

function build() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-radar-demo-'));
  const claudeDir = path.join(root, '.claude');
  const radarDir = path.join(root, '.claude-radar');
  fs.mkdirSync(path.join(radarDir, 'events'), { recursive: true });
  const now = Date.now();
  const S = 1000;
  const M = 60 * S;
  const iso = (ms) => new Date(ms).toISOString();
  const ack = {};

  function session(id, project, opts) {
    const cwd = 'C:\\dev\\' + project;
    const pdir = path.join(claudeDir, 'projects', 'C--dev-' + project);
    fs.mkdirSync(pdir, { recursive: true });
    const tfile = path.join(pdir, id + '.jsonl');
    const base = { sessionId: id, cwd, version: '2.1.300', gitBranch: opts.branch || 'main' };
    const lines = opts.tx.map((e) => JSON.stringify(Object.assign({}, base, { timestamp: iso(e.ts), uuid: id + '-' + e.ts }, e.entry)));
    if (opts.title) lines.push(JSON.stringify({ type: 'custom-title', customTitle: opts.title, sessionId: id }));
    fs.writeFileSync(tfile, lines.join('\n') + '\n');
    const last = opts.tx[opts.tx.length - 1].ts;
    fs.utimesSync(tfile, last / 1000, last / 1000);
    const evs = (opts.ev || []).map((e) => JSON.stringify(Object.assign({ session_id: id, cwd, transcript_path: tfile, permission_mode: 'default' }, e)));
    if (evs.length) fs.writeFileSync(path.join(radarDir, 'events', id + '.jsonl'), evs.join('\n') + '\n');
  }
  const U = (ts, text) => ({ ts, entry: { type: 'user', message: { role: 'user', content: text } } });
  const A = (ts, text) => ({ ts, entry: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } } });
  const T = (ts, id, name, input) => ({ ts, entry: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } } });
  const E = (ts, name, f) => Object.assign({ ts, hook_event_name: name }, f || {});

  let t = now - 3 * M;
  session('demo-permission', 'storefront', {
    title: 'Ship the new checkout',
    tx: [U(t - 4 * M, 'Deploy the checkout changes to staging'), A(t - 10 * S, 'Build is green. Deploying to staging now.'), T(t - 2 * S, 'tu1', 'Bash', { command: 'npm run deploy:staging -- --env=staging --confirm' })],
    // the permission prompt itself is sent by a real hook process when the demo starts (see main.js)
    ev: [E(t - 4 * M + 300, 'UserPromptSubmit', { prompt: 'Deploy the checkout changes to staging' })],
  });

  t = now - 6 * M;
  session('demo-question', 'api-server', {
    title: 'Auth refactor',
    tx: [U(t - 2 * M, 'Refactor the auth middleware'), T(t - 2 * S, 'tu1', 'AskUserQuestion', { questions: [{ question: 'Should the new endpoint use JWT or session cookies?' }] })],
    ev: [E(t - 2 * M + 300, 'UserPromptSubmit', { prompt: 'Refactor the auth middleware' }), E(t, 'PermissionRequest', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Should the new endpoint use JWT or session cookies?' }] } })],
  });

  t = now - 70 * S;
  session('demo-plan', 'mobile-app', {
    title: 'Offline sync',
    tx: [U(t - 3 * M, 'Plan how to add offline sync'), T(t - 2 * S, 'tu1', 'ExitPlanMode', { plan: '1. Add a local queue...' })],
    ev: [E(t - 3 * M + 300, 'UserPromptSubmit', { prompt: 'Plan how to add offline sync', permission_mode: 'plan' }), E(t, 'PermissionRequest', { tool_name: 'ExitPlanMode', tool_input: { plan: '1. Add a local queue...' }, permission_mode: 'plan' })],
  });

  t = now - 2 * M;
  session('demo-error', 'data-pipeline', {
    title: 'Backfill October events',
    tx: [U(t - 5 * M, 'Backfill the October events table')],
    ev: [E(t - 5 * M + 300, 'UserPromptSubmit', { prompt: 'Backfill the October events table' }), E(t, 'StopFailure', { error_type: 'rate_limit' })],
  });

  t = now - 12 * M;
  session('demo-done', 'docs-site', {
    title: 'Quickstart rewrite',
    tx: [U(t - 6 * M, 'Rewrite the quickstart page'), A(t - 1 * S, 'Rewrote the quickstart and fixed the 4 broken links.')],
    ev: [E(t - 6 * M + 300, 'UserPromptSubmit', { prompt: 'Rewrite the quickstart page' }), E(t, 'Stop', { last_assistant_message: 'Rewrote the quickstart and fixed the 4 broken links.' })],
  });

  t = now - 25 * M;
  session('demo-done2', 'storefront', {
    title: 'Cart badge bug',
    branch: 'fix/cart-badge',
    tx: [U(t - 3 * M, 'The cart badge shows the wrong count'), A(t - 1 * S, 'Fixed: the badge was reading a stale selector. Tests pass.')],
    ev: [E(t - 3 * M + 300, 'UserPromptSubmit', { prompt: 'The cart badge shows the wrong count' }), E(t, 'Stop', { last_assistant_message: 'Fixed: the badge was reading a stale selector. Tests pass.' })],
  });

  t = now - 40 * S;
  session('demo-working', 'api-server', {
    title: 'Rate limiter tests',
    tx: [U(t, 'Add tests for the rate limiter'), A(t + 6 * S, 'Running the suite first.'), T(now - 12 * S, 'tu1', 'Bash', { command: 'npm test -- rate-limiter' })],
    ev: [E(t + 300, 'UserPromptSubmit', { prompt: 'Add tests for the rate limiter' })],
  });

  t = now - 95 * S;
  session('demo-working2', 'landing-page', {
    title: 'Hero section polish',
    tx: [U(t, 'Tighten up the hero section'), T(now - 5 * S, 'tu1', 'Grep', { pattern: 'HeroTitle' })],
    ev: [E(t + 300, 'UserPromptSubmit', { prompt: 'Tighten up the hero section' })],
  });

  t = now - 48 * M;
  session('demo-seen', 'infra', {
    title: 'Terraform drift',
    tx: [U(t - 4 * M, 'Check for terraform drift'), A(t - 1 * S, 'No drift detected in any of the 3 workspaces.')],
    ev: [E(t - 4 * M + 300, 'UserPromptSubmit', { prompt: 'Check for terraform drift' }), E(t, 'Stop', { last_assistant_message: 'No drift detected in any of the 3 workspaces.' })],
  });
  ack['demo-seen'] = now - 40 * M;

  const idle = [['demo-idle1', 'mobile-app', 'Push notification icons', 75], ['demo-idle2', 'docs-site', 'API reference sidebar', 130], ['demo-idle3', 'landing-page', 'Pricing table', 190], ['demo-idle4', 'infra', 'Rotate staging keys', 260]];
  for (const [id, project, title, mins] of idle) {
    t = now - mins * M;
    session(id, project, {
      title,
      tx: [U(t - 2 * M, title), A(t - 1 * S, 'Done.')],
      ev: [E(t - 2 * M + 300, 'UserPromptSubmit', { prompt: title }), E(t, 'Stop', { last_assistant_message: 'Done.' })],
    });
    if (mins < 120) ack[id] = now - (mins - 5) * M;
  }

  fs.writeFileSync(path.join(radarDir, 'ui-state.json'), JSON.stringify({ ack, dismiss: {} }));
  return { root, claudeDir, radarDir };
}

module.exports = { build };
