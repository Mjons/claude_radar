'use strict';
// Local broker between the widget and waiting hook processes.
//
// While the widget runs it listens on a private pipe with a random name and writes that name plus a
// one-time token to ~/.claude-radar/broker.json (readable only by you). A PermissionRequest hook
// connects, sends the request and waits. The widget answers on that same connection, and only when
// you click Approve or Deny. A connection that drops by itself means the prompt was answered or
// cancelled somewhere else.
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');

const MAX_CONNECTIONS = 64;
const MAX_MESSAGE = 512 * 1024;

class Broker {
  // opts: { radarDir, policy(req) -> boolean (offer buttons?), onEvent(type, req) }
  constructor(opts) {
    this.radarDir = opts.radarDir;
    this.policy = opts.policy || (() => true);
    this.onEvent = opts.onEvent || (() => {});
    this.file = path.join(this.radarDir, 'broker.json');
    this.requests = new Map(); // id -> request
    this.sockets = new Set();
    this.server = null;
    this.pipe = null;
    this.token = null;
    this.listening = false;
  }

  start(cb) {
    this.token = crypto.randomBytes(24).toString('hex');
    const name = 'claude-radar-' + crypto.randomBytes(8).toString('hex');
    fs.mkdirSync(this.radarDir, { recursive: true });
    if (process.platform === 'win32') {
      this.pipe = '\\\\.\\pipe\\' + name;
    } else {
      this.pipe = path.join(this.radarDir, name + '.sock');
      for (const f of safeReaddir(this.radarDir)) {
        if (/^claude-radar-[0-9a-f]+\.sock$/.test(f)) {
          try { fs.unlinkSync(path.join(this.radarDir, f)); } catch (e) { /* in use or gone */ }
        }
      }
    }
    this.server = net.createServer((sock) => this._connection(sock));
    this.server.on('error', (e) => {
      this.listening = false;
      if (cb) cb(e);
      cb = null;
    });
    this.server.listen(this.pipe, () => {
      try {
        const tmp = this.file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify({ pipe: this.pipe, token: this.token, pid: process.pid }), { mode: 0o600 });
        fs.renameSync(tmp, this.file);
        this.listening = true;
      } catch (e) {
        this.listening = false;
      }
      if (cb) cb(this.listening ? null : new Error('could not write broker.json'));
      cb = null;
    });
  }

  _connection(sock) {
    if (this.sockets.size >= MAX_CONNECTIONS) return sock.destroy();
    this.sockets.add(sock);
    sock.setEncoding('utf8');
    let buf = '';
    let req = null;
    const hello = setTimeout(() => { if (!req) sock.destroy(); }, 5000); // must say what it wants promptly
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > MAX_MESSAGE) return sock.destroy();
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try { msg = JSON.parse(line); } catch (e) { continue; }
        if (!msg || typeof msg !== 'object') continue;
        if (msg.type === 'permission' && !req) {
          req = this._accept(msg, sock);
          if (!req) return sock.destroy();
        } else if (msg.type === 'timeout' && req && req.state === 'open') {
          req.state = 'expired'; // the hook gave up waiting; the prompt itself is still open
          this.onEvent('expired', req);
        }
      }
    });
    sock.on('close', () => {
      clearTimeout(hello);
      this.sockets.delete(sock);
      if (!req) return;
      this.requests.delete(req.id);
      if (req.state === 'open') {
        req.state = 'closed'; // dropped without a word: answered or cancelled elsewhere
        this.onEvent('closed', req);
      }
    });
  }

  _accept(msg, sock) {
    const sid = typeof msg.session_id === 'string' ? msg.session_id.replace(/[^A-Za-z0-9_-]/g, '') : '';
    const id = typeof msg.id === 'string' ? msg.id.slice(0, 80) : '';
    const ts = Number(msg.ts) || 0;
    if (!sid || !id || !ts || this.requests.has(id)) return null;
    const req = {
      id, sid, ts,
      tool: typeof msg.tool_name === 'string' ? msg.tool_name.slice(0, 200) : '',
      input: msg.tool_input && typeof msg.tool_input === 'object' ? msg.tool_input : {},
      truncated: msg.truncated === true,
      agentId: typeof msg.agent_id === 'string' ? msg.agent_id : null,
      mode: typeof msg.permission_mode === 'string' ? msg.permission_mode : null,
      cwd: typeof msg.cwd === 'string' ? msg.cwd : null,
      entrypoint: typeof msg.entrypoint === 'string' ? msg.entrypoint : null,
      pid: Number(msg.pid) || 0,
      recvTs: Date.now(),
      state: 'open',
      sock,
    };
    this.requests.set(id, req);
    let offer = false;
    try { offer = !!this.policy(req); } catch (e) { offer = false; }
    if (!offer) {
      this._finish(req, 'passed', { type: 'pass', id });
      return req;
    }
    this.onEvent('open', req);
    return req;
  }

  _finish(req, state, msg) {
    req.state = state;
    try { req.sock.write(JSON.stringify(msg) + '\n'); } catch (e) { /* already gone */ }
    // the hook exits on its own; make sure the connection goes away even if it does not
    setTimeout(() => { try { req.sock.destroy(); } catch (e) { /* ignore */ } }, 3000).unref();
  }

  // Send your decision to the waiting hook. Returns false if that request is no longer waiting.
  decide(id, behavior) {
    const req = this.requests.get(id);
    if (!req || req.state !== 'open') return false;
    if (behavior !== 'allow' && behavior !== 'deny') return false;
    req.behavior = behavior;
    this._finish(req, 'decided', { type: 'decision', id, token: this.token, behavior });
    this.onEvent('decided', req);
    return true;
  }

  // Tell a hook to stop waiting without a decision (the prompt was settled another way).
  pass(id) {
    const req = this.requests.get(id);
    if (!req || req.state !== 'open') return false;
    this._finish(req, 'passed', { type: 'pass', id });
    return true;
  }

  // Requests for a session that are still waiting on you, oldest first.
  live(sid) {
    const out = [];
    for (const r of this.requests.values()) if (r.sid === sid && r.state === 'open') out.push(r);
    return out.sort((a, b) => a.ts - b.ts);
  }

  all() {
    return Array.from(this.requests.values()).filter((r) => r.state === 'open');
  }

  stop() {
    this.listening = false;
    for (const s of this.sockets) {
      try { s.destroy(); } catch (e) { /* ignore */ }
    }
    this.sockets.clear();
    this.requests.clear();
    if (this.server) {
      try { this.server.close(); } catch (e) { /* ignore */ }
      this.server = null;
    }
    try {
      const cur = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (cur && cur.token === this.token) fs.unlinkSync(this.file);
    } catch (e) { /* not ours or already gone */ }
    if (this.pipe && process.platform !== 'win32') {
      try { fs.unlinkSync(this.pipe); } catch (e) { /* ignore */ }
    }
  }
}

function safeReaddir(dir) {
  try { return fs.readdirSync(dir); } catch (e) { return []; }
}

module.exports = { Broker };
