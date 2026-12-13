import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { entries as records } from "../../extensions/lib/entries.ts";
import { journal, recover } from "../../extensions/lib/state.ts";
import extension from "../../extensions/lib/controller.ts";

function harness(
  t,
  { failWrite = () => false, autoStart = true, hasUI = true, confirm = async () => true, newSession } = {},
) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 11, 1) });
  t.mock.method(performance, "now", () => Date.now());
  const hooks = {},
    prompts = [],
    entries = [],
    markers = [],
    statuses = [],
    busy = [],
    notices = [],
    userMessages = [];
  let idle = true,
    aborted = 0;
  const ctx = {
    model: { id: "fake" },
    hasUI,
    isIdle: () => idle,
    hasPendingMessages: () => false,
    abort() {
      aborted++;
      idle = true;
    },
    ...(newSession ? { newSession } : {}),
    sessionManager: {
      getLeafId: () => entries.at(-1)?.id,
      getEntry: (id) => entries[Number(id)],
      getSessionFile: () => "/tmp/session.jsonl",
    },
    ui: {
      confirm,
      setStatus(_, value) {
        statuses.push(value);
      },
      notify(message) {
        notices.push(message);
      },
    },
  };
  const emit = (name, event = {}) => hooks[name](event, ctx);
  const { handleCommand, requestStart, updateGoal } = extension(
    {
      events: {
        emit(name, data) {
          assert.equal(name, "pi-goal:busy");
          busy.push(data.count);
        },
      },
      on(name, fn) {
        hooks[name] = fn;
      },

      appendEntry(customType, data) {
        if (failWrite()) throw Error("disk full");
        entries.push({
          id: String(entries.length),
          parentId: entries.at(-1)?.id,
          type: "custom",
          customType,
          data: JSON.parse(JSON.stringify(data)),
        });
      },
      sendMessage(message) {
        idle = false;
        markers.push({ role: "custom", ...message });
        if (autoStart) {
          emit("before_agent_start", { messageType: "custom", message });
          prompts.push(emit("context", { messages: markers }).messages.at(-1).content);
        }
      },
      sendUserMessage(text, options) {
        userMessages.push({ text, options });
      },
    },
    records,
  );
  emit("session_start");
  function settle(text, stopReason = "stop") {
    emit("message_end", {
      message: {
        role: "assistant",
        content: [{ type: "text", text }],
        usage: { totalTokens: 10, cost: { total: 0.2 } },
        stopReason,
      },
    });
    idle = true;
    emit("agent_settled", { aborted: stopReason === "aborted" });
  }
  return {
    ctx,
    emit,
    cmd: (args) => handleCommand(args, ctx),
    requestStart: (params, signal) => requestStart(params, ctx, signal),
    updateGoal,
    settle,
    prompts,
    busy,
    notices,
    userMessages,
    aborts: () => aborted,
    state: () => recover(records(ctx)).loop,
    entries,
    markers,
    statuses,
    tick: (ms) => t.mock.timers.tick(ms),
  };
}

test("a long same-session loop preserves tool ordering and only one current mission", async (t) => {
  const h = harness(t);
  await h.cmd("rule add RULE_A");
  await h.cmd("20 ORIGINAL");
  const transcript = [];
  for (let i = 0; i < 15; i++) {
    h.tick(0);
    transcript.push(h.markers.at(-1));
    if (i === 5) await h.cmd("prompt UPDATED");
    const { messages } = h.emit("context", { messages: transcript });
    assert.equal(messages.filter((m) => m.role === "custom").length, 1);
    const content = messages.at(-1).content;
    assert.match(content, i < 5 ? /ORIGINAL/ : /UPDATED/);
    if (i >= 5) assert.doesNotMatch(content, /ORIGINAL/);
    assert.doesNotMatch(content, /Previous checkpoint/);
    const text = `step ${i}: ${"x".repeat(3000 - i)}${i}`;
    transcript.push({ role: "assistant", content: [{ type: "text", text }] });
    h.settle(text);
  }
  assert.equal(h.state().attempts, 15);
  const calls = [{ role: "assistant", content: [{ type: "toolCall" }] }, { role: "toolResult" }];
  h.tick(0);
  const condensed = h.emit("context", { messages: [h.markers.at(-1), ...calls] }).messages;
  assert.match(condensed[0].content, /Previous checkpoint/);
  assert.deepEqual(condensed.slice(1), calls);
  assert.ok(h.entries.filter((e) => e.data.policy).length <= 3);
  assert.ok(h.entries.every((e) => !e.data.loop?.policy));
  h.emit("session_shutdown");
  h.emit("session_start");
  assert.equal(h.state().mission, "UPDATED");
  await h.cmd("status");
  assert.match(h.notices.at(-1), /UPDATED/);
});

