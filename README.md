# @hyein-cbio/pi-persistent

Run one time-aware work loop in Pi. The default is to keep the current session and start the next useful step as soon as Pi settles. This is a controller, not a background daemon. Keep Pi running and select a model first.

## Install

With Pi 1.10+ (1.x):

```sh
pi install npm:@hyein-cbio/pi-persistent
```

Start Pi and run `/persistent help`, or try `/persistent 2 Review CLI error messages without editing files`.

To try the source from this checkout without installing:

```sh
pi -e ./extensions/index.ts --skill ./skills/pi-persistent
```

Installing the package with `pi install /absolute/path/to/pi-persistent` loads both the extension and its bundled skill. Loading only the extension with `-e` does not install the skill.

### Startup and packaging

Pi uses `extensions/index.ts` from a checkout. For npm, `prepack` generates a small native ESM registration module (`extensions/index.js`) and one lazy ESM bundle (`extensions/dist/controller.js`). The shell registers the command and tools; the first invocation or restoration of an open checkpoint loads the controller. TypeBox schemas are serialized at build time. No TypeScript sources, compiler caches, or build tools are shipped.

Use `npm run test:package` to test an installed tarball, and `npm run bench:startup` to measure it. See [Testing and CI](TESTING.md) for prerequisites and measurement details.

## Natural language

Ask Pi directly, e.g. “앞으로 두 시간 동안 CLI 테스트를 보강하고 매번 5분씩 쉬어 줘.” To request the skill explicitly, use `/skill:pi-persistent Keep reviewing tests until 5 pm New York time today.`

The skill guides the model to check the current clock, resolve local dates and time zones, and preserve your constraints. It is not a deterministic parser. The model calls `persistent_start` with a duration, an ISO deadline, an iteration count or explicit goal criteria. Verify the proposed command in Pi's confirmation dialog. Refusing or having no dialog UI schedules nothing. Approval queues the loop for the end of the current turn; a new input or an abort before dispatch cancels the request. The tool cannot start an unbounded loop. Direct slash commands remain available without the model or this extra confirmation.

## Lightweight goals

One controller owns scheduling, budgets and a flat checklist. No pi-goal-x installation is required.

| Command | Stop policy |
| --- | --- |
| `/persistent goal Fix the CLI :: Build passes :: CLI tests pass` | Stop on evidence for every check. With no time or explicit count limit, cap at 20 iterations. |
| `/persistent goal for 2h Fix the CLI :: CLI tests pass` | Stop on success or at the time limit, whichever comes first. |
| `/persistent goal until 17:00 Verify the release` | Same policy with a clock deadline. The mission itself is the check when no list is supplied. |
| `/persistent for 2h --goal Improve CLI coverage :: Regression tests pass` | Verify the goal first, then continue useful improvements until cleanup or a safety stop. |

Separate the mission and checks using spaces around `::`. Check progress and evidence with `/persistent status`. Pause before replacing or appending to the mission; edits reset its evidence. Checks follow the session checkpoint, including fresh-session handoffs.

For model scheduling, supply `criteria` to `persistent_start` and optionally `continueAfterGoal: true` with a time limit. During a goal turn the model records or reopens checks with `persistent_goal`. Updates are staged until a clean answer. A text claim, a timeout or a budget stop alone cannot complete a goal. The extension checks for evidence on every item, not the truth of that evidence. It does not run an independent auditor, manage nested tasks or migrate other extensions' goals.

## Manual commands

```text
/persistent rule add Ask before committing, publishing or spending money.
/persistent guide add Focus on the CLI and its tests.
/persistent for 2h --max 20 --cost 5 Improve CLI errors and verify each change.
/persistent status
/persistent stop
```

Each start below is an alternative. Stop the current loop before starting another.

```text
/persistent until 08:00 --reserve 15m Review the backlog and fix small issues.
/persistent until 09:00 Audit and improve tests.
/persistent until 2027-01-01T10:00+09:00 Check the release checklist.
/persistent 5 --fresh --delay 1m Find and fix one failing test per iteration.
/persistent --tokens 50000 --active 1h --timeout 10m Improve coverage.
```

A bare mission **has no time or iteration limit**. Specify limits for unattended work. Put options before the mission; `--` separates literal mission text from command syntax. Durations use `s`, `m`, `h`, `d` or combinations like `1h30m` (1 second to 30 days per duration).

| Option | Behavior |
| --- | --- |
| `--fresh` | Start each work iteration in a new Pi session, including the first. Carry the mission, policy, counters and latest checkpoint, not the old conversation. Cleanup stays with the last work session. |
| `--delay 5m` | Wait after a successful step. Default: zero delay. |
| `--max 10` | Cap dispatches, including retries and cleanup. `10` as the first argument is shorthand. The last allowed step is asked to report. |
| `--reserve 15m` | Override the default cleanup window for a timed mission. |
| `--timeout 10m` | Request cancellation and pause if a single iteration runs too long. |
| `--preflight` | Pause before an iteration or model continuation if repeating the last assistant message’s reported usage would exceed remaining tokens or cost. No estimate before the first response. Estimates can miss overruns or pause early, including during cleanup. |
| `--active 2h` | Cap combined in-flight time, excluding idle intervals. |
| `--tokens 50000`, `--cost 5` | Stop at Pi-reported total tokens or USD cost. USD costs are rounded per message and compared at nanodollar precision (9 decimal places). Limits are checked after assistant messages, not provider-side limits. A request can overshoot and unpriced usage is not charged. |

