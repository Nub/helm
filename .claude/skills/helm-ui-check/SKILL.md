---
name: helm-ui-check
description: Check a Helm change in a real browser without touching the live service. Starts and stops a scratch Helm server with a safe environment (own data dir, free port, no live-service variables), takes logged-in screenshots of routes at iPhone and desktop sizes in the dark theme with a layout audit, drives phone emulation (safe areas, home-screen mode, touch, a simulated iOS keyboard), and runs a scripted Claude stand-in so agents, worklists and tasks appear without a real model. Use it whenever you change anything in web/src or the API the UI reads, before you post screenshots or ask for review.
---

# helm-ui-check

Everything you need to see a Helm change working, in four scripts with no npm dependencies (Node 24 and the
Chromium on PATH). Do not write your own scratch server or puppeteer script in /tmp; extend these instead.

Run every command from inside your worktree. `S` below is this folder's `scripts/`:

```bash
S="$(git rev-parse --show-toplevel)/.claude/skills/helm-ui-check/scripts"
```

If `node` is not found, put Helm's Node on PATH first as CLAUDE.md says.

## 1. Start a scratch server

```bash
node "$S/scratch.mjs" start --seed demo            # empty data plus one project "Demo"; Claude disabled
node "$S/scratch.mjs" start --claude fake --seed demo   # with the scripted Claude stand-in (section 4)
node "$S/scratch.mjs" start --copy-db /path/to/helm.db  # a consistent copy of a real database (safe while it is open)
```

