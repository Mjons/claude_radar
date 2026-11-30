'use strict';
// Finds sessions, keeps their transcript + hook state up to date, and produces the sorted list the
// widget renders. No Electron in here so it can be tested with plain Node.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { Tail, readHead } = require('./tail');
const { TranscriptState } = require('./transcript');
const { HookState } = require('./events');
const { resolve, compare } = require('./resolve');
const { baseName, normPath, isInside, formatToolInput } = require('./util');

const ARM_MS = 1200; // Approve / Deny stay disabled this long after a request appears (no mis-clicks)

const DEFAULT_CFG = {
  showWithinHours: 12, // sessions quiet for longer than this drop off the list
  doneAttentionMinutes: 120, // a finished session stays in "Your turn" this long, then becomes idle (0 = forever)
  closedGraceMinutes: 15, // finished sessions with no live process / open IDE window hide after this
  emptyGraceMinutes: 30, // sessions that never got a prompt hide after this
  maxIdleShown: 3, // idle rows shown before "+ N more" (only these get a number)
  escalateAfterMinutes: 5, // blocked this long = level 1, three times this = level 2 (0 = never)
};

// "<session-id>.jsonl" only. Claude Code also parks old transcripts beside the live ones as
// "<id>.orphaned-<ts>-<x>.jsonl" / "<id>.jsonl.superseded-<ts>"; those are not sessions.
const SESSION_FILE = /^[A-Za-z0-9_-]+\.jsonl$/;

function loadJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}

class Engine {
  constructor(opts) {
    this.claudeDir = opts.claudeDir;
    this.radarDir = opts.radarDir;
    this.cfg = Object.assign({}, DEFAULT_CFG, opts.cfg || {});
    this.resolveOpts = opts.resolveOpts || {};
    this.broker = opts.broker || null; // lib/broker.js instance, when Approve / Deny is available
    this.eventsDir = path.join(this.radarDir, 'events');
    this.uiFile = path.join(this.radarDir, 'ui-state.json');
    this.sessions = new Map();
    const ui = loadJson(this.uiFile) || {};
    this.ack = ui.ack || {};
    this.dismissed = ui.dismiss || {};
    this.registry = new Map(); // sessionId -> { pid, entrypoint, kind, alive }
    this.regTrust = false;
    this.ideLocks = [];
    this.procs = null; // win32: Map pid -> image name (from tasklist); null until first result
    this.t = { scan: 0, reg: 0, proc: 0, ide: 0, prune: Date.now() };
    this.scanning = false;
    this.info = { projectsDir: false, registryFiles: 0, ideLocks: 0, eventFiles: 0, lastScanMs: 0 };
    this.dirty = new Set();
    this.watcher = null;
    this.watching = false;
    this._uiTimer = null;
  }

  ensure(id, now) {
    let s = this.sessions.get(id);
    if (!s) {
      s = {
        id, file: null, tail: null, tx: new TranscriptState(), headDone: false,
        evFile: null, evTail: null, hook: new HookState(),
        fileMtime: 0, firstSeen: now, regLiveTs: 0, sub: { ts: 0, files: [] }, lastState: null, lastUnresolved: [],
      };
      this.sessions.set(id, s);
    }
    return s;
  }

  // ---- discovery ---------------------------------------------------------------------------

  scanEvents(now) {
    let names;
    try { names = fs.readdirSync(this.eventsDir); } catch (e) { names = []; }
    let n = 0;
    for (const name of names) {
      if (!SESSION_FILE.test(name)) continue;
      n++;
      const id = name.slice(0, -6);
      const s = this.ensure(id, now);
      if (!s.evFile) s.evFile = path.join(this.eventsDir, name);
    }
    this.info.eventFiles = n;
  }

