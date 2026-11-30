'use strict';
// Combines hook state + transcript state into the one state the widget shows for a session.
//
//   permission  Claude is blocked on an approve/deny prompt            (needs you, most urgent)
//   question    Claude asked you something / an MCP server wants input (needs you)
//   plan        A plan is waiting for review                            (needs you)
//   error       The turn died on an API error (rate limit, etc.)       (needs you)
//   done        Claude finished; it is your turn                        (your turn)
//   working     Claude is busy; nothing for you to do
//   idle        Open but nothing pending (or you already looked at it)
//   stalled     Looks mid-turn but nothing has moved for a long time
const { semverGte, toolLabel, fmtAge, EDIT_TOOLS } = require('./util');

const RANK = { permission: 0, question: 1, plan: 1, error: 2, done: 3, working: 4, idle: 5, stalled: 5 };
const GROUP = { permission: 'blocked', question: 'blocked', plan: 'blocked', error: 'blocked', done: 'turn', working: 'working', idle: 'idle', stalled: 'idle' };
const ASK_TOOLS = { AskUserQuestion: 'question', ExitPlanMode: 'plan' };
const NOTIFY_MIN_VERSION = '2.1.233'; // VS Code / SDK hosts fire permission_prompt notifications from here on

const DEFAULTS = {
  quickAnswerMs: 12000, // PermissionRequest with no notification after this long = you already answered
  askGraceMs: 2500, // ignore question/plan tool calls younger than this (avoid flicker)
  editInferMs: 20000, // an Edit/Write with no result for this long is waiting on approval
  doneQuietMs: 20000, // without hooks: assistant text + this much silence = turn finished
  stallOpenMs: 120 * 60 * 1000,
  stallMs: 20 * 60 * 1000,
  bashHintMs: 90 * 1000,
};

function activityKind(k) {
  return k === 'user_prompt' || k === 'tool_result' || k === 'assistant_text' || k === 'assistant_tool_use' || k === 'assistant_thinking';
}

function describeTool(t) {
  if (!t) return '';
  const label = toolLabel(t.name);
  return t.summary ? label + ' · ' + t.summary : label;
}
function toolFull(t) {
  if (!t) return '';
  return t.full || t.summary || '';
}

// State derived from the transcript alone (sessions without hook data, or where hooks missed a turn).
function fromTranscript(tx, now, fileMtime, o) {
  if (!tx || !tx.entries) return { state: 'idle', since: fileMtime || 0, detail: '', src: 'transcript' };
  const open = tx.openTools();
  const last = Math.max(tx.lastTs, fileMtime || 0);
  const quiet = now - last;
  const r = { state: 'idle', since: tx.lastTs, detail: '', src: 'transcript' };

  if (tx.lastKind === 'interrupted') {
    r.state = 'done';
    r.detail = 'Interrupted — waiting for you';
    return r;
  }
  if (tx.lastKind === 'api_error') {
    r.state = quiet > 20000 ? 'error' : 'working';
    r.detail = tx.apiError || 'API error';
    return r;
  }
  if (open.length) {
    const ask = open.find((t) => ASK_TOOLS[t.name] && now - t.ts > o.askGraceMs);
    if (ask) {
      r.state = ASK_TOOLS[ask.name];
      r.since = ask.ts;
      r.detail = ask.summary || (r.state === 'plan' ? 'Plan ready for review' : 'Claude has a question');
      r.full = toolFull(ask);
      return r;
    }
    const edit = open.find((t) => EDIT_TOOLS.has(t.name) && now - t.ts > o.editInferMs);
    if (edit) {
      r.state = 'permission';
      r.since = edit.ts;
      r.detail = describeTool(edit);
      r.full = toolFull(edit);
      r.inferred = true;
      return r;
    }
    const cur = open[open.length - 1];
    r.state = quiet > o.stallOpenMs ? 'stalled' : 'working';
    r.since = tx.lastPromptTs || cur.ts;
    r.detail = describeTool(cur);
    r.full = toolFull(cur);
    if (r.state === 'working' && now - cur.ts > o.bashHintMs && !/^(Agent|Task)$/.test(cur.name)) r.maybe = true;
    return r;
  }
  if (tx.lastKind === 'assistant_text') {
    const ended = (tx.turnEndTs && tx.turnEndTs >= tx.lastTs - 500) || tx.lastStop === 'end_turn';
    if (ended || quiet > o.doneQuietMs) {
      r.state = 'done';
      r.detail = tx.lastAssistantText || '';
      r.full = tx.lastAssistantFull || '';
    } else {
      r.state = 'working';
      r.since = tx.lastPromptTs || tx.lastTs;
      r.detail = 'Writing…';
    }
    return r;
  }
  if (activityKind(tx.lastKind)) {
    r.state = quiet > o.stallMs ? 'stalled' : 'working';
    r.since = tx.lastPromptTs || tx.lastTs;
    r.detail = 'Thinking…';
    return r;
  }
  return r;
}