test("cleanup permissions depend on current time, not the starting phase", async (t) => {
  const h = harness(t);
  await h.cmd("for 1m --reserve 15s work");
  h.tick(0);
  const tool = (toolName) => h.emit("tool_call", { toolName });
  assert.equal(tool("write"), undefined);
  h.tick(45000);
  for (const stage of ["crossed", "started in drain"]) {
    assert.equal(tool("read"), undefined);
    assert.equal(tool("bash").block, true);
    assert.equal(tool("write").block, true);
    h.settle(stage);
    h.tick(0);
  }
  h.tick(10000);
  assert.equal(tool("read").block, true);
  assert.equal(tool("persistent_goal").block, true);
});

test("restore migrates v1 snapshots and respects the active branch", async (t) => {
  const h = harness(t);
  await h.cmd("goal review :: verified");
  const legacy = { ...h.state(), mission: "review :: verified", policy: { rule: ["legacy"], guide: [] } };
  h.entries[0].data = { loop: legacy, policy: legacy.policy, checkedAt: Date.now() };
  h.emit("session_tree");
  await h.cmd("resume");
  h.tick(0);
  assert.match(h.prompts[0], /Rule: legacy/);
  assert.doesNotMatch(h.prompts[0], /review ::/);
  h.settle("ok");
  await h.cmd("stop");
  await h.cmd("2 other");
  assert.equal(h.state().goal, undefined);
  assert.equal(h.state().checkpoint, "");
  h.entries.at(-1).parentId = "0";
  h.entries.at(-1).data = h.entries[0].data;
  h.emit("session_tree");
  await h.cmd("status");
  assert.match(h.notices.at(-1), /verified/);
});

test("a waiting loop does not repaint unchanged status every second", async (t) => {
  const h = harness(t);
  await h.cmd("for 8h --delay 2h monitor");
  h.tick(0);
  h.settle("queued");
  h.tick(0);
  const n = h.statuses.length;
  for (let i = 0; i < 59; i++) h.tick(1000);
  assert.equal(h.statuses.length, n);
  assert.equal(h.prompts.length, 1);
  h.tick(1000);
  assert.equal(h.statuses.length, n + 1);
});

test("failed configuration edits cannot leak into the next prompt or checkpoint", async (t) => {
  let failed = false;
  const h = harness(t, { failWrite: () => failed });
  await h.cmd("for 1h original");
  const before = h.state();
  failed = true;
  await h.cmd("extend 1h");
  await h.cmd("prompt changed");
  await h.cmd("rule add WRONG");
  failed = false;
  h.tick(0);
  assert.equal(h.state().deadline, before.deadline);
  assert.match(h.prompts[0], /original/);
  assert.doesNotMatch(h.prompts[0], /changed|WRONG/);
});

test("timeout guard applies before tool, model continuation and settlement", async (t) => {
  const h = harness(t);
  for (const point of ["tool_call", "context", "settle"]) {
    await h.cmd("goal --timeout 1s test");
    h.tick(0);
    h.updateGoal(1, "staged");
    t.mock.timers.setTime(Date.now() + 1100);
    if (point === "settle") h.settle("ok");
    else h.emit(point, { messages: [], toolName: "read" });
    assert.equal(h.state().reason, "iteration timeout");
    assert.doesNotMatch(h.updateGoal(), /staged/);
    await h.cmd("stop");
  }
});

test("last clean turn keeps goal evidence at a hard token cap", async (t) => {
  const h = harness(t);
  await h.cmd("goal --tokens 10 check");
  h.tick(0);
  h.updateGoal(1, "tested");
  h.settle("done");
  h.tick(0);
  assert.equal(h.state().reason, "token limit");
  assert.match(h.updateGoal(), /tested/);
  assert.equal(h.prompts.length, 1);
});