  async scanProjects(now) {
    if (this.scanning) return;
    this.scanning = true;
    const t0 = Date.now();
    const root = path.join(this.claudeDir, 'projects');
    const cutoff = now - this.cfg.showWithinHours * 3600 * 1000;
    try {
      let dirs;
      try {
        dirs = await fs.promises.readdir(root, { withFileTypes: true });
        this.info.projectsDir = true;
      } catch (e) {
        this.info.projectsDir = false;
        return;
      }
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const dir = path.join(root, d.name);
        let files;
        try { files = await fs.promises.readdir(dir); } catch (e) { continue; }
        for (const f of files) {
          if (!SESSION_FILE.test(f) || f.startsWith('agent-')) continue;
          const id = f.slice(0, -6);
          const known = this.sessions.get(id);
          if (known && known.file) continue; // already tracked; its tail keeps mtime fresh
          const file = path.join(dir, f);
          let st;
          try { st = await fs.promises.stat(file); } catch (e) { continue; }
          if (!st.isFile()) continue;
          const reg = this.registry.get(id);
          if (st.mtimeMs < cutoff && !(reg && reg.alive)) continue;
          const s = this.ensure(id, now);
          s.file = file;
          s.fileMtime = st.mtimeMs;
        }
      }
    } finally {
      this.scanning = false;
      this.info.lastScanMs = Date.now() - t0;
    }
  }

  // Watch ~/.claude/projects so new or revived transcripts are picked up at once. With the watcher
  // running, the full directory scan only runs every couple of minutes as a safety net.
  startWatch() {
    const root = path.join(this.claudeDir, 'projects');
    try {
      this.watcher = fs.watch(root, { recursive: true, persistent: false }, (type, filename) => {
        if (!filename) return;
        const rel = String(filename).split(/[\\/]/);
        if (rel.length !== 2 || !SESSION_FILE.test(rel[1]) || rel[1].startsWith('agent-')) return;
        this.dirty.add(path.join(root, rel[0], rel[1]));
      });
      this.watcher.on('error', () => { this.stopWatch(); });
      this.watching = true;
    } catch (e) {
      this.watching = false;
    }
  }

  stopWatch() {
    this.watching = false;
    if (this.watcher) {
      try { this.watcher.close(); } catch (e) { /* ignore */ }
      this.watcher = null;
    }
  }

  drainDirty(now) {
    if (!this.dirty.size) return;
    const files = Array.from(this.dirty);
    this.dirty.clear();
    for (const file of files) {
      const id = path.basename(file).slice(0, -6);
      const known = this.sessions.get(id);
      if (known && known.file) continue;
      let st;
      try { st = fs.statSync(file); } catch (e) { continue; }
      if (!st.isFile()) continue;
      const s = this.ensure(id, now);
      s.file = file;
      s.fileMtime = st.mtimeMs;
    }
  }

  scanRegistry(now) {
    const dir = path.join(this.claudeDir, 'sessions');
    const next = new Map();
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { names = []; }
    let trust = false;
    let count = 0;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const j = loadJson(path.join(dir, name));
      if (!j || typeof j !== 'object') continue;
      count++;
      const pid = Number(j.pid) || parseInt(name, 10) || 0;
      const sid = j.sessionId || j.session_id;
      if (!pid || typeof sid !== 'string') continue;
      const alive = this.claudeAlive(pid);
      const entry = { pid, alive, entrypoint: String(j.entrypoint || ''), kind: String(j.kind || ''), cwd: typeof j.cwd === 'string' ? j.cwd : null, name: typeof j.name === 'string' ? j.name : null };
      const prev = next.get(sid);
      if (!prev || (alive && !prev.alive)) next.set(sid, entry);
      if (alive && /vscode/i.test(entry.entrypoint)) trust = true;
      if (alive) {
        const s = this.ensure(sid, now);
        s.regLiveTs = now;
      }
    }
    this.registry = next;
    this.regTrust = trust;
    this.info.registryFiles = count;
  }

  scanIde() {
    const dir = path.join(this.claudeDir, 'ide');
    const locks = [];
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { names = []; }
    for (const name of names) {
      if (!name.endsWith('.lock')) continue;
      const j = loadJson(path.join(dir, name));
      if (!j || typeof j !== 'object') continue;
      // Only keep what we need. The lock also holds an auth token for the IDE socket: never retain it.
      const folders = Array.isArray(j.workspaceFolders) ? j.workspaceFolders.filter((x) => typeof x === 'string' && x) : [];
      const pid = Number(j.pid) || 0;
      if (!folders.length) continue;
      if (pid && !this.pidExists(pid)) continue;
      locks.push({ pid, folders, ideName: typeof j.ideName === 'string' ? j.ideName : '' });
    }
    this.ideLocks = locks;
    this.info.ideLocks = locks.length;
  }

  refreshProcs() {
    if (process.platform !== 'win32') return;
    execFile('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err || !stdout) return;
      const m = new Map();
      for (const line of stdout.split(/\r?\n/)) {
        const r = /^"([^"]*)","(\d+)"/.exec(line);
        if (r) m.set(Number(r[2]), r[1]);
      }
      if (m.size) this.procs = m;
    });
  }

  pidExists(pid) {
    if (this.procs) return this.procs.has(pid);
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
  }

  // A registry pid only counts if that pid is still a Claude Code process (pids get recycled).
  claudeAlive(pid) {
    if (this.procs) {
      const img = this.procs.get(pid);
      return !!img && /claude|node|bun/i.test(img);
    }
    return this.pidExists(pid);
  }

  ideFor(cwd) {
    let best = null;
    for (const l of this.ideLocks) {
      for (const f of l.folders) {
        if (isInside(cwd, f) && (!best || normPath(f).length > normPath(best.folder).length)) best = { folder: f, ideName: l.ideName };
      }
    }
    return best;
  }

  // ---- per-session updates -------------------------------------------------------------------

  update(now) {
    for (const s of this.sessions.values()) {
      if (s.evFile) {
        if (!s.evTail) s.evTail = new Tail(s.evFile, { initialBytes: 4 * 1024 * 1024 });
        const evs = s.evTail.read();
        if (evs) for (const ev of evs) s.hook.apply(ev);
      }
      if (!s.file && s.hook.transcriptPath) s.file = s.hook.transcriptPath;
      if (s.file) {
        if (!s.tail) s.tail = new Tail(s.file, { initialBytes: 1024 * 1024 });
        const entries = s.tail.read();
        if (entries) {
          s.fileMtime = s.tail.mtimeMs;
          for (const e of entries) s.tx.apply(e);
          if (!s.headDone && s.tail.size > 0) {
            s.headDone = true;
            s.tx.applyHead(readHead(s.file, 256 * 1024));
          }
        }
      }
    }
  }

  // Newest write time among a session's subagent transcripts (optionally one specific agent).
  subMtime(s, agentId, now) {
    if (!s.file) return 0;
    if (now - s.sub.ts > 2000) {
      s.sub.ts = now;
      s.sub.files = [];
      const dir = path.join(s.file.replace(/\.jsonl$/, ''), 'subagents');
      let names;
      try { names = fs.readdirSync(dir); } catch (e) { names = []; }
      for (const n of names) {
        if (!n.endsWith('.jsonl')) continue;
        try { s.sub.files.push({ name: n, mtime: fs.statSync(path.join(dir, n)).mtimeMs }); } catch (e) { /* ignore */ }
      }
    }
    let best = 0;
    let any = 0;
    for (const f of s.sub.files) {
      if (f.mtime > any) any = f.mtime;
      if (agentId && f.name.includes(agentId) && f.mtime > best) best = f.mtime;
    }
    if (agentId && !best) {
      // older layout: agent-<id>.jsonl next to the main transcript
      try { best = fs.statSync(path.join(path.dirname(s.file), 'agent-' + agentId + '.jsonl')).mtimeMs; } catch (e) { /* not there */ }
    }
    return agentId ? best : any;
  }

  // ---- output --------------------------------------------------------------------------------

  list(now) {
    const out = [];
    const hours = this.cfg.showWithinHours * 3600 * 1000;
    const ideTrust = this.ideLocks.length > 0;
    for (const s of this.sessions.values()) {
      const h = s.hook;
      const tx = s.tx;
      if (!tx.entries && !h.seen) continue; // nothing real yet (summary-only file, etc.)
      const activityTs = Math.max(tx.lastTs, h.lastEvTs, s.fileMtime);
      if (h.ended && activityTs <= h.endTs + 3000) continue;
      if (this.dismissed[s.id] && this.dismissed[s.id] >= activityTs) continue;

      const r = resolve({ hook: h, tx, fileMtime: s.fileMtime, subMtime: (agentId) => this.subMtime(s, agentId, now) }, now, this.resolveOpts);
      s.lastUnresolved = r.unresolvedTs || [];
      // settled prompts are dropped from the log state after a couple of minutes (a late
      // notification can still revive one before that)
      if (h.pendings.length > s.lastUnresolved.length) {
        h.pendings = h.pendings.filter((p) => s.lastUnresolved.includes(p.ts) || now - p.ts < 120000);
      }
      let state = r.state;
      let seen = false;
      if (state === 'done') {
        if (this.ack[s.id] && this.ack[s.id] >= r.since) { state = 'idle'; seen = true; }
        else if (this.cfg.doneAttentionMinutes > 0 && now - r.since > this.cfg.doneAttentionMinutes * 60000) state = 'idle';
      }

      const reg = this.registry.get(s.id);
      const live = !!(reg && reg.alive);
      const cwd = tx.headCwd || h.firstCwd || tx.firstCwd || (reg && reg.cwd) || h.cwd || tx.cwd || '';
      const ide = cwd ? this.ideFor(cwd) : null;
      const quiet = now - activityTs;
      const atRest = state === 'done' || state === 'idle' || state === 'stalled';

      // visibility
      if (!live) {
        if (s.regLiveTs && now - s.regLiveTs > 8000 && activityTs <= s.regLiveTs + 10000) continue; // its process exited
        if (quiet > hours) continue;
        const grace = this.cfg.closedGraceMinutes * 60000;
        if (atRest && quiet > grace && ((this.regTrust && !s.regLiveTs) || (ideTrust && !ide))) continue;
        if (!tx.entries && quiet > this.cfg.emptyGraceMinutes * 60000) continue;
      }

      const title = h.title || tx.title || (reg && reg.name) || tx.headPrompt || tx.firstPrompt || h.lastPrompt || 'New session';
      let detail = r.detail || '';
      if (state === 'idle' && !detail) detail = tx.lastAssistantText || h.lastPrompt || tx.lastPrompt || '';
      let full = r.full || '';
      if (!full && (state === 'idle' || state === 'done')) full = h.lastMessageFull || tx.lastAssistantFull || '';
      s.lastState = state;

      // How long has this been blocked on you? Drives the louder styling and the notifications.
      let level = 0;
      const escMs = (Number(this.cfg.escalateAfterMinutes) || 0) * 60000;
      if (escMs > 0 && state === r.state && r.group === 'blocked' && r.since) {
        const waited = now - r.since;
        level = waited >= 3 * escMs ? 2 : waited >= escMs ? 1 : 0;
      }

      // A hook waiting on this exact prompt means you can answer it from the widget.
      let req = null;
      if (this.broker && state === 'permission' && !r.inferred && r.pendingTs) {
        const q = this.broker.live(s.id).find((x) => x.ts === r.pendingTs);
        if (q) {
          const f = formatToolInput(q.tool, q.input, q.truncated);
          req = { id: q.id, tool: q.tool, text: f.text, note: f.note, canApprove: !f.tooLong, armedAt: q.recvTs + ARM_MS, more: Math.max(0, (r.pendingCount || 1) - 1) };
        }
      }
      out.push({
        id: s.id,
        project: baseName(cwd) || 'unknown',
        cwd,
        title,
        state,
        group: state === r.state ? r.group : 'idle',
        rank: state === r.state ? r.rank : 5,
        since: r.since || activityTs,
        activityTs,
        detail,
        full,
        level,
        req,
        lastPrompt: h.lastPrompt || tx.lastPrompt || '',
        inferred: !!r.inferred,
        maybe: !!r.maybe,
        seen,
        bg: r.bg || 0,
        live,
        entrypoint: (reg && reg.entrypoint) || h.entrypoint || '',
        ideFolder: ide ? ide.folder : '',
        ideName: ide ? ide.ideName : '',
        branch: tx.gitBranch || '',
        mode: h.permissionMode || '',
        hooked: h.seen,
        src: r.src || '',
      });
    }
    out.sort(compare);
    // Number the rows the widget shows (row hotkeys): everything that is not idle, then the first few idle.
    let n = 0;
    let idleShown = 0;
    for (const d of out) {
      d.n = 0;
      if (d.group === 'idle' && idleShown++ >= this.cfg.maxIdleShown) continue;
      if (n < 9) d.n = ++n;
    }
    return out;
  }

  // Hooks still waiting on a prompt that has since been settled another way are told to stop waiting.
  syncRequests(now) {
    if (!this.broker) return;
    for (const q of this.broker.all()) {
      const s = this.sessions.get(q.sid);
      if (!s || now - q.recvTs < 1500) continue;
      if (s.hook.lastEvTs < q.ts) continue; // its event has not been read from the log yet
      if (!s.lastUnresolved.includes(q.ts)) this.broker.pass(q.id);
    }
  }

  // Broker callbacks: record what happened to a waiting prompt so the session's state follows at once.
  onBrokerEvent(type, q) {
    if (type === 'decided') {
      this.appendSynthetic(q.sid, { hook_event_name: 'RadarDecision', request_ts: q.ts, tool_name: q.tool, behavior: q.behavior });
    } else if (type === 'closed') {
      this.appendSynthetic(q.sid, { hook_event_name: 'RadarPromptClosed', request_ts: q.ts, tool_name: q.tool });
    }
  }

  // Append one of the widget's own events to a session's hook log (see lib/events.js).
  appendSynthetic(sid, ev) {
    if (!/^[A-Za-z0-9_-]+$/.test(sid)) return;
    try {
      fs.mkdirSync(this.eventsDir, { recursive: true });
      fs.appendFileSync(path.join(this.eventsDir, sid + '.jsonl'), JSON.stringify(Object.assign({ ts: Date.now(), session_id: sid }, ev)) + '\n');
    } catch (e) { /* best effort */ }
  }

  // One polling step. Cheap work happens every call; directory scans are throttled.
  tick(now) {
    if (now - this.t.proc > 6000) { this.t.proc = now; this.refreshProcs(); }
    this.scanEvents(now);
    if (now - this.t.reg > 3000) { this.t.reg = now; this.scanRegistry(now); }
    this.drainDirty(now);
    if (now - this.t.scan > (this.watching ? 120000 : 10000)) { this.t.scan = now; this.scanProjects(now).catch(() => {}); }
    if (now - this.t.prune > 600000) { this.t.prune = now; this.prune(now); }
    if (now - this.t.ide > 5000) { this.t.ide = now; this.scanIde(); }
    this.update(now);
    const sessions = this.list(now);
    this.syncRequests(now);
    const counts = { blocked: 0, turn: 0, working: 0, idle: 0 };
    for (const s of sessions) counts[s.group]++;
    return { sessions, counts, hooksSeen: Array.from(this.sessions.values()).some((s) => s.hook.seen) };
  }

  // ---- user actions --------------------------------------------------------------------------

  markSeen(id, now) {
    this.ack[id] = now;
    this._saveUi();
  }

  dismiss(id, now) {
    this.dismissed[id] = now;
    this._saveUi();
  }

  restoreAll() {
    this.dismissed = {};
    this._saveUi();
  }

  _saveUi() {
    clearTimeout(this._uiTimer);
    this._uiTimer = setTimeout(() => this.flushUi(), 400);
  }

  flushUi() {
    clearTimeout(this._uiTimer);
    const keep = Date.now() - 7 * 24 * 3600 * 1000;
    for (const k of Object.keys(this.ack)) if (this.ack[k] < keep) delete this.ack[k];
    for (const k of Object.keys(this.dismissed)) if (this.dismissed[k] < keep) delete this.dismissed[k];
    try {
      fs.mkdirSync(this.radarDir, { recursive: true });
      fs.writeFileSync(this.uiFile, JSON.stringify({ ack: this.ack, dismiss: this.dismissed }));
    } catch (e) { /* best effort */ }
  }

  // Forget sessions that have been silent for twice the display window and are not running.
  prune(now) {
    const limit = this.cfg.showWithinHours * 2 * 3600 * 1000;
    for (const [id, s] of this.sessions) {
      const reg = this.registry.get(id);
      if (reg && reg.alive) continue;
      const activityTs = Math.max(s.tx.lastTs, s.hook.lastEvTs, s.fileMtime, s.firstSeen);
      if (now - activityTs > limit) this.sessions.delete(id);
    }
  }

  // Remove hook logs for sessions that have been quiet for over a week.
  pruneEvents(now) {
    let names;
    try { names = fs.readdirSync(this.eventsDir); } catch (e) { return; }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const f = path.join(this.eventsDir, name);
      try {
        if (now - fs.statSync(f).mtimeMs > 7 * 24 * 3600 * 1000) fs.unlinkSync(f);
      } catch (e) { /* ignore */ }
    }
  }

  diagnostics(now) {
    const sessions = [];
    for (const s of this.sessions.values()) {
      sessions.push({
        id: s.id, file: s.file, evFile: s.evFile, fileMtime: s.fileMtime, lastState: s.lastState, regLiveTs: s.regLiveTs,
        hook: { seen: s.hook.seen, count: s.hook.count, phase: s.hook.phase, phaseTs: s.hook.phaseTs, pendings: s.hook.pendings, ended: s.hook.ended, mode: s.hook.permissionMode, notifySeen: s.hook.notifySeen, entrypoint: s.hook.entrypoint },
        tx: { entries: s.tx.entries, lastKind: s.tx.lastKind, lastTs: s.tx.lastTs, version: s.tx.version, open: s.tx.openTools().map((t) => t.name), turnEndTs: s.tx.turnEndTs },
      });
    }
    return {
      now, claudeDir: this.claudeDir, radarDir: this.radarDir, cfg: this.cfg, info: this.info, regTrust: this.regTrust, watching: this.watching,
      registry: Array.from(this.registry.entries()).map(([id, r]) => ({ id, pid: r.pid, alive: r.alive, entrypoint: r.entrypoint, kind: r.kind })),
      ideLocks: this.ideLocks.map((l) => ({ pid: l.pid, folders: l.folders, ideName: l.ideName })),
      procsKnown: this.procs ? this.procs.size : null,
      broker: this.broker ? { listening: this.broker.listening, waiting: this.broker.all().map((q) => ({ id: q.id, sid: q.sid, tool: q.tool, ts: q.ts, entrypoint: q.entrypoint })) } : null,
      sessions,
    };
  }
}

module.exports = { Engine, DEFAULT_CFG, ARM_MS };