// Which logged prompts are still waiting on you, oldest first.
//
// A prompt is logged a moment after its tool call is written to the transcript, so each prompt is
// paired with the newest still-open call of the same tool that is not newer than the prompt. A prompt
// whose call is no longer open was answered, as long as the transcript has moved past the prompt
// (otherwise the transcript simply has not caught up yet).
function unresolvedPendings(h, tx, open, now, o, s) {
  if (!h.pendings.length) return [];
  const txTs = tx ? tx.lastTs : 0;
  const notifyCapable = h.notifySeen || semverGte(tx && tx.version, NOTIFY_MIN_VERSION);
  const calls = open.map((t) => ({ name: t.name, ts: t.ts, taken: false })).sort((x, y) => y.ts - x.ts);
  const out = [];
  // Newest prompt first, so the newest prompt gets the newest open call.
  const list = h.pendings.slice().sort((x, y) => y.ts - x.ts);
  for (const p of list) {
    let resolved = false;
    if (tx && tx.lastKind === 'interrupted' && txTs > p.ts) resolved = true;
    if (!resolved && tx && !p.agentId) {
      if (!p.tool || p.fromNotice) {
        // no reliable tool name: it stands for as long as anything is still open
        if (txTs > p.ts + 300 && !calls.some((c) => !c.taken)) resolved = true;
      } else {
        const call = calls.find((c) => !c.taken && c.name === p.tool && c.ts <= p.ts + 1500);
        if (call) call.taken = true;
        else if (txTs > p.ts + 300) resolved = true;
      }
    }
    if (!resolved && p.agentId) {
      // asked from inside a subagent: its own transcript moving again means you answered...
      if (typeof s.subMtime === 'function' && s.subMtime(p.agentId) > p.ts + 1500) resolved = true;
      // ...and so does every subagent call in the main thread having returned
      if (tx && txTs > p.ts + 300 && !open.some((t) => t.name === 'Agent' || t.name === 'Task')) resolved = true;
    }
    if (!resolved && !p.confirmed && notifyCapable && now - p.ts > o.quickAnswerMs) resolved = true;
    if (!resolved) out.push(p);
  }
  return out.reverse();
}

// In auto / bypass modes a plain permission request is usually settled without you: wait for the
// notification before turning the row red. Questions and plans always need you.
function tentative(p) {
  return !p.confirmed && p.kind === 'permission' && /^(auto|bypassPermissions|dontAsk)$/.test(p.mode || '');
}