test("goal requires evidence for every criterion and carries partial progress", async (t) => {
  const h = harness(t);
  await h.cmd("goal deliver :: build :: test");
  h.tick(0);
  assert.equal(h.state().max, 20);
  assert.throws(() => h.updateGoal(1, "  "));
  assert.throws(() => h.updateGoal(3, "unknown"));
  h.settle("All done");
  h.tick(0);
  h.updateGoal(1, "build passed");
  h.settle("first");
  h.tick(0);
  assert.match(h.prompts.at(-1), /build passed/);
  h.updateGoal(2, "tests green");
  h.settle("second");
  h.tick(0);
  assert.equal(h.state().reason, "goal reached");
  assert.equal(h.prompts.length, 3);
  assert.throws(() => h.updateGoal(1, "external"));
});

test("only committed checks survive a paused session reload", async (t) => {
  const h = harness(t);
  await h.cmd("goal --max 3 ship :: build :: tests");
  h.tick(0);
  h.updateGoal(1, "build exit 0");
  h.settle("verified build");
  h.tick(0);
  h.updateGoal(2, "not committed yet");
  await h.cmd("pause");
  h.emit("session_shutdown");
  h.emit("session_start");
  assert.match(h.updateGoal(), /build exit 0/);
  assert.doesNotMatch(h.updateGoal(), /not committed yet/);
  await h.cmd("resume");
  h.tick(0);
  h.updateGoal(2, "tests exit 0");
  h.settle("verified tests");
  assert.equal(h.state().reason, "goal reached");
});

test("aborted turn discards staged evidence, deadline never means goal success", async (t) => {
  const h = harness(t);
  await h.cmd("goal until 2026-12-01T01:00Z deliver");
  h.tick(0);
  h.updateGoal(1, "tentative");
  h.settle("cancel", "aborted");
  assert.doesNotMatch(h.updateGoal(), /tentative/);
  await h.cmd("resume");
  h.tick(0);
  h.tick(3600000);
  assert.equal(h.state().reason, "deadline");
});

test("improve mode keeps working, supports reopening, and resets evidence on edits", async (t) => {
  const h = harness(t);
  await h.cmd("for 1h --goal task");
  h.tick(0);
  h.updateGoal(1, "passed");
  h.settle("done");
  h.tick(0);
  assert.equal(h.prompts.length, 2);
  assert.match(h.updateGoal(), /passed/);
  h.updateGoal(1, undefined, true);
  h.settle("regression");
  assert.doesNotMatch(h.updateGoal(), /passed/);
  h.tick(0);
  h.updateGoal(1, "fixed");
  h.settle("fixed");
  await h.cmd("pause");
  await h.cmd("prompt new task");
  assert.doesNotMatch(h.updateGoal(), /fixed/);
  assert.match(h.updateGoal(), /new task/);
});

test("three timed work samples can admit cleanup early, never expand tool access", async (t) => {
  const h = harness(t);
  await h.cmd("for 1m --reserve 15s mission");
  for (const ms of [12000, 13000, 14000]) {
    h.tick(0);
    h.tick(ms);
    h.settle("step " + ms);
  }
  h.tick(0);
  assert.match(h.prompts[3], /DRAIN/);
  assert.equal(h.emit("tool_call", { toolName: "bash" }).block, true);
  h.settle("verified");
  h.tick(15999);
  assert.equal(h.prompts.length, 4);
  h.tick(1);
  assert.match(h.prompts[4], /FINAL/);
  h.settle("summary");
  assert.equal(h.state().reason, "reported");
  await h.cmd("renew 2m");
  h.tick(0);
  assert.doesNotMatch(h.prompts[5], /DRAIN|FINAL|interrupted/);
  assert.deepEqual(h.state().workTimes, []);
});

