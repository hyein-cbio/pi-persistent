import assert from "node:assert/strict";
import test from "node:test";
import { entries as records } from "../../extensions/lib/entries.ts";
import { recover } from "../../extensions/lib/state.ts";
import extension from "../../extensions/lib/controller.ts";

function harness(t, { failWrite = () => false } = {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 11, 1) });
  t.mock.method(performance, "now", () => Date.now());
  const hooks = {},
    prompts = [],
    entries = [],
    markers = [],
    statuses = [],
    busy = [],
    notices = [];
  let idle = true,
    aborted = 0;
  const ctx = {
    model: { id: "fake" },
    isIdle: () => idle,
    hasPendingMessages: () => false,
    abort() {
      aborted++;
      idle = true;
    },
    sessionManager: { getLeafId: () => entries.at(-1)?.id, getEntry: (id) => entries[Number(id)] },
    ui: {
      setStatus(_, value) {
        statuses.push(value);
      },
      notify(message) {
        notices.push(message);
      },
    },
  };
  const emit = (name, event = {}) => hooks[name](event, ctx);
  const { handleCommand, updateGoal } = extension(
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
        emit("before_agent_start", { messageType: "custom", message });
        prompts.push(emit("context", { messages: markers }).messages.at(-1).content);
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
    emit,
    cmd: (args) => handleCommand(args, ctx),
    updateGoal,
    settle,
    prompts,
    busy,
    notices,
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
