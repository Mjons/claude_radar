'use strict';
// Folds the hook events that hook.js logs (~/.claude-radar/events/<session>.jsonl) into the
// session's turn state. Hook events are the authority on turn boundaries and permission prompts.
// Two synthetic events are appended by the widget itself:
//   RadarDecision      you clicked Approve / Deny in the widget
//   RadarPromptClosed  a waiting hook was dropped by Claude Code: the prompt was settled elsewhere
const { clip, cleanPrompt, toolSummary, toolDetail, toolLabel } = require('./util');

const MAX_PENDING = 8;

function pendingKind(tool) {
  if (tool === 'AskUserQuestion') return 'question';
  if (tool === 'ExitPlanMode') return 'plan';
  return 'permission';
}

class HookState {
  constructor() {
    this.seen = false;
    this.count = 0;
    this.lastEvTs = 0;
    this.phase = 'unknown'; // unknown | idle | working | done | error
    this.phaseTs = 0;
    // Prompts we have not seen settled yet, oldest first. Parallel tool calls can leave several open.
    // { kind, tool, summary, full, message, ts, confirmed, agentId, mode }
    this.pendings = [];
    this.recentClosed = null; // { pending, closedTs }
    this.ended = false;
    this.endTs = 0;
    this.endReason = null;
    this.lastPrompt = null;
    this.lastMessage = null;
    this.lastMessageFull = null;
    this.title = null;
    this.cwd = null;
    this.firstCwd = null;
    this.transcriptPath = null;
    this.permissionMode = null;
    this.entrypoint = null;
    this.bg = 0;
    this.errorDetail = null;
    this.notifySeen = false; // this session has produced a permission_prompt notification before
    this.startTs = 0;
  }

  get pending() {
    return this.pendings.length ? this.pendings[0] : null;
  }

  _push(p) {
    this.pendings.push(p);
    if (this.pendings.length > MAX_PENDING) this.pendings.shift();
  }

  _removeByTs(ts, tool) {
    let i = this.pendings.findIndex((p) => p.ts === ts);
    if (i === -1 && tool) i = this.pendings.findIndex((p) => p.tool === tool);
    if (i === -1) return null;
    return this.pendings.splice(i, 1)[0];
  }