test("renew preserves evidence and budgets across reload; no implicit renewal", async (t) => {
  const h = harness(t);
  await h.cmd("goal for 1m --delay 2m --tokens 20 --max 5 fix :: one :: two");
  h.tick(0);
  h.updateGoal(1, "test passed");
  h.settle("checkpoint one");
  await h.cmd("renew 1h");
  assert.match(h.notices.at(-1), /Renew only/);
  h.tick(60000);
  assert.equal(h.state().reason, "deadline");
  h.emit("session_start");
  await h.cmd("resume");
  h.tick(0);
  assert.equal(h.prompts.length, 1);
  await h.cmd("renew until 2026-12-01T00:10:00Z");
  assert.equal(h.state().deadline, Date.parse("2026-12-01T00:10:00Z"));
  assert.equal(h.state().attempts, 1);
  assert.equal(h.state().spent, 0.2);
  h.tick(0);
  assert.match(h.prompts[1], /test passed/);
  assert.match(h.prompts[1], /checkpoint one/);
  h.settle("second window");
  assert.equal(h.state().reason, "token limit");
  await h.cmd("windows");
  assert.equal(h.notices.at(-1).match(/10 tokens/g).length, 2);
  await h.cmd("renew 1h");
  assert.equal(h.state().state, "stopped");
});

test("renew refuses depleted cumulative limits even if deadline won precedence", async (t) => {
  const h = harness(t);
  await h.cmd("for 1m --max 1 task");
  h.tick(0);
  h.tick(60000);
  h.settle("late", "aborted");
  await h.cmd("renew 1h");
  assert.match(h.notices.at(-1), /iteration limit/);
  assert.equal(h.state().windows.length, 1);
});

test("cancellation settlement does not prove external effects; warn on resume and crash recovery", async (t) => {
  const h = harness(t);
  await h.cmd("5 --timeout 2s task");
  h.tick(0);
  h.tick(2000);
  assert.equal(h.state().cancellation, "requested");
  h.settle("late", "aborted");
  assert.equal(h.state().cancellation, "settled");
  assert.equal(h.state().uncertain, true);
  await h.cmd("resume");
  h.tick(0);
  assert.match(h.prompts[1], /Verify actual results/);
  h.settle("checked");
  h.tick(0);
  assert.doesNotMatch(h.prompts[2], /Verify actual results/);
  h.emit("session_start");
  h.ctx.isIdle = () => true;
  await h.cmd("resume");
  h.tick(0);
  assert.match(h.prompts[3], /Verify actual results/);
});

test("preflight pauses before dispatch, accepts exact fits and never resets hard caps", async (t) => {
  const h = harness(t);
  await h.cmd("5 --tokens 20 --cost 0.39 --preflight task");
  h.tick(0);
  h.settle("one");
  h.tick(0);
  assert.equal(h.state().reason, "estimated cost overrun");
  assert.equal(h.state().attempts, 1);
  await h.cmd("preflight off");
  await h.cmd("resume");
  h.tick(0);
  h.settle("two");
  assert.equal(h.state().reason, "token limit");
  await h.cmd("3 --tokens 20 --cost 0.4 --preflight exact");
  h.tick(0);
  h.settle("one");
  h.tick(0);
  assert.equal(h.state().attempts, 2);
});

test("preflight also checks a continuation after tool use", async (t) => {
  const h = harness(t);
  await h.cmd("3 --tokens 15 --preflight task");
  h.tick(0);
  h.emit("message_end", {
    message: { role: "assistant", content: [], stopReason: "toolUse", usage: { totalTokens: 10, cost: { total: 0 } } },
  });
  h.emit("context", { messages: [] });
  assert.equal(h.state().reason, "estimated token overrun");
  assert.equal(h.aborts(), 1);
});

test("late matching start cannot race the dispatch watchdog", async (t) => {
  const h = harness(t, { autoStart: false });
  await h.cmd("3 task");
  h.tick(0);
  t.mock.timers.setTime(Date.now() + 30000);
  h.emit("before_agent_start", { messageType: "custom", message: h.markers[0] });
  assert.equal(h.aborts(), 1);
  assert.equal(h.state().reason, "turn did not start");
  assert.equal(h.state().attempts, 0);
});

test("delay cannot skip drain, report or hard deadline", async (t) => {
  const h = harness(t);
  await h.cmd("for 1m --delay 2m --reserve 15s mission");
  h.tick(0);
  h.settle("work done");
  h.tick(45000);
  assert.match(h.prompts[1], /DRAIN/);
  h.settle("checks done");
  h.tick(10000);
  assert.match(h.prompts[2], /FINAL/);
  h.tick(5000);
  assert.equal(h.aborts(), 1);
  assert.equal(h.state().reason, "deadline");
  assert.deepEqual(h.busy, [1, 0]);
  h.tick(60000);
  assert.equal(h.prompts.length, 3);
});

