'use strict';
// Decides when a desktop notification is due for sessions that are blocked on you.
//
//   - a session becomes blocked while the widget is hidden          -> notify
//   - a blocked session crosses an escalation level (5 min, 15 min)  -> notify
//   - it is still blocked `repeatMinutes` after the last notice      -> notify again
//
// However many sessions are due, there is one notification, and it summarises everything that is
// blocked right now. No Electron in here so it can be tested with plain Node.
const { fmtAge, clip } = require('./util');

const KIND = { permission: 'Approve', question: 'Question', plan: 'Plan review', error: 'Error' };
const MIN_GAP_MS = 20000; // never two notifications closer together than this

class Escalator {
  constructor(opts) {
    this.repeatMs = Math.max(0, Number(opts && opts.repeatMinutes) || 0) * 60000;
    this.records = new Map(); // "<session>|<blocked since>" -> { level, lastToast, fresh }
    this.lastShown = 0;
    this.owed = false; // something came due inside the minimum gap: show it once the gap has passed
  }

  // sessions: the engine's sorted rows. ctx: { now, widgetVisible, notify }
  // Returns null, or { title, body, targetId } to show now.
  step(sessions, ctx) {
    const now = ctx.now;
    const blocked = sessions.filter((s) => s.group === 'blocked');
    const live = new Set();
    let due = this.owed;
    for (const s of blocked) {
      const key = s.id + '|' + s.since;
      live.add(key);
      let rec = this.records.get(key);
      if (!rec) {
        rec = { level: 0, lastToast: 0, fresh: true };
        this.records.set(key, rec);
      }
      if (rec.fresh) {
        rec.fresh = false;
        if (!ctx.widgetVisible) due = true;
      }
      const level = s.level || 0;
      if (level > rec.level) {
        rec.level = level;
        due = true;
      } else if (level >= 1 && this.repeatMs > 0 && rec.lastToast && now - rec.lastToast >= this.repeatMs) {
        due = true;
      }
    }
    for (const k of Array.from(this.records.keys())) if (!live.has(k)) this.records.delete(k);
    if (!blocked.length) {
      this.owed = false;
      return null;
    }
    if (!due) return null;
    if (!ctx.notify) {
      // notifications are off: remember the time so turning them on later does not fire a backlog
      for (const rec of this.records.values()) rec.lastToast = now;
      this.owed = false;
      return null;
    }
    if (now - this.lastShown < MIN_GAP_MS) {
      this.owed = true;
      return null;
    }
    this.owed = false;
    this.lastShown = now;
    for (const rec of this.records.values()) rec.lastToast = now; // one notice covers them all
    return compose(blocked, now);
  }
}

function line(s, now) {
  const wait = now - s.since;
  return s.project + ': ' + (KIND[s.state] || 'Blocked') + (wait >= 60000 ? ' · ' + fmtAge(wait) : '');
}

function compose(blocked, now) {
  const top = blocked[0];
  if (blocked.length === 1) {
    const wait = now - top.since;
    const title = top.project + ' needs you' + (wait >= 60000 ? ' (waiting ' + fmtAge(wait) + ')' : '');
    const body = (KIND[top.state] || 'Blocked') + (top.detail ? ': ' + top.detail : '');
    return { title: clip('Claude Radar: ' + title, 62), body: clip(body, 240), targetId: top.id };
  }
  // longest wait first in the text, whatever the widget's own ordering is
  const byWait = blocked.slice().sort((a, b) => a.since - b.since);
  const lines = byWait.slice(0, 3).map((s) => line(s, now));
  if (byWait.length > 3) lines.push('and ' + (byWait.length - 3) + ' more');
  return {
    title: clip('Claude Radar: ' + blocked.length + ' sessions are blocked on you', 62),
    body: lines.join('\n').slice(0, 250),
    targetId: top.id,
  };
}

module.exports = { Escalator, MIN_GAP_MS };
