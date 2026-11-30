# Claude Radar

A small always-on-top widget for the top-right of your screen. It lists every active Claude Code
session on this PC (VS Code extension tabs and terminal sessions alike), floats the ones that need
you to the top, and lets you approve or deny permission prompts without leaving what you are doing.

## Install or update (Windows)

1. Put this folder somewhere permanent. Updating: unzip over the old folder.
2. Double-click **Install.cmd**. It closes a running copy, updates the hooks and starts the new one.
3. Answer the one question (start with Windows? Enter = yes).

Needs Node.js on PATH. The first run downloads Electron (about 120 MB).

What the installer changes outside this folder:

| What | Where | Undo |
| --- | --- | --- |
| 7 hook entries (a backup of the file is saved first) | `%USERPROFILE%\.claude\settings.json` | `Uninstall.cmd` or tray menu |
| Hook script, event logs, widget settings | `%USERPROFILE%\.claude-radar\` | delete the folder |
| Start-with-Windows entry (only if you said yes) | Windows startup apps | tray menu or `Uninstall.cmd` |

Later: **Start Claude Radar.cmd** starts it by hand. **Uninstall.cmd** removes the hooks and the
startup entry.

## Reading it

Sessions are grouped, most urgent first:

| Group | Badge | Meaning |
| --- | --- | --- |
| Blocked on you | `APPROVE` | Claude is stopped at an approve/deny prompt |
| | `QUESTION` | Claude asked you something (or an MCP server wants input) |
| | `PLAN` | A plan is waiting for your review |
| | `ERROR` | The turn died on an API error (rate limit and so on) |
| Your turn | `YOUR TURN` | Claude finished and is waiting for your next message |
| Working | `WORKING` | Busy. Nothing for you to do |
| Idle | `IDLE` / `SEEN` | Open, nothing pending (or you already looked at it) |

Inside "Blocked on you": approvals first (one click and that agent is moving again), then
questions and plans, then errors. Within each, whoever has waited longest is on top.

A `?` on a badge (`APPROVE?`, `WORKING?`) means the state was inferred from the transcript rather
than reported by a hook.

## Approve / Deny from the widget

When Claude Code asks for permission, the row shows the exact command (or the file and the start of
the change for edits) with **Approve** and **Deny**.

- **Approve** allows that one call. It never adds an "always allow" rule, and your deny rules in
  Claude Code still win.
- **Deny** refuses it and tells Claude to stop and wait for you.
- The prompt in VS Code or the terminal stays live the whole time. Answer in either place.
- Buttons are disabled for the first second after a prompt appears, so a prompt popping in under
  your cursor cannot be approved by accident.
- A command too long to show in full cannot be approved here. Open it in the editor.
- Questions and plans have no buttons: they need a real answer in the editor. Click the row.
- Headless sessions (`claude -p`, SDK scripts) are left alone and keep Claude Code's own behaviour.
- After 2 hours an unanswered prompt loses its buttons (the row stays red). Click through instead.
- Tray menu > "Approve / Deny buttons in the widget" turns the whole feature off.

How it works: the permission hook connects to the widget over a private local pipe and waits. The
pipe name and a one-time token live in `%USERPROFILE%\.claude-radar\broker.json`, which only your
account can read. The hook prints a decision only when the widget sends one with that token, and the
widget sends one only on your click or the approve hotkey. Widget closed, timed out, any error: the
hook prints nothing and Claude Code's own prompt is in charge.

## Escalation

A session that stays blocked gets harder to miss:

- **After 5 minutes**: the row pulses with a bright outline, its wait time turns into a solid red
  pill, the widget border pulses, and the red counter in the header shows the longest wait
  (`4 · 6m` = four blocked, the longest for six minutes). The tray icon blinks.
- **After 15 minutes**: the row pulses faster and brighter.
- **Notifications**: you get one Windows notification when a wait crosses 5 minutes, another at
  15, then a reminder every 30 minutes while it is still blocked. If the widget is hidden, you
  also get one the moment a session becomes blocked. Several sessions at once are rolled into a
  single notification, longest wait first. Clicking it shows the widget and jumps to the session.
- With "Play a sound" on, the beep repeats at each step.

Only "Blocked on you" escalates. "Your turn" never nags. Both the escalation and the notifications
have switches in the tray menu, and the timings are in the settings file.

## Controls

- **Click a row**: brings the VS Code window for that project to the front. A finished session is
  marked seen.
- **Hover a row** (or tab to it): shows the full command, question or last message, what you asked,
  and the folder, branch and permission mode.
- **Ctrl+Alt+1 to 9**: jump to the row with that number. Numbers are shown on the rows.
- **Ctrl+Alt+J**: jump to the top thing that needs you.
- **Ctrl+Alt+Y**: approve the top request. Only works while the widget is open and the command has
  been on screen for a moment.
- **Shift+click** (or right-click > Open the exact Claude tab): also asks VS Code to focus that
  session's tab. Sessions living in the VS Code sidebar open as an editor tab instead, which is why
  this is not the default. Tray menu has a switch to make it the default.
- **x on a row** (hover): hide it until it does something new.
- **Drag the header** to move it. The position is remembered.
- **Chevron**: collapse to a one-line bar with just the counts.
- **Tray icon**: its color is the most urgent state (red / amber / blue / grey). Click to show or
  hide, right-click for the menu.

Row hotkeys are only registered while that row exists, so unused combinations stay free for other
apps.

## How it knows

Three sources, all local files:

1. **Hooks** (exact). Claude Code runs `~/.claude-radar/hook.js` on SessionStart, UserPromptSubmit,
   PermissionRequest, Notification, Stop, StopFailure and SessionEnd. The script appends a trimmed
   copy of the event to `~/.claude-radar/events/<session>.jsonl` and always exits 0. All but
   PermissionRequest and SessionEnd run in the background.
2. **Transcripts** (context and fallback). `~/.claude/projects/<project>/<session>.jsonl` gives the
   title, the current tool, interrupts and answered prompts. Sessions with no hook data yet are
   judged from this alone.
3. **Live-session files**. `~/.claude/sessions/` and `~/.claude/ide/*.lock` tell it which sessions
   still have a running process and which folders are open in an editor, so closed sessions drop off.

Nothing leaves the machine. The widget never writes inside `~/.claude` except the hook entries in
`settings.json`.

## Known gaps

- Claude Code does not report the moment you answer a prompt in the editor, and it does not cancel
  the waiting hook either (checked against Claude Code 2.1.332). A prompt you answer in the editor
  within about 6 seconds clears here on its own. One you answer later clears when the tool finishes,
  so a slow approval of a long-running command stays red, with buttons, until that command ends.
  Clicking a button on such a stale prompt does nothing to Claude and clears the row.
- Permission alerts in the VS Code extension need Claude Code 2.1.233 or later. On older versions
  the row still turns red but only clears when the transcript moves.
- Sessions already running when the hooks are installed or updated usually pick them up on their
  own. If one keeps showing a `?` badge, shows no buttons, or ignores a click, restart that session.
- Only sessions on this PC are listed. Sessions on other machines or inside WSL/dev containers
  write their files elsewhere.

## Settings

`%USERPROFILE%\.claude-radar\config.json` (tray menu > Open settings file; restart to apply):

| Key | Default | Meaning |
| --- | --- | --- |
| `approveButtons` | `true` | Approve / Deny in the widget |
| `approveHotkey` | `Control+Alt+Y` | Approves the top request. Empty string turns it off |
| `rowHotkeys` | `Control+Alt` | Modifier for the 1 to 9 row hotkeys. Empty string turns them off |
| `hotkey` | `Control+Alt+J` | Jump to what needs you. Empty string turns it off |
| `escalateAfterMinutes` | `5` | Blocked this long: louder. Three times this: louder still. `0` = off |
| `escalateRepeatMinutes` | `30` | Reminder notification interval while still blocked. `0` = no reminders |
| `notifications` | `true` | Desktop notifications (widget hidden, long waits) |
| `jumpToTab` | `false` | Clicking a row also opens the exact Claude tab |
| `sound` | `false` | Beep when a session becomes blocked |
| `width` | `340` | Widget width in pixels |
| `maxIdleShown` | `3` | Idle rows shown before "+ N more" |
| `showWithinHours` | `12` | Sessions silent longer than this are dropped (running ones always stay) |
| `doneAttentionMinutes` | `120` | How long a finished session stays in "Your turn". `0` = until you look |
| `closedGraceMinutes` | `15` | Finished sessions with no open editor window hide after this |
| `ideCommand` | `""` | Editor CLI to use instead of auto-detect, e.g. `cursor` |

## If something looks wrong

Tray menu > **Save diagnostics** writes `diagnostics.json` (what it found, each session's hook and
transcript state, waiting requests, no message contents beyond short snippets). That file is what to
look at, or send.

If a permission prompt ever fails to appear in the editor while the widget is running, turn off
"Approve / Deny buttons in the widget" in the tray menu and send the diagnostics.

## Development

```
npm test          state engine, hook script, hook-to-widget protocol and settings-merge tests (plain Node)
npm run demo      the widget on fake sessions in every state, with one live request to try the buttons
npx electron test/ui-smoke.js     click-through test of the real window on demo data
npx electron test/live-smoke.js   plays a live session with real waiting hooks into the real window
npx electron test/hotkey-smoke.js real key presses (X11 + python-xlib only)
```

Layout: `main.js` (window, tray, hotkeys, the one place decisions are sent from), `lib/engine.js`
(discovery + polling), `lib/broker.js` (pipe between widget and waiting hooks), `lib/escalation.js`
(when to notify), `lib/events.js` (hook
events), `lib/transcript.js` (transcript reader), `lib/resolve.js` (state + priority rules),
`lib/hooks-config.js` (settings.json merge), `hook/hook.js` (the hook), `renderer/` (the UI).