test("a long turn sees updated cleanup instructions; final report stops early", async (t) => {
  const h = harness(t);
  await h.cmd("for 30s task");
  h.tick(0);
  h.tick(27000);
  assert.match(h.emit("context", { messages: [] }).messages.at(-1).content, /DRAIN/);
  h.tick(2000);
  h.settle("finished");
  h.tick(0);
  h.settle("reported");
  h.tick(2000);
  assert.equal(h.state().reason, "reported");
  assert.equal(h.aborts(), 0);
});

test("pause, live edits and scheduled resume preserve the original deadline plus extension", async (t) => {
  const h = harness(t);
  await h.cmd("for 1h task");
  h.tick(0);
  const deadline = h.state().deadline;
  await h.cmd("pause");
  assert.equal(h.aborts(), 1);
  await h.cmd("extend 30m");
  await h.cmd("append check tests");
  await h.cmd("guide add minimize diff");
  await h.cmd("wait 5s");
  h.tick(4999);
  assert.equal(h.prompts.length, 1);
  h.tick(1);
  assert.equal(h.state().deadline, deadline + 1800000);
  assert.equal(h.state().originalExpression, "for 1h");
  assert.equal(h.state().durationMs, 5400000);
  assert.match(h.prompts[1], /check tests/);
  assert.match(h.prompts[1], /Guide: minimize diff/);
  await h.cmd("stop");
  h.tick(5000);
  assert.equal(h.prompts.length, 2);
});

test("Seoul deadline survives a flight to New York and session reload", async (t) => {
  const original = process.env.TZ;
  t.after(() => {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  });
  process.env.TZ = "Asia/Seoul";
  const h = harness(t);
  await h.cmd("until 08:00 --delay 5m mission");
  const { deadline, zone, originalExpression, durationMs } = h.state();
  assert.equal(zone, "Asia/Seoul");
  assert.equal(originalExpression, "until 08:00");
  assert.equal(durationMs, 23 * 3600000);
  assert.equal(new Date(deadline).toISOString(), "2026-12-01T23:00:00.000Z");
  h.emit("session_shutdown");
  process.env.TZ = "America/New_York";
  h.emit("session_start");
  await h.cmd("resume");
  assert.equal(h.state().zone, zone);
  assert.equal(h.state().deadline, deadline);
  await h.cmd("status");
  assert.match(h.notices.at(-1), /08:00:00 Asia\/Seoul/);
  assert.match(h.notices.at(-1), /2026-12-01T23:00:00.000Z/);
});

test("rollback across reload cannot recover spent time", async (t) => {
  const h = harness(t);
  await h.cmd("for 1m task");
  h.tick(0);
  h.tick(20000);
  h.settle("checkpoint");
  h.emit("session_shutdown");
  t.mock.timers.setTime(Date.now() - 15000);
  h.emit("session_start");
  await h.cmd("resume");
  h.tick(0);
  h.tick(40000);
  assert.equal(h.state().reason, "deadline");
  assert.equal(h.aborts(), 1);
});

test("user takeover releases goal hold, never aborts the user turn", async (t) => {
  const h = harness(t);
  await h.cmd("for 5s task");
  h.tick(0);
  h.emit("input", { source: "interactive" });
  h.tick(10000);
  assert.equal(h.aborts(), 0);
  assert.equal(h.state().state, "paused");
  assert.deepEqual(h.busy, [1, 0]);
});

test("error retries use bounded exponential backoff", async (t) => {
  const h = harness(t);
  await h.cmd("mission");
  h.tick(0);
  h.settle("", "error");
  h.tick(4999);
  assert.equal(h.prompts.length, 1);
  h.tick(1);
  h.settle("", "error");
  h.tick(9999);
  assert.equal(h.prompts.length, 2);
  h.tick(1);
  h.settle("", "error");
  h.tick(20000);
  assert.equal(h.prompts.length, 3);
  assert.equal(h.state().state, "paused");
});

test("convergence and approval requests pause redispatch", async (t) => {
  const h = harness(t);
  await h.cmd("mission");
  for (let i = 0; i < 3; i++) {
    h.tick(0);
    h.settle("unchanged");
  }
  assert.equal(h.state().reason, "no progress");
  await h.cmd("resume");
  h.tick(0);
  h.settle("Need approval [PAUSE]");
  h.tick(1000);
  assert.equal(h.state().state, "paused");
  assert.equal(h.prompts.length, 4);
});