  apply(ev) {
    if (!ev || typeof ev !== 'object') return;
    const name = ev.hook_event_name;
    const ts = Number(ev.ts) || 0;
    if (typeof name !== 'string' || !ts) return;
    this.seen = true;
    this.count++;
    if (ts > this.lastEvTs) this.lastEvTs = ts;
    if (typeof ev.cwd === 'string' && ev.cwd) {
      if (!this.firstCwd) this.firstCwd = ev.cwd;
      this.cwd = ev.cwd;
    }
    if (typeof ev.transcript_path === 'string' && ev.transcript_path) this.transcriptPath = ev.transcript_path;
    if (typeof ev.permission_mode === 'string') this.permissionMode = ev.permission_mode;
    if (typeof ev.session_title === 'string' && ev.session_title) this.title = ev.session_title;
    if (typeof ev.radar_entrypoint === 'string' && ev.radar_entrypoint) this.entrypoint = ev.radar_entrypoint;
    if (name !== 'SessionEnd') this.ended = false;

    switch (name) {
      case 'SessionStart':
        this.startTs = ts;
        // "compact" fires mid-turn; every other source means the session is sitting at an empty prompt.
        // If a turn is in fact still running, newer transcript activity overrides this (see resolve.js).
        if (ev.source !== 'compact') {
          this.pendings = [];
          // a finished or failed turn is still "your turn" after the editor reloads and resumes it
          if (this.phase !== 'done' && this.phase !== 'error') this._phase('idle', ts);
        }
        break;

      case 'UserPromptSubmit':
        this._phase('working', ts);
        this.pendings = [];
        this.errorDetail = null;
        if (typeof ev.prompt === 'string') {
          const p = cleanPrompt(ev.prompt);
          if (p) this.lastPrompt = p;
        }
        break;

      case 'PreToolUse':
        if (this.phase !== 'working') this._phase('working', ts);
        break;

      case 'PostToolUse':
      case 'PostToolUseFailure': {
        const i = this.pendings.findIndex((p) => !p.tool || p.tool === ev.tool_name);
        if (i !== -1) this.pendings.splice(i, 1);
        break;
      }

      case 'PermissionRequest': {
        const tool = typeof ev.tool_name === 'string' ? ev.tool_name : '';
        this._push({
          kind: pendingKind(tool),
          tool,
          summary: toolSummary(tool, ev.tool_input),
          full: toolDetail(tool, ev.tool_input),
          message: '',
          ts,
          confirmed: false,
          agentId: typeof ev.agent_id === 'string' ? ev.agent_id : null,
          mode: typeof ev.permission_mode === 'string' ? ev.permission_mode : this.permissionMode,
        });
        if (this.phase !== 'working') this._phase('working', ts);
        break;
      }

      case 'RadarDecision': {
        const p = this._removeByTs(Number(ev.request_ts) || 0, typeof ev.tool_name === 'string' ? ev.tool_name : '');
        // If Claude Code then says the prompt is still waiting, the decision did not land: show it again.
        if (p) this.recentClosed = { pending: p, closedTs: ts };
        if (this.phase !== 'working') this._phase('working', ts);
        break;
      }

      case 'RadarPromptClosed': {
        const p = this._removeByTs(Number(ev.request_ts) || 0, '');
        if (p) this.recentClosed = { pending: p, closedTs: ts };
        break;
      }

      case 'Notification': {
        const type = ev.notification_type;
        const message = clip(typeof ev.message === 'string' ? ev.message : '', 200);
        if (type === 'permission_prompt') {
          this.notifySeen = true;
          const m = /permission to use (.+?)\.?$/i.exec(message);
          const tool = m ? m[1].trim() : '';
          const recent = this.pendings.filter((p) => ts - p.ts < 10 * 60 * 1000);
          const unconfirmed = recent.filter((p) => !p.confirmed);
          const named = unconfirmed.filter((p) => tool && (p.tool === tool || toolLabel(p.tool) === tool));
          const hit = named.length ? named : unconfirmed;
          if (hit.length) {
            for (const p of hit) {
              p.confirmed = true;
              if (!p.message) p.message = message;
            }
          } else if (!recent.length) {
            if (this.recentClosed && ts > this.recentClosed.closedTs && ts - this.recentClosed.closedTs < 30000) {
              // we thought this prompt was settled, but Claude Code says it is still waiting
              const p = this.recentClosed.pending;
              p.confirmed = true;
              this._push(p);
              this.recentClosed = null;
            } else {
              this._push({ kind: pendingKind(tool), tool, summary: '', full: '', message, ts, confirmed: true, fromNotice: true, agentId: null, mode: this.permissionMode });
            }
          }
          if (this.phase !== 'working') this._phase('working', ts);
        } else if (type === 'elicitation_dialog' || type === 'elicitation_url_dialog' || type === 'agent_needs_input') {
          this._push({ kind: 'question', tool: '', summary: '', full: '', message, ts, confirmed: true, agentId: null, mode: this.permissionMode });
        } else if (type === 'elicitation_complete' || type === 'elicitation_response') {
          this.pendings = this.pendings.filter((p) => !(p.kind === 'question' && !p.tool));
        } else if (type === 'idle_prompt') {
          // Claude finished about a minute ago: covers a Stop event we never received
          if (this.phase === 'working' || this.phase === 'unknown') this._phase('done', ts - 60000);
          this.pendings = [];
        }
        break;
      }

      case 'Stop':
        this._phase('done', ts);
        this.pendings = [];
        this.errorDetail = null;
        if (typeof ev.last_assistant_message === 'string' && ev.last_assistant_message.trim()) {
          this.lastMessage = clip(ev.last_assistant_message, 240);
          this.lastMessageFull = clip(ev.last_assistant_message, 900);
        }
        this.bg = Array.isArray(ev.background_tasks) ? (ev.background_tasks_total || ev.background_tasks.length) : 0;
        break;

      case 'StopFailure': {
        this._phase('error', ts);
        this.pendings = [];
        const d = ev.error_type || ev.error || ev.reason || ev.message || ev.matcher || 'API error';
        this.errorDetail = clip(typeof d === 'string' ? d : JSON.stringify(d), 160);
        break;
      }

      case 'SessionEnd':
        this.ended = true;
        this.endTs = ts;
        this.endReason = typeof ev.reason === 'string' ? ev.reason : null;
        this.pendings = [];
        break;

      default:
        break;
    }
  }

  _phase(p, ts) {
    this.phase = p;
    this.phaseTs = ts;
  }
}

module.exports = { HookState, pendingKind };
