'use strict';
// Widget page. Receives the sorted session list from the main process and keeps the DOM in sync.
// All session text is set with textContent - nothing from a transcript is ever parsed as HTML.
(function () {
  const $ = (id) => document.getElementById(id);
  const app = $('app');
  const list = $('list');
  const foot = $('foot');
  const counts = $('counts');
  const beacon = $('beacon');
  const radar = window.radar;

  const BADGE = { permission: 'APPROVE', question: 'QUESTION', plan: 'PLAN', error: 'ERROR', done: 'YOUR TURN', working: 'WORKING', idle: 'IDLE', stalled: 'STALLED' };
  const SECTIONS = [['blocked', 'Blocked on you'], ['turn', 'Your turn'], ['working', 'Working'], ['idle', 'Idle']];
  const MODES = { default: 'manual approvals', acceptEdits: 'auto-accept edits', plan: 'plan mode', auto: 'auto mode', bypassPermissions: 'bypass permissions', dontAsk: 'no prompts' };
  const HOVER_OPEN_MS = 260;
  const HOVER_CLOSE_MS = 140;

  let state = null;
  let firstRender = true;
  let showAllIdle = false;
  let toastText = '';
  let toastTimer = null;
  let lastHeight = 0;
  const rows = new Map(); // id -> row parts
  const heads = new Map(); // group -> section header element
  const prevGroup = new Map(); // id -> group on the previous render
  const prevLevel = new Map(); // id -> escalation level on the previous render
  let escalatedSince = 0; // start of the longest wait among escalated rows (0 = none)
  let moreBtn = null;
  let emptyEl = null;

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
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

  function makeRow(id) {
    const root = el('div', 'row');
    root.setAttribute('role', 'button');
    root.tabIndex = 0;
    const l1 = el('div', 'l1');
    const num = el('span', 'num');
    const proj = el('span', 'proj');
    const ttl = el('span', 'ttl');
    const age = el('span', 'age');
    l1.append(num, proj, ttl, age);
    const l2 = el('div', 'l2');
    const badge = el('span', 'badge');
    const spin = el('span', 'spin');
    const badgeText = el('span');
    badge.append(spin, badgeText);
    const detail = el('span', 'detail');
    l2.append(badge, detail);

    // shown when the row is open (hover / focus): the long version plus where it lives
    const more = el('div', 'more-info');
    const fullText = el('div', 'full');
    const meta = el('div', 'meta');
    more.append(fullText, meta);

    // shown when a hook is waiting on this prompt: exact command + Approve / Deny
    const req = el('div', 'req');
    const reqBox = el('pre', 'req-box');
    const reqNote = el('div', 'req-note');
    const reqBtns = el('div', 'req-btns');
    const approve = el('button', 'btn approve', 'Approve');
    const deny = el('button', 'btn deny', 'Deny');
    const reqHint = el('span', 'req-hint');
    reqBtns.append(approve, deny, reqHint);
    req.append(reqBox, reqNote, reqBtns);

    const x = el('span', 'x', '×');
    x.setAttribute('role', 'button');
    x.title = 'Dismiss until it does something new';
    root.append(l1, l2, more, req, x);

    const r = { id, root, num, proj, ttl, age, badge, spin, badgeText, detail, more, fullText, meta, req, reqBox, reqNote, approve, deny, reqHint, cls: '', since: 0, reqId: '', armedAt: 0, canApprove: false, sent: '', hoverTimer: null, fullWanted: '' };

    root.addEventListener('click', (e) => {
      if (e.target === x) {
        e.stopPropagation();
        radar.dismiss(id);
        return;
      }
      if (req.contains(e.target)) return; // the request area has its own buttons; clicks there never jump
      radar.open(id, { tab: e.shiftKey });
    });
    root.addEventListener('keydown', (e) => {
      if (e.target !== root) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        radar.open(id, { tab: e.shiftKey });
      }
    });
    root.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      radar.rowMenu(id);
    });
    root.addEventListener('animationend', () => root.classList.remove('pulse'));

    // open on hover (after a beat, so sweeping across rows does not make the list jump) or on focus
    const setOpen = (v) => {
      if (root.classList.contains('open') === v) return;
      root.classList.toggle('open', v);
      refreshFull(r);
      fit();
    };
    root.addEventListener('mouseenter', () => {
      clearTimeout(r.hoverTimer);
      r.hoverTimer = setTimeout(() => setOpen(true), HOVER_OPEN_MS);
    });
    root.addEventListener('mouseleave', () => {
      clearTimeout(r.hoverTimer);
      r.hoverTimer = setTimeout(() => { if (!root.matches(':focus-within')) setOpen(false); }, HOVER_CLOSE_MS);
    });
    root.addEventListener('focusin', () => setOpen(true));
    root.addEventListener('focusout', () => { if (!root.matches(':hover')) setOpen(false); });

    const send = (behavior) => (e) => {
      e.stopPropagation();
      if (!r.reqId || r.sent === r.reqId || Date.now() < r.armedAt) return;
      if (behavior === 'allow' && !r.canApprove) return;
      r.sent = r.reqId;
      approve.disabled = true;
      deny.disabled = true;
      setText(r.reqHint, behavior === 'allow' ? 'Approving…' : 'Denying…');
      radar.decide(r.reqId, behavior);
    };
    approve.addEventListener('click', send('allow'));
    deny.addEventListener('click', send('deny'));
    return r;
  }

  function updateRequest(r, s, isTopRequest) {
    const q = s.req;
    r.req.hidden = !q;
    if (!q) {
      r.reqId = '';
      return;
    }
    if (r.reqId !== q.id) {
      r.reqId = q.id;
      r.armedAt = q.armedAt;
      r.reqBox.scrollTop = 0;
    }
    r.canApprove = !!q.canApprove;
    setText(r.reqBox, q.text || '(no details)');
    setText(r.reqNote, q.note || '');
    r.reqNote.hidden = !q.note;
    const sent = r.sent === q.id;
    const armed = Date.now() >= r.armedAt;
    r.approve.disabled = sent || !armed || !q.canApprove;
    r.deny.disabled = sent || !armed;
    if (!sent) {
      let hint = '';
      if (q.more) hint = '+' + q.more + ' more after this';
      else if (isTopRequest && state.approveKey && q.canApprove) hint = state.approveKey;
      setText(r.reqHint, hint);
    }
    if (!armed) setTimeout(() => { if (state) render(); }, Math.max(30, r.armedAt - Date.now() + 20));
  }

  function updateRow(r, s, isTopRequest) {
    const cls = 'row g-' + s.group + ' s-' + s.state + (s.req ? ' has-req' : '') + (s.level ? ' esc-' + s.level : '');
    if (r.cls !== cls) {
      const keep = (r.root.classList.contains('pulse') ? ' pulse' : '') + (r.root.classList.contains('open') ? ' open' : '');
      r.root.className = cls + keep;
      r.cls = cls;
    }
    const showNum = s.n > 0 && !!state.rowKeys;
    r.num.hidden = !showNum;
    if (showNum) {
      setText(r.num, String(s.n));
      r.num.title = state.rowKeys + '+' + s.n + ' jumps here';
    }
    setText(r.proj, s.project);
    setText(r.ttl, s.title);
    let badge = BADGE[s.state] || s.state.toUpperCase();
    if (s.state === 'permission' && s.inferred) badge = 'APPROVE?';
    if (s.state === 'working' && s.maybe) badge = 'WORKING?';
    if (s.state === 'idle' && s.seen) badge = 'SEEN';
    setText(r.badgeText, badge);
    r.spin.hidden = s.state !== 'working';
    let detail = s.detail || '';
    if (s.state === 'done' && s.bg) detail = '(' + s.bg + ' background task' + (s.bg === 1 ? '' : 's') + ') ' + detail;
    setText(r.detail, detail);
    r.since = s.group === 'idle' ? s.activityTs : s.since;

    // long version: skipped when the request box already shows the exact command
    let full = s.req ? '' : (s.full || '');
    if (s.maybe) full = (full ? full + '\n' : '') + 'Running for a while. It may be waiting for approval.';
    if (s.state === 'working' && s.lastPrompt) full = (full ? full + '\n' : '') + 'You asked: ' + s.lastPrompt;
    r.fullWanted = full;
    refreshFull(r);
    const bits = [];
    if (s.cwd) bits.push(s.cwd);
    if (s.branch) bits.push(s.branch);
    if (s.mode && MODES[s.mode]) bits.push(MODES[s.mode]);
    setText(r.meta, bits.join('  ·  '));
    r.meta.hidden = !bits.length;

    updateRequest(r, s, isTopRequest);
  }

  // The long text is worth showing when it says more than the one-line summary already does:
  // either it is different, or the summary line is cut off with an ellipsis.
  function refreshFull(r) {
    const full = r.fullWanted || '';
    const cut = r.detail.scrollWidth > r.detail.clientWidth + 1;
    const show = !!full && (full !== r.detail.textContent || cut);
    setText(r.fullText, show ? full : '');
    r.fullText.hidden = !show;
  }

  function sectionHead(group, label, n) {
    let h = heads.get(group);
    if (!h) {
      h = el('div', 'sec k-' + group);
      h.append(document.createTextNode(label + ' '), el('span'));
      heads.set(group, h);
    }
    setText(h.lastChild, String(n));
    return h;
  }

  function renderCounts(c) {
    const defs = [['blocked', c.blocked, 'blocked on you'], ['turn', c.turn, 'your turn'], ['working', c.working, 'working']];
    while (counts.children.length < defs.length) {
      const chip = el('span', 'chip');
      chip.append(el('i'), el('b'));
      counts.append(chip);
    }
    defs.forEach((d, i) => {
      const chip = counts.children[i];
      const hot = d[0] === 'blocked' && escalatedSince > 0;
      const cls = 'chip k-' + d[0] + (d[1] ? '' : ' zero') + (hot ? ' hot' : '');
      if (chip.className !== cls) chip.className = cls;
      // escalated: "4 · 6m" = four blocked, the longest has waited six minutes
      setText(chip.lastChild, String(d[1]) + (hot ? ' \u00b7 ' + fmtAge(Date.now() - escalatedSince) : ''));
      chip.title = d[1] + ' ' + d[2] + (hot ? ', longest wait ' + fmtAge(Date.now() - escalatedSince) : '');
    });
    const kind = c.blocked ? 'blocked' : c.turn ? 'turn' : c.working ? 'working' : 'idle';
    const bc = 'beacon k-' + kind;
    if (beacon.className !== bc) beacon.className = bc;
    app.classList.toggle('alert', c.blocked > 0);
  }

  function beep() {
    try {
      const ctx = beep.ctx || (beep.ctx = new AudioContext());
      const t = ctx.currentTime;
      [[660, 0], [880, 0.14]].forEach(([f, d]) => {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = 'sine';
        o.frequency.value = f;
        g.gain.setValueAtTime(0.0001, t + d);
        g.gain.exponentialRampToValueAtTime(0.12, t + d + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.13);
        o.connect(g).connect(ctx.destination);
        o.start(t + d);
        o.stop(t + d + 0.15);
      });
    } catch (e) { /* no audio device */ }
  }

  function renderFooter() {
    let text = '';
    let cls = '';
    if (toastText) {
      text = toastText;
      cls = 'toast';
    } else if (state && !state.demo && !state.hooks.installed) {
      text = 'Approval alerts are approximate. Click to add the status hooks for exact ones.';
      cls = 'action';
    } else if (state && !state.demo && state.hooks.outdated) {
      text = 'Click to update the status hooks. Approve / Deny buttons need the new version.';
      cls = 'action';
    } else if (state && state.hooks.disabled) {
      text = 'Hooks are switched off in Claude settings (disableAllHooks), so alerts are approximate.';
    }
    foot.hidden = !text;
    if (foot.className !== cls) foot.className = cls;
    setText(foot, text);
  }

  function render() {
    if (!state) return;
    app.classList.toggle('collapsed', !!state.collapsed);

    const wanted = [];
    const seen = new Set();
    let newlyBlocked = false;
    const byGroup = { blocked: [], turn: [], working: [], idle: [] };
    for (const s of state.sessions) (byGroup[s.group] || byGroup.idle).push(s);
    const topReq = state.sessions.find((s) => s.req);

    // escalation: anything blocked for a long time makes the whole widget louder
    let louder = false;
    escalatedSince = 0;
    for (const s of state.sessions) {
      if (!s.level) continue;
      if (!escalatedSince || s.since < escalatedSince) escalatedSince = s.since;
      if (s.level > (prevLevel.get(s.id) || 0) && !firstRender) louder = true;
    }
    app.classList.toggle('esc', escalatedSince > 0);
    renderCounts(state.counts); // the blocked chip also carries the longest wait

    for (const [group, label] of SECTIONS) {
      let items = byGroup[group];
      if (!items.length) continue;
      wanted.push(sectionHead(group, label, items.length));
      let hidden = 0;
      if (group === 'idle' && !showAllIdle && items.length > state.maxIdleShown) {
        hidden = items.length - state.maxIdleShown;
        items = items.slice(0, state.maxIdleShown);
      }
      for (const s of items) {
        let r = rows.get(s.id);
        if (!r) {
          r = makeRow(s.id);
          rows.set(s.id, r);
        }
        updateRow(r, s, s === topReq);
        if (group === 'blocked' && prevGroup.get(s.id) !== 'blocked' && !firstRender) {
          r.root.classList.add('pulse');
          newlyBlocked = true;
        }
        seen.add(s.id);
        wanted.push(r.root);
      }
      if (group === 'idle' && (hidden || showAllIdle) && byGroup.idle.length > state.maxIdleShown) {
        if (!moreBtn) {
          moreBtn = el('button', 'more');
          moreBtn.addEventListener('click', () => {
            showAllIdle = !showAllIdle;
            render();
          });
        }
        setText(moreBtn, showAllIdle ? 'Show fewer' : '+ ' + hidden + ' more idle');
        wanted.push(moreBtn);
      }
    }
    if (!state.sessions.length) {
      if (!emptyEl) {
        emptyEl = el('div', 'empty');
        emptyEl.append(el('b', '', 'No active Claude sessions'), document.createTextNode('Start one in VS Code and it shows up here.'));
      }
      wanted.push(emptyEl);
    }

    // reconcile without rebuilding (keeps spinners, hover state and scroll positions steady)
    wanted.forEach((node, i) => {
      if (list.children[i] !== node) list.insertBefore(node, list.children[i] || null);
    });
    while (list.children.length > wanted.length) list.lastChild.remove();
    for (const [id, r] of Array.from(rows.entries())) {
      if (!seen.has(id)) {
        clearTimeout(r.hoverTimer);
        rows.delete(id);
      }
    }

    prevGroup.clear();
    prevLevel.clear();
    for (const s of state.sessions) {
      prevGroup.set(s.id, s.group);
      prevLevel.set(s.id, s.level || 0);
    }
    if ((newlyBlocked || louder) && state.sound) beep();
    firstRender = false;
    renderFooter();
    tickAges();
    fit();
  }

  function tickAges() {
    const now = Date.now();
    for (const r of rows.values()) setText(r.age, fmtAge(now - r.since));
    if (escalatedSince && state) renderCounts(state.counts);
  }

  // Ask the main process to size the window to the content (it clamps to the screen).
  function fit() {
    requestAnimationFrame(() => {
      let h;
      if (app.classList.contains('collapsed')) h = 40;
      else h = 38 + list.scrollHeight + (foot.hidden ? 0 : foot.offsetHeight) + 2;
      if (h !== lastHeight) {
        lastHeight = h;
        radar.resize(h);
      }
    });
  }

  $('btn-collapse').addEventListener('click', () => radar.toggleCollapse());
  $('btn-menu').addEventListener('click', () => radar.menu());
  foot.addEventListener('click', () => {
    if (foot.classList.contains('action')) radar.installHooks();
  });

  radar.onState((s) => {
    state = s;
    render();
  });
  radar.onToast((text) => {
    toastText = String(text || '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastText = '';
      renderFooter();
      fit();
    }, 4500);
    renderFooter();
    fit();
  });
  setInterval(tickAges, 1000);
  radar.ready();
})();