test("restart restores checkpoint paused, expired deadline never relaunches", async (t) => {
  const h = harness(t);
  await h.cmd("for 1m task");
  h.tick(0);
  h.settle("checkpoint");
  h.emit("session_shutdown");
  h.emit("session_start");
  h.tick(1000);
  assert.equal(h.prompts.length, 1);
  await h.cmd("resume");
  h.tick(0);
  assert.match(h.prompts[1], /checkpoint/);
  h.emit("session_shutdown");
  h.tick(60000);
  h.emit("session_start");
  await h.cmd("resume");
  h.tick(0);
  assert.equal(h.prompts.length, 2);
});

test("a tool call after sleep cannot race the deadline timer", async (t) => {
  const h = harness(t);
  await h.cmd("for 1m task");
  h.tick(0);
  t.mock.timers.setTime(Date.now() + 61000);
  assert.deepEqual(h.emit("tool_call"), { block: true, reason: "deadline" });
  assert.equal(h.aborts(), 1);
  assert.equal(h.emit("tool_call"), undefined);
});

test("waiting for approval suppresses redispatch and retains the hard deadline", async (t) => {
  const h = harness(t);
  await h.cmd("for 10s task");
  h.tick(0);
  h.emit("ui_prompt_start");
  h.tick(10000);
  assert.equal(h.aborts(), 1);
  assert.equal(h.state().reason, "deadline");
});

test("iteration timeout pauses rather than terminating Pi", async (t) => {
  const h = harness(t);
  await h.cmd("--timeout 2s task");
  h.tick(0);
  h.tick(2000);
  assert.equal(h.aborts(), 1);
  assert.equal(h.state().state, "paused");
});

test("token cap ends the loop without another dispatch", async (t) => {
  const h = harness(t);
  await h.cmd("--tokens 10 task");
  h.tick(0);
  h.settle("done");
  h.tick(0);
  assert.equal(h.state().reason, "token limit");
  assert.equal(h.prompts.length, 1);
});

test("lazy-load shell recovers from failed restore and handles in-flight session switch", async (t) => {
  const schemaUrl = new URL("../../extensions/lib/schema.ts", import.meta.url).href;
  const hooks = registerHooks({
    load(url, context, next) {
      if (url === schemaUrl) {
        return {
          format: "module",
          shortCircuit: true,
          source: "export const startParameters = {}; export const goalParameters = {};",
        };
      }
      return next(url, context);
    },
  });
  t.after(() => hooks.deregister());
  const { default: persistent } = await import("../../extensions/index.ts");
  const listeners = new Map();
  const commands = new Map();
  const statuses = [];
  const pi = {
    events: { emit() {} },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    registerCommand(name, cmd) {
      commands.set(name, cmd);
    },
    registerTool() {},
    appendEntry() {},
  };
  persistent(pi);
  const fire = async (name, ctx) => {
    for (const fn of [...(listeners.get(name) ?? [])]) await fn({}, ctx);
  };
  const makeCtx = (list) => ({
    sessionManager: {
      getLeafId: () => list.at(-1)?.id,
      getEntry: (id) => list.find((e) => e.id === id),
    },
    ui: {
      setStatus(_, value) {
        statuses.push(value);
      },
      notify() {},
    },
  });
  const broken = makeCtx([
    {
      id: "0",
      type: "custom",
      customType: records.key,
      data: { v: 2, checkedAt: Date.now(), loop: { state: "paused", attempts: 1, reason: "x", usedTokens: 0 } },
    },
  ]);
  await assert.rejects(() => fire("session_start", broken), /Incomplete persistent checkpoint/);
  assert.equal(listeners.get("session_start").length, 1, "failed load must not leak duplicate listeners");

  const healthy = makeCtx([
    {
      id: "0",
      type: "custom",
      customType: records.key,
      data: {
        v: 2,
        checkedAt: Date.now(),
        policy: { rule: [], guide: [] },
        loop: {
          mission: "recovered",
          deadline: 0,
          durationMs: 0,
          zone: "UTC",
          originalExpression: "",
          max: 5,
          fresh: false,
          delay: 0,
          timeout: 0,
          cost: 0,
          tokens: 0,
          active: 0,
          explicitReserve: 0,
          reserve: 0,
          state: "running",
          reason: "",
          wake: 0,
          attempts: 1,
          failures: 0,
          repeats: 0,
          usedTokens: 0,
          spent: 0,
          elapsed: 0,
          checkpoint: "",
          drained: false,
          rotate: false,
        },
      },
    },
  ]);
  const empty = makeCtx([]);
  await Promise.all([fire("session_start", healthy), fire("session_tree", empty)]);
  assert.equal(statuses.at(-1), undefined);
  assert.equal(listeners.get("session_start").length, 2);
});