// s: { hook, tx, fileMtime, subMtime(agentId) -> ms }
// Returns { state, since, detail, full, rank, group, ... , pendingTs, pendingCount, unresolvedTs[] }
function resolve(s, now, opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  const h = s.hook;
  const tx = s.tx;
  const fileMtime = s.fileMtime || 0;
  const hooked = !!(h && h.seen && h.phase !== 'unknown');
  if (!hooked) return finish(fromTranscript(tx, now, fileMtime, o), now, []);

  const open = tx ? tx.openTools() : [];
  const txTs = tx ? tx.lastTs : 0;
  const unresolved = unresolvedPendings(h, tx, open, now, o, s);
  const done = (r) => finish(r, now, unresolved);

  // Hooks say the session is at rest, but the transcript shows a newer turn: a hook event was missed.
  if ((h.phase === 'done' || h.phase === 'idle' || h.phase === 'error') && tx && activityKind(tx.lastKind) && txTs > h.phaseTs + 3000 && !h.pendings.length) {
    const r = fromTranscript(tx, now, fileMtime, o);
    r.src = 'transcript(newer)';
    return done(r);
  }

  // A permission prompt / question that we have not seen resolved yet.
  const showable = unresolved.filter((p) => !tentative(p));
  if (showable.length) {
    const p = showable.slice().sort((a, b) => (RANK[a.kind] - RANK[b.kind]) || (a.ts - b.ts))[0];
    const label = p.tool ? toolLabel(p.tool) : '';
    let detail = p.summary ? (p.kind === 'permission' && label ? label + ' · ' + p.summary : p.summary) : (label || p.message);
    if (p.kind === 'plan' && !detail) detail = 'Plan ready for review';
    if (p.kind === 'question' && !detail) detail = 'Claude has a question';
    return done({
      state: p.kind, since: p.ts, detail: detail || 'Waiting for approval', full: p.full || p.summary || p.message || '',
      src: 'hook', confirmed: p.confirmed, pendingTs: p.ts, pendingTool: p.tool, pendingCount: showable.length,
    });
  }

  if (h.phase === 'working') {
    const r = { state: 'working', since: h.phaseTs, detail: '', src: 'hook' };
    if (tx && tx.lastKind === 'interrupted' && txTs >= h.phaseTs - 2000) {
      r.state = 'done';
      r.since = txTs;
      r.detail = 'Interrupted — waiting for you';
      return done(r);
    }
    if (tx && tx.turnEndTs > h.phaseTs + 500 && txTs <= tx.turnEndTs + 500 && now - tx.turnEndTs > 3000) {
      r.state = 'done'; // turn-end marker in the transcript but no Stop event reached us
      r.since = tx.turnEndTs;
      r.detail = tx.lastAssistantText || '';
      r.full = tx.lastAssistantFull || '';
      r.src = 'transcript(turn end)';
      return done(r);
    }
    if (tx && tx.lastKind === 'api_error' && txTs > h.phaseTs && now - txTs > 20000) {
      r.state = 'error';
      r.since = txTs;
      r.detail = tx.apiError || 'API error';
      return done(r);
    }
    const ask = open.find((t) => ASK_TOOLS[t.name] && now - t.ts > o.askGraceMs);
    if (ask) {
      r.state = ASK_TOOLS[ask.name];
      r.since = ask.ts;
      r.detail = ask.summary || (r.state === 'plan' ? 'Plan ready for review' : 'Claude has a question');
      r.full = toolFull(ask);
      r.src = 'transcript(open tool)';
      return done(r);
    }
    const edit = open.find((t) => EDIT_TOOLS.has(t.name) && now - t.ts > o.editInferMs);
    if (edit) {
      r.state = 'permission';
      r.since = edit.ts;
      r.detail = describeTool(edit);
      r.full = toolFull(edit);
      r.inferred = true;
      r.src = 'transcript(open edit)';
      return done(r);
    }
    const cur = open.length ? open[open.length - 1] : null;
    r.detail = cur ? describeTool(cur) : (tx && tx.lastKind === 'assistant_text' ? 'Writing…' : 'Thinking…');
    r.full = cur ? toolFull(cur) : '';
    const lastMove = Math.max(txTs, h.lastEvTs, fileMtime, typeof s.subMtime === 'function' ? s.subMtime(null) : 0);
    if (now - lastMove > (open.length ? o.stallOpenMs : o.stallMs)) {
      r.state = 'stalled';
      r.stalledFor = now - lastMove;
    }
    return done(r);
  }

  if (h.phase === 'done') {
    return done({
      state: 'done', since: h.phaseTs, src: 'hook', bg: h.bg,
      detail: h.lastMessage || (tx && tx.lastAssistantText) || '',
      full: h.lastMessageFull || (tx && tx.lastAssistantFull) || '',
    });
  }
  if (h.phase === 'error') {
    return done({ state: 'error', since: h.phaseTs, detail: h.errorDetail || 'API error', src: 'hook' });
  }
  return done({ state: 'idle', since: h.phaseTs, detail: '', src: 'hook' });
}

function finish(r, now, unresolved) {
  if (r.state === 'stalled') {
    const base = r.stalledFor || (now - (r.since || now));
    r.detail = 'No activity for ' + fmtAge(base) + (r.detail ? ' · ' + r.detail : '');
  }
  r.rank = RANK[r.state];
  r.group = GROUP[r.state];
  r.unresolvedTs = unresolved.map((p) => p.ts);
  return r;
}

// Sort: blocked first, then your-turn, working, idle. Inside the "needs you" groups the one that has
// been waiting longest comes first; working/idle show the most recently active first.
function compare(a, b) {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.group === 'blocked' || a.group === 'turn') return (a.since || 0) - (b.since || 0);
  return (b.activityTs || 0) - (a.activityTs || 0);
}

module.exports = { resolve, fromTranscript, compare, RANK, GROUP, DEFAULTS, NOTIFY_MIN_VERSION };
