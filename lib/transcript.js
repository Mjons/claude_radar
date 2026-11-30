'use strict';
// Folds Claude Code transcript entries (~/.claude/projects/<project>/<session>.jsonl) into a small
// summary: what happened last, which tool calls are still waiting for a result, titles, cwd.
const { clip, cleanPrompt, toolSummary, toolDetail } = require('./util');

const INTERRUPT = '[Request interrupted by user';
// User-role entries that are local command plumbing rather than something the user asked Claude.
const LOCAL_RE = /^\s*<(local-command-|bash-input|bash-stdout|bash-stderr|command-name|command-message|task-notification|user-memory-input)/;

class TranscriptState {
  constructor() {
    this.entries = 0; // user/assistant entries seen
    this.cwd = null;
    this.firstCwd = null;
    this.version = null;
    this.gitBranch = null;
    this.model = null;
    this.customTitle = null;
    this.aiTitle = null;
    this.firstPrompt = null;
    this.lastPrompt = null;
    this.lastPromptTs = 0;
    this.lastAssistantText = null;
    this.lastAssistantFull = null;
    this.lastTs = 0; // timestamp of the newest user/assistant entry
    this.lastKind = null; // user_prompt | tool_result | assistant_text | assistant_tool_use | assistant_thinking | interrupted | api_error
    this.turnEndTs = 0;
    this.lastStop = null; // stop_reason of the newest assistant entry, when the transcript records one
    this.apiError = null;
    this.open = new Map(); // tool_use id -> { name, summary, ts } with no tool_result yet
  }

  // Titles, cwd and the first prompt usually live at the top of the file, outside the tail window.
  applyHead(entries) {
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue;
      if (e.type === 'custom-title' && typeof e.customTitle === 'string') this.customTitle = this.customTitle || e.customTitle;
      if (e.type === 'ai-title' && typeof e.aiTitle === 'string') this.aiTitle = this.aiTitle || e.aiTitle;
      if (e.isSidechain) continue;
      if (typeof e.cwd === 'string' && e.cwd && !this.headCwd) this.headCwd = e.cwd;
      if (!this.headPrompt && e.type === 'user' && !e.isMeta && !e.isCompactSummary && e.message) {
        const text = userText(e.message.content).text;
        if (text.trim() && !LOCAL_RE.test(text) && !text.trimStart().startsWith(INTERRUPT)) {
          const p = cleanPrompt(text);
          if (p) this.headPrompt = p;
        }
      }
    }
  }

  apply(e) {
    if (!e || typeof e !== 'object') return;
    if (e.type === 'custom-title' && typeof e.customTitle === 'string') { this.customTitle = e.customTitle; return; }
    if (e.type === 'ai-title' && typeof e.aiTitle === 'string') { this.aiTitle = e.aiTitle; return; }
    if (e.isSidechain) return; // subagent chatter is not the main thread
    const ts = Date.parse(e.timestamp) || 0;
    if (typeof e.cwd === 'string' && e.cwd) {
      if (!this.firstCwd) this.firstCwd = e.cwd;
      this.cwd = e.cwd;
    }
    if (typeof e.version === 'string') this.version = e.version;
    if (typeof e.gitBranch === 'string') this.gitBranch = e.gitBranch;
    if (e.type === 'system') {
      if (e.subtype === 'turn_duration' && ts) this.turnEndTs = ts;
      return;
    }
    if (e.type !== 'user' && e.type !== 'assistant') return;
    const msg = e.message;
    if (!msg || typeof msg !== 'object') return;

    if (e.type === 'assistant') {
      this.entries++;
      if (typeof msg.model === 'string' && msg.model !== '<synthetic>') this.model = msg.model;
      const blocks = Array.isArray(msg.content)
        ? msg.content
        : typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : [];
      let kind = null;
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          this.lastAssistantText = clip(b.text, 240);
          this.lastAssistantFull = clip(b.text, 900);
          kind = 'assistant_text';
        } else if (b.type === 'tool_use' && b.id) {
          this.open.set(b.id, { name: b.name || 'tool', summary: toolSummary(b.name, b.input), full: toolDetail(b.name, b.input), ts });
          kind = 'assistant_tool_use';
        } else if (b.type === 'thinking' || b.type === 'redacted_thinking') {
          if (!kind) kind = 'assistant_thinking';
        }
      }
      if (e.isApiErrorMessage) {
        kind = 'api_error';
        this.apiError = this.lastAssistantText;
      }
      if (kind) {
        this._mark(kind, ts);
        this.lastStop = typeof msg.stop_reason === 'string' ? msg.stop_reason : null;
      }
      return;
    }

    // user-role entry
    if (e.isMeta || e.isCompactSummary || e.isVisibleInTranscriptOnly) return;
    const u = userText(msg.content);
    for (const id of u.resultIds) this.open.delete(id);
    let kind = null;
    if (u.interrupted || u.text.trimStart().startsWith(INTERRUPT)) {
      kind = 'interrupted';
      this.open.clear();
    } else if (u.resultIds.length) {
      kind = 'tool_result';
    } else if (LOCAL_RE.test(u.text)) {
      kind = null; // /model, /clear, !bash output: no model turn implied
    } else if (u.text.trim()) {
      kind = 'user_prompt';
      const p = cleanPrompt(u.text);
      if (p) {
        this.lastPrompt = p;
        if (!this.firstPrompt) this.firstPrompt = p;
      }
      this.lastPromptTs = ts;
      this.open.clear(); // anything still open belongs to an abandoned turn
    }
    if (kind) {
      this.entries++;
      this._mark(kind, ts);
      this.lastStop = null;
    }
  }

  _mark(kind, ts) {
    this.lastKind = kind;
    if (ts > this.lastTs) this.lastTs = ts;
  }

  openTools() {
    return Array.from(this.open.values());
  }

  get title() {
    return this.customTitle || this.aiTitle || null;
  }
}

function userText(content) {
  const out = { text: '', resultIds: [], interrupted: false };
  if (typeof content === 'string') {
    out.text = content;
    return out;
  }
  if (!Array.isArray(content)) return out;
  const texts = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'tool_result') {
      if (b.tool_use_id) out.resultIds.push(b.tool_use_id);
      const rc = typeof b.content === 'string'
        ? b.content
        : Array.isArray(b.content) ? b.content.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join(' ') : '';
      if (rc.trimStart().startsWith(INTERRUPT)) out.interrupted = true;
    } else if (b.type === 'text' && typeof b.text === 'string') {
      if (b.text.trimStart().startsWith(INTERRUPT)) out.interrupted = true;
      texts.push(b.text);
    }
  }
  out.text = texts.join('\n');
  return out;
}

module.exports = { TranscriptState, INTERRUPT };