## Commands

Prefix each command with `/persistent`.

- `status` or no argument: mission, timing, usage and checkpoint. `history`: last ten state changes on this session branch.
- `pause`: cancel the owned turn and pause. `resume`: continue now; wall deadlines do not freeze. `stop`: cancel and finish. These never quit Pi.
- `windows`: list the last ten execution windows with starts and deadlines (UTC), iterations, tokens and cost. Live deadline edits stay in the same window.
- `renew 2h` or `renew until 18:00`: explicitly start another window after deadline expiry or a final report. Accepts a future ISO instant too. Requires idle Pi. Keeps the checkpoint, evidence, policy and **cumulative** limits (including active time and iteration count). Does not reopen a user stop or a completed goal. Use `resume` for an unexpired pause.
- `preflight on` or `preflight off`: change the estimate check without changing actual limits. After an estimate pause, review usage before disabling the check and running `resume`.
- `wait 5m` or `wait until 08:00`: schedule a wake while paused or between turns, before the cleanup window. Pause an in-flight turn first. `resume` skips the wait.
- `extend 30m`: add time. `time 2h`: reset the remaining duration. `until 18:00`: replace the deadline. Deadline edits recalculate the default reserve but preserve an explicit `--reserve`; edits leaving insufficient cleanup time are rejected. `delay 0` or `delay 5m` changes subsequent intervals.
- `prompt TEXT` replaces the mission; `append TEXT` adds instructions. `rule add TEXT`, `rule list`, `rule remove 1` edit session rules. `guide` supports the same operations. Rules and guides are reminders, not an OS sandbox or a permission system.

## Deadlines and recovery

Use `until HH:mm` for the local clock (today if later, otherwise tomorrow), or use an ISO timestamp with `Z` or a numeric offset. **Migration:** `tomorrow`, `--zone` and named zones are no longer command syntax. Ask the skill to convert those expressions; for a repeated DST hour specify an ISO offset. The instant and display zone are fixed at scheduling time. Checkpoints record the UTC deadline (epoch milliseconds), original expression, zone, duration budget and last observed instant. `status` displays local and UTC deadlines. On reload the monotonic clock is anchored anew, never earlier than the last checkpoint. Active-time accounting uses only the monotonic clock. Nonexistent DST times are rejected; specify an offset to disambiguate repeated times. A live loop uses wall and monotonic clocks: a forward jump may end it early. Linux uptime adds a suspend-aware lower bound with one second of rounding tolerance. Where the monotonic clock excludes sleep and no suspend-aware source is used, simultaneous sleep and wall-clock rollback can extend the loop.

After three successful work iterations with measurable durations, the controller estimates the next step from the median of the last five such durations, capped at one cleanup reserve. If less work time remains, it starts read-only cleanup early. This never moves the hard deadline or report boundary. Renewing a window or editing the mission clears the samples.

The final 10% of the time, capped at 15 minutes, is reserved for cleanup. Pi is asked to finish existing work and verify it, then report during the last third of that window. During cleanup only `read`, `ls`, `find`, `grep` and `persistent_goal` are allowed. During reporting all tool calls are blocked. Run test commands before cleanup: even a nominally read-only `bash` command is not allowed in the reserve. The controller refreshes time guidance before model calls and does not queue overlapping turns. At the hard deadline it stops dispatch and requests cancellation of its own run. A long tool, sleeping computer or blocked event loop can delay cancellation or prevent a final model report. The controller does not kill subprocesses or roll back changes.

The controller records an unfinished attempt before allowing it to run. After an interruption, error or crash, the next prompt asks the model to verify results before repeating operations. Check external jobs and writes yourself when status shows `effects uncertain`. A cancellation request and Pi’s settlement notification are separate: neither proves a child process stopped or a remote write failed. A matching dispatch that starts 30 seconds late is rejected even if the timer has not run.

Ordinary chat takes priority without pausing the loop. A scheduled step waits for Pi to finish the conversation and clear queued messages, then runs once, without a catch-up burst. Chat does not reset the delay or count toward loop usage, active time or checkpoints. Wall deadlines still apply. Steering that interrupts an automatic step leaves the attempt counted but discards uncommitted goal evidence. Use `/persistent pause` to suspend the loop. Competing extension prompts can still pause it. Approval dialogs suppress further dispatch. An assistant can end with `[PAUSE]` or `[NO_PROGRESS]` to request a pause. Repeated identical checkpoints or empty replies, and aborts, also pause the loop. After Pi's own retries, consecutive model errors during work back off for at least 5s and 10s, then pause on the third failure.

State is stored in branch-local Pi custom entries. Configuration and response text are saved only on changes or a new baseline. Older full snapshots are still readable. Persistent chat messages are short markers; the current mission and policies are injected once per model request, with the response checkpoint only when absent from context. The checkpoint contains up to the last 3,000 characters of the latest response. Compaction keeps the live controller; reopening a saved branch restores it **paused**, never silently spending tokens. Use `resume` after reviewing `status`. Expired sessions never restart automatically; use `renew` for another window. `--no-session` has no disk recovery. A scheduled wake requires a live Pi process.

`pi-goal-x` is optional. The extension publishes `pi-goal:busy` while it owns the loop and releases it on pause, stop or session teardown. This is advisory: goal schedulers may have their own timeouts. It does not create, edit, complete or cancel goals.

See [Testing and CI](TESTING.md) for offline tests and differential CI.