test("unconfirmed flight enforces 30s timeout and aborts mismatched or paused starts", async (t) => {
  const h = harness(t, { autoStart: false });
  await h.cmd("3 async work");
  h.tick(0);
  assert.equal(h.markers.length, 1);
  assert.equal(h.state().attempts, 0);
  // Mismatched dispatchId is aborted without confirming.
  h.emit("before_agent_start", {
    messageType: "custom",
    message: { customType: records.key, details: { dispatchId: "wrong" } },
  });
  assert.equal(h.aborts(), 1);
  assert.equal(h.state().attempts, 0);
  // Never confirms within 30s -> pauses.
  h.tick(30000);
  assert.equal(h.state().reason, "turn did not start");

  await h.cmd("resume");
  h.tick(0);
  const dispatched = h.markers.at(-1);
  await h.cmd("pause");
  const abortsBefore = h.aborts();
  h.emit("before_agent_start", { messageType: "custom", message: dispatched });
  assert.equal(h.aborts(), abortsBefore + 1);
  assert.equal(h.state().attempts, 0);
});

test("requestStart validates bounds, UI/abort, input cancellation, and monotonic deadline expiry", async (t) => {
  const h = harness(t, { confirm: async () => true });
  h.ctx.hasUI = false;
  await assert.rejects(() => h.requestStart({ mission: "unbounded" }), /Specify a deadline/);
  assert.equal(await h.requestStart({ mission: "bounded", iterations: 1 }), false);
  h.ctx.hasUI = true;

  const ac = new AbortController();
  ac.abort();
  assert.equal(await h.requestStart({ mission: "aborted", iterations: 1 }, ac.signal), false);

  // Input cancels queued approval before agent_settled.
  assert.equal(await h.requestStart({ mission: "cancel me", iterations: 1 }), true);
  h.emit("input", { source: "interactive" });
  h.emit("agent_settled", { aborted: false });
  assert.equal(h.userMessages.length, 0);

  // Deadline expiry uses anchored clock even if wall clock rolls back.
  let mono = Date.now();
  t.mock.method(performance, "now", () => mono);
  const deadline = new Date(Date.now() + 5000).toISOString();
  assert.equal(await h.requestStart({ mission: "expire me", deadline }), true);
  mono += 6000;
  t.mock.timers.setTime(Date.now() - 4000);
  h.emit("agent_settled", { aborted: false });
  assert.equal(h.userMessages.length, 0);
  assert.match(h.notices.at(-1), /Approved deadline expired/);
});

test("wait accepts extra spaces around until and resets error backoff counters", async (t) => {
  const h = harness(t);
  await h.cmd("for 4h task");
  for (let i = 0; i < 3; i++) {
    h.tick(i === 0 ? 0 : 5000 * 2 ** (i - 1));
    h.settle("", "error");
  }
  assert.equal(h.state().state, "paused");
  assert.equal(h.state().failures, 3);
  await h.cmd("wait 10s");
  assert.equal(h.state().failures, 0);
  h.tick(10000);
  h.settle("", "error");
  assert.equal(h.state().state, "running");
  assert.equal(h.state().failures, 1);

  await h.cmd("pause");
  const target = new Date(Date.now() + 3600000);
  const hhmm = `${String(target.getHours()).padStart(2, "0")}:${String(target.getMinutes()).padStart(2, "0")}`;
  await h.cmd(`wait until   ${hhmm}`);
  assert.equal(h.state().state, "running");
  assert.ok(h.state().wake > Date.now());
});