- It prints the instance as JSON: `url`, `token`, `cookie`, `pid`, `dir`, `log`, and `project` (the first project's id).
- The name defaults to your worktree's folder name, so agents in different worktrees never collide. Pass `--name N`
  for a second server of your own. State lives in `<tmp>/helm-ui-check-<uid>/<name>/` (data, projects, server.log).
- The server runs **your worktree's code** (`--repo DIR` to change) and builds `web/dist` first if it is missing.
  After changing web code, rebuild (`npm run build`, or `start --build`) and reload: no restart needed.
  After changing server code, `stop` then `start` (the data is kept).
- Its environment is built from nothing: only PATH, HOME, LANG and its own `HELM_*`. Nothing from the live service
  leaks in (`HELM_DATA`, `HELM_LAN_NO_LOGIN`, `HELM_TRUST_PROXY_SIGNIN`, live-update variables). It refuses a data dir
  that overlaps the live one, binds 127.0.0.1 on a free port (`--lan --port 9000` to reach it from a phone on the
  home network; 9000 is open in the firewall), and `--claude none` (the default) means agents fail to start
  instead of spending real model time.
- `--split` runs the runner and the web service as two processes (server/runner.ts), as production does with
  `helm.service` and `helm-web.service`. Use it only when the check is about the split (agents surviving a web restart,
  commands queued while the runner is down); everything else stays in the default one-process mode.
  `restart --part web|runner` restarts one half while the other keeps running; `stop --part web|runner` stops one
  half (start it again with `restart`). The runner logs to `runner.log` next to `server.log`.
- `--gate NAME` runs it behind a sign-in gate (`HELM_TRUST_PROXY_SIGNIN`): no passphrase, pages show the gate login page; setup calls send `X-Helm-Signed-In`. Not with `--lan`.
- `--fresh` wipes this instance's data first. `--env K=V` adds a variable (e.g. `HELM_DEBUG=1`).
- Starting a running instance is a no-op that prints it again.

```bash
node "$S/scratch.mjs" status          # JSON with running true/false and the last log lines; exit 1 if not running
node "$S/scratch.mjs" list            # all your instances
eval "$(node "$S/scratch.mjs" env)"   # HUC_URL, HUC_TOKEN, HUC_DIR, HUC_LOG for curl and your own scripts
node "$S/scratch.mjs" stop            # kills only the process group it started (checked by PID and data dir); idempotent
node "$S/scratch.mjs" stop --purge    # and removes its data. Do this when your task is done.
```

## 2. Screenshots at phone and desktop size

```bash
node "$S/shoot.mjs" --routes '#/,#/p/{project},#/p/{project}/spec' --devices phone,desktop
```

- Logged in with the instance's cookie, dark theme (`--theme light` only when the work is about theming).
- `{project}` becomes the first project's id. Routes are the hash routes of the app (`#/p/<id>/tasks/<task id>` ...).
- One JSON line per shot: `file`, `errors` (page exceptions and console errors; exit code 1 if any) and `audit`:
  horizontal overflow, elements wider than the screen, inputs under 16 px (iOS zooms on focus), tap targets under
  32 px, fixed and sticky layers, `clipped` (text cut off by its box with no ellipsis, line clamp or fade) and `overlaps`
  (visible text drawn over other text in the page's own flow; sticky bars, sheets, closed <details> and
  screen-reader-only text are left out). Read the audit as well as the picture.
- Devices: `phone` (390x844, the size CLAUDE.md asks for), `iphone15` (393x852), `promax` (430x932), `se` (375x667),
  `ipad` (820x1180), `desktop` (1280x900; reports a mouse, so `(pointer: fine)` features such as drag handles show), `laptop` (1024x768, a mouse too). Phones render at their real pixel ratio, in home-screen mode with the
  notch and home-indicator safe areas applied.
- `--out DIR` (default `<instance>/shots`), `--full` for the whole page, `--wait MS` after load, `--no-audit`.
- For a before/after: take the "before" from the base commit in another worktree with `--name before`, the "after"
  from yours, same routes and devices, then post_preview kind "compare".

## Idle cost: frames and paints while nobody touches the page

```bash
node "$S/idle.mjs" --routes '#/,#/p/{project}/work' --devices desktop,phone --secs 30 --settle 32000 --out before.json
```

- Loads each route, waits `--settle` ms, then traces the whole browser for `--secs` with nothing touched. One JSON line
  per page: `framesPerSec` (compositor frames drawn), `paintsPerSec` (main-thread paint phases), ms per second of
  `paintMs`, `rasterMs`, `compositeMs`, `gpuMs` (viz drawing; software here, as Chromium runs `--disable-gpu`),
  `styleMs`, `layoutMs`, and `animations`: the CSS animations still running, which is what keeps a page drawing.
- An idle page should draw 0 frames. The working pulses stop after 30 s without input (`web/src/motion.ts`,
  `html.still`), so `--settle 32000` measures the idle state and `--settle 2000` the active one.
- `--css '...'` injects a style sheet first, to try a fix without a rebuild (`*{animation:none!important}`).
- Pages need something live to show: start with `--claude fake` and send `HANG` so a builder stays working.

## 3. Phone interaction: taps, swipes, the keyboard

For anything beyond a still picture, write a short script against `browser.mjs`:

```bash
eval "$(node "$S/scratch.mjs" env)"
cat > "$HUC_DIR/phone.mjs" <<EOF
import { launch } from '$S/browser.mjs';
import { readInstance, defaultName } from '$S/scratch.mjs';
const inst = readInstance(process.env.HUC_NAME ?? defaultName());
const b = await launch();
const p = await b.page({ device: 'phone', base: inst.url, cookie: inst.cookie });
await p.go('#/p/' + inst.project);
console.log(await p.keyboard('textarea'));   // tap the field, raise a 336 px iOS keyboard, report what is visible
await p.type('Hello');                        // real input events
await p.shot(inst.dir + '/shots/keyboard.png');
await p.hideKeyboard();
await p.swipe(195, 700, 200);                 // finger drag: scrolls, and touchmove handlers see it
await p.tap('nav.tabs a[href\$="/spec"]');   // touch tap (touch events, then the click)
console.log(await p.audit(), p.errors);
await b.close();
EOF
node "$HUC_DIR/phone.mjs"
```

Page methods: `go(route)`, `waitFor(selector)`, `shot(path, {full})`, `tap(sel)`, `click(sel)`, `type(text)`,
`press('Enter')`, `swipe(x, y0, y1)`, `keyboard(sel, height)`, `pan(px)`, `kbReport()`, `rotate()`, `hideKeyboard()`, `audit()`, `eval(fn, ...args)`,
`throttle(rate)` (CPU slowdown, 4 = a mid phone), `timed(input, settled)` (ms from the first touch to the first changed frame or pressed look, and to `settled()` true: tap-to-feedback timing), `front()` (bring the tab forward: the others get visibilitychange to hidden), `back()` (the Back button; a page in the
back/forward cache returns with pageshow persisted), `send(cdpMethod, params)` for anything else, and `errors`.
`go()` also takes an absolute `http:`, `data:` or `about:` URL (a stand-in for another site or a sign-in gate). `b.page()` options: `device`, `theme`, `standalone`, `timezone` (an IANA zone the page runs in; `shoot.mjs --tz America/Los_Angeles`)
(home-screen mode, default on for phones), `keyboard` (the simulated keyboard, default on for phones).

`keyboard()` reports `fieldVisible`, the send button's position and whether it is visible, `fieldFontPx`, and what
covers the field, within the visible band `[offsetTop, offsetTop + height]`. The simulated keyboard shrinks
`visualViewport` and leaves the layout viewport alone, as iOS does, and brings the focused field above it: it scrolls
the page, and where the page cannot scroll (a sheet open, body locked) it pans the visual viewport (`offsetTop`), as iOS
does. `pan(px)` sets that pan by hand (the "page offset shift" case), `kbReport()` reports without moving anything,
`rotate()` turns the device (the keyboard takes its landscape height, `kbLand`). A `shot()` while the keyboard is up
draws it, and hatches what a pan put above the screen: Chromium does not move the picture for a fake pan.

**What this is not.** It is Chromium (Blink) with an iPhone's size, user agent, safe areas and touch: it catches
layout, overflow, tap-target, keyboard-band and touch-handler problems. It is not WebKit: Safari-only rendering,
`100vh`/`dvh` toolbar behaviour, rubber-band scrolling, the real keyboard's accessory bar, `position: fixed` during
keyboard scroll, and `display-mode: standalone` (not emulated; `navigator.standalone` is) still need a real iPhone.
When a change depends on those, say so in your report and ask for a check on the phone.

**Notifications.** `b.grant(url, ['notifications'])` allows them without a prompt; the app's own Enable button then
subscribes through Chromium's real push service, and the server's pushes really arrive. `b.worker(url)` attaches to
the origin's newest service worker: `(await b.worker(url)).eval(fn)` runs in it, e.g. list
`self.registration.getNotifications()`, or tap one by dispatching `new NotificationEvent('notificationclick', { notification })`
(override `ev.waitUntil` to await it). Stub `self.clients.matchAll` / `openWindow` there to act out iOS, where a
Home Screen app's worker may find no window and open start_url.

## 4. The Claude stand-in

`start --claude fake` points the server at `fake-claude.mjs`, which speaks the Agent SDK's stream-json protocol and
calls Helm's MCP tools for real, so tasks, worklists, previews, journal entries and transcripts appear as with a real
agent, at no cost. Drive it by messaging the director:

```bash
eval "$(node "$S/scratch.mjs" env)"
C=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$HUC_DIR/instance.json')).cookie)")
PR=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$HUC_DIR/instance.json')).project)")
curl -s -H "cookie: $C" -H 'content-type: application/json' -d '{"text":"DEMO: start the work."}' "${HUC_URL}api/projects/$PR/message"
```

- The director never starts agents: it schedules or starts tasks whose description carries a `FAKE-*` marker, and Helm
  starts a fresh builder (Builder A, B, …) for each, whose brief quotes that description; the stand-in plays the part
  the marker names, finishes with complete_task, and Helm settles the task and closes the builder.
- `DEMO ...`: the director creates an active task and logs a decision; its builder works a
  five-step worklist with Read/Edit/Bash calls in its transcript (about 3.5 s per call), posts a preview and completes.
- `PLAN ...`: the director creates a planning task and asks the user a question (shows on Needs you).
- `LONG ...`: the director posts a 2,600-character thread post and gives a reply as long (no brevity note or refusal follows;
  the log's `long-post` line shows the post's tool result).
- `FAIL ...`: the director creates a task whose builder stops with an error after one step: a
  usage limit as Claude Code reports it (`FAIL`), or its process exits with code 1 (`FAIL crash`). For agents that stop
  with an error (Needs you, the Agents badge).
- `HANG ...`: the director starts a task whose builder does one step, then stays mid-turn and silent until it is
  interrupted (a hung agent, server/watchdog.ts). Poke it (`POST /api/tasks/<id>/poke`): its next turn reports and
  completes the task.
- `ASK-PERMISSION ...`: the director asks to run `rm -rf build` (a permission prompt, flagged dangerous so it goes to
  the user), waits for the answer and replies "Permission answer: allow" or "deny".
- An interjection on the task is relayed to its builder, which handles it first; a paused task makes it stop.
- Dashboards: make a scratch game repository with `node "$S/dash-repo.mjs" "$HUC_DIR/projects/game"`, open it as a project
  (`POST /api/projects` with `{"mode":"existing","path":...}`), then New dashboard (or `POST /api/projects/<id>/dashboards`
  with a description): the director builds a bar chart, a three-picture gallery and an expensive number by running the
  repository's real recipes, and marks it ready. `DASHWORK forest` (or `cave`, `desert`, `readme`, `profile`) starts a
  task whose builder changes that one input in a worktree, merges it and refreshes exactly the tiles complete_task names.
- Releases: on such a repository, send the director `RELEASE-RECIPE` (it proposes a one-bundle recipe with publish
  steps as a card in the Release recipe discussion; Apply it), Test build on the Releases page (Helm makes a task and a
  builder makes the bundle from a clean checkout and reports it), then Cut release (`POST /api/projects/<id>/releases`): the director writes the change log,
  a builder Helm starts builds from a clean checkout and attaches the file, and the director, told it is done, finishes (tag `v<version>`). Answering
  Publish on the confirmation makes the director publish into the project's `published/` folder.
- `FANOUT`: four scheduled tasks touching separate files, a builder each (Setup's "Builders at once" at a time). With
  "Subagents per builder" above 0 the builder of the one in three parts starts three subagents (Agent calls through
  Helm's PreToolUse hook, `task_started`/`task_progress`/`task_notification`, usage per subagent); at 0 it does them itself. The log's `fan-task` and
  `fan-complete` lines time it. Set the limit first: `PATCH /api/projects/<id>/settings {"builder_subagents":"0"}`.
- `WAITS`: two scheduled tasks, a builder each: a two-minute build in the background under a heavy claim on this
  machine with light work filling the wait, then two heavy jobs at once on two hosts. Add the second host first:
  `POST /api/hosts {"name":"buildbox","ssh_target":"build@192.0.2.10","projectId":"<id>"}`. The log's `bash-start`,
  `bash-end` and `waits-complete` lines time it; the task card lists each running command with its host.
- `HOSTJOB`: two scheduled tasks needing this machine's heavy slot (`HELM_RESOURCE=heavy`): the first renders for two
  minutes printing `HELM-PROGRESS` (`FAKE_JOB_MS` changes it); the second's command is parked, Helm runs it itself when the
  slot frees and wakes its builder with the result. The log's `hostjob-parked` and `hostjob-woken` lines show it.
- `BASELINE`: the director declares a perf baseline (set_baseline, `demo-perf`) and schedules one task; its builder
  calls get_baseline, Helm measures it once in a clean workspace on this machine and wakes it, and its second ask returns
  the stored result with nothing run. The log's `baseline-first` and `baseline-second` lines show it; Setup lists it.
- `RULES`: the director declares a command rule and a finish rule (set_rule) and schedules one task; its builder's
  `npm test` is refused by the command rule, and its complete_task by the finish rule until it posts a chart. The log's
  `rules-command`, `rules-finish` and `rules-complete` lines show it; Setup › Rules lists both with their counts.
- `IDLE-BUILDER`: the director starts one task; its builder sets a three-item worklist, does one and ends its turn with
  nothing pending. Within about a minute Helm wakes it (server/watchdog.ts builderNudge) naming its next item, with no
  director turn; it finishes. The log's `idle-stop`, `idle-woken` and `idle-complete` lines time it.
- `QUEUE5`: five small scheduled tasks; Helm starts a builder for each, "Builders at once" at a time.
- `RESTART`: two scheduled tasks: a render holding this machine's heavy slot, and a builder whose suite Helm parks behind it and whose
  context then crosses the builder window (Setup's "Builder's context", 300k). Helm asks it for a note, closes the session and
  starts a fresh one given its brief, the note and its worklist; when the slot frees, Helm runs the parked suite and wakes
  the fresh session, which finishes. The log's `restart-asked`, `restart-fresh`, `restart-worktree` and `hostjob-woken` lines show it.
- `FRESH`: one scheduled task whose builder reads a large file: Helm's PostToolUse hook adds the `<helm-meter>` line to that
  result, the builder calls fresh_context with its note, and its fresh session (brief, note, worklist) finishes the task.
  The log's `fresh-meter`, `fresh-chosen`, `fresh-session` and `fresh-complete` lines show it.
- `CONTEXT`: the director's context fills to 85%; Helm's save note gets a knowledge note and a journal entry, then
  the context is summarised (PreCompact hook, `compact_boundary`) and Helm's two-line note follows. The log's
  `context-save` and `context-after` lines show it; the Helm page lists the summary.
- Anything else: the director answers "Noted.". `--env FAKE_SPEED=0.2` makes it five times faster.
- Its log is `$HUC_DIR/fake/log.txt`. To script other behaviour, copy it and pass `--claude /path/to/your-copy.mjs`.

## 5. The Codex stand-in (GPT builders)

`start --codex fake` signs a scratch Codex in with a stand-in ChatGPT plan and points Helm at `fake-codex.mjs`, which
plays `codex app-server` (server/gptbuildersession.ts) and calls Helm's tools over MCP for real. Without `--codex` the
scratch server has no Codex: nothing about GPT appears.

- Make builders run on GPT: `PATCH /api/projects/<id>/settings {"builder_model":"gpt"}` (or pick GPT on a task's tier
  sheet), then send the director `DEMO`. The builder's brief turn sets a worklist, runs `git status --short` through
  the project's permission rules, posts a markdown preview, notes a discovery and finishes with complete_task.
- A message with `LIMIT` to a GPT builder ends its turn with GPT's usage limit. Its log is `$HUC_DIR/fake/codex-log.txt`.

## When you are done

`node "$S/scratch.mjs" stop --purge`, and post the screenshots you took with post_preview.