test("recover clones nested state, journal handles cleared fields, and history preserves checkpoints across deltas", async (t) => {
  const h = harness(t);
  await h.cmd("goal deliver :: check one :: check two");
  h.tick(0);
  h.updateGoal(1, "proof");
  h.settle("verified step 1");
  await h.cmd("pause");
  await h.cmd("history");
  const lines = h.notices.at(-1).split("\n");
  assert.match(lines.at(-1), /paused paused by user.*verified step 1/);

  // Recovered objects must not alias SessionManager entries.
  const restored = recover(records(h.ctx));
  restored.policy.rule.push("MUTATED");
  restored.loop.goal.checks[0].criterion = "MUTATED";
  const again = recover(records(h.ctx));
  assert.deepEqual(again.policy.rule, []);
  assert.equal(again.loop.goal.checks[0].criterion, "check one");

  // Malformed custom entry data is ignored by entries().
  h.entries.push({ id: String(h.entries.length), parentId: h.entries.at(-1).id, type: "custom", customType: records.key, data: null });
  assert.equal(recover(records(h.ctx)).loop.mission, "deliver");

  // Clearing an optional field writes a full snapshot so JSON round-trip cannot resurrect it.
  const rows = [];
  const store = journal({ appendEntry: (_, data) => rows.push(JSON.parse(JSON.stringify(data))) }, records.key);
  const policy = { rule: [], guide: [] };
  store.write(restored.loop, policy, 1);
  store.write({ ...restored.loop, goal: undefined }, policy, 2);
  assert.ok(rows.at(-1).policy, "clearing an optional field must write a full snapshot");
  assert.equal(recover([...rows].reverse()).loop.goal, undefined);
});

test("disk errors during event saves do not throw, late usage accounts after halt, and invalid zone falls back to UTC", async (t) => {
  let fail = false;
  const h = harness(t, { failWrite: () => fail });
  await h.cmd("for 1h work");
  h.tick(0);
  h.emit("message_start", { message: { role: "assistant" } });
  fail = true;
  assert.doesNotThrow(() => h.emit("ui_prompt_start"));
  assert.match(h.notices.at(-1), /Checkpoint storage failed/);
  assert.doesNotThrow(() =>
    h.emit("message_end", {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "mid" }],
        usage: { totalTokens: 5, cost: { total: 0.1 } },
        stopReason: "toolUse",
      },
    }),
  );
  // Benign custom message after toolUse does not halt the loop.
  h.emit("message_start", { message: { role: "custom", customType: "other:note" } });
  assert.equal(h.state().state, "running");
  fail = false;

  // Custom message from another extension after stop pauses the loop.
  h.emit("message_end", {
    message: {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      usage: { totalTokens: 0, cost: { total: 0 } },
      stopReason: "stop",
    },
  });
  h.emit("message_start", { message: { role: "custom", customType: "other:followup" } });
  assert.equal(h.state().reason, "another extension");
  h.ctx.abort();
  await h.cmd("resume");
  h.tick(0);

  // Late message_end after pause still accounts usage.
  h.emit("message_start", { message: { role: "assistant" } });
  await h.cmd("pause");
  h.emit("message_end", {
    message: {
      role: "assistant",
      content: [{ type: "text", text: "late" }],
      usage: { totalTokens: 7, cost: { total: 0.05 } },
      stopReason: "aborted",
    },
  });
  assert.equal(h.state().usedTokens, 12);

  // Invalid persisted zone falls back to UTC without crashing restore().
  const bad = { ...h.state(), zone: "Invalid/Zone" };
  h.entries.push({
    id: String(h.entries.length),
    parentId: h.entries.at(-1).id,
    type: "custom",
    customType: records.key,
    data: { v: 2, checkedAt: Date.now(), policy: { rule: [], guide: [] }, loop: bad },
  });
  assert.doesNotThrow(() => h.emit("session_tree"));
  await h.cmd("status");
  assert.match(h.notices.at(-1), /UTC/);
});

test("fresh rotation pauses cleanly on newSession error or cancelled switch", async (t) => {
  let mode = "error";
  const h = harness(t, {
    newSession: async () => {
      if (mode === "error") throw Error("session write failed");
      return { cancelled: true };
    },
  });
  await h.cmd("2 --fresh rotate");
  h.tick(0);
  await new Promise((r) => setImmediate(r));
  assert.match(h.state().reason, /session write failed/);
  assert.equal(h.state().state, "paused");

  mode = "cancel";
  await h.cmd("resume");
  h.tick(0);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.state().reason, "session switch cancelled");
  assert.equal(h.state().state, "paused");
});
