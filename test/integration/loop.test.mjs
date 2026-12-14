import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { recover } from "../../extensions/lib/state.ts";
import { startPi } from "./pi.mjs";

const fake = fileURLToPath(new URL("./faux.ts", import.meta.url));
async function run(t, model = "looptest/fake", confirmed) {
  const pi = await startPi(t, ["--extension", fake, "--model", model]);
  if (confirmed !== undefined)
    pi.client.onEvent((e) => {
      if (e.method === "confirm")
        pi.client.process.stdin.write(
          JSON.stringify({ type: "extension_ui_response", id: e.id, confirmed }) + "\n",
        );
    });
  return pi;
}
for (const confirmed of [false, true]) {
  test("model startup requires approval: " + confirmed, { timeout: 15000 }, async (t) => {
    const { client, events, waitForEvent, notice } = await run(t, "scheduler/planner", confirmed);
    await client.prompt("Run the test review once within ten minutes");
    const approval = await waitForEvent("confirmation", (e) => e.method === "confirm");
    assert.deepEqual(JSON.parse(approval.message), {
      iterations: 1,
      duration: "10m",
      mission: "check tests",
    });
    await waitForEvent("scheduling turn", (e) => e.type === "agent_settled");
    if (confirmed) await notice("stopped iteration limit");
    assert.equal(
      (await client.getMessages()).filter((m) => m.customType === "pi-persistent:v1").length,
      Number(confirmed),
    );
    assert.equal(events.filter((e) => e.type === "agent_start").length, confirmed ? 2 : 1);
  });
}

test(
  "approved hybrid goal stops when both criteria have evidence without pi-goal-x",
  { timeout: 15000 },
  async (t) => {
    const { client, events, notice } = await run(t, "goaltest/worker", true);
    await client.prompt("Verify the release within one hour, stop on success");
    const result = await notice("stopped goal reached");
    assert.match(result.message, /Build exited 0/);
    assert.match(result.message, /npm test: 7 passed/);
    assert.equal(events.filter((e) => e.type === "agent_start").length, 3);
  },
);

test("real Pi answers side chat and resumes without a manual command", { timeout: 15000 }, async (t) => {
  const { client, events, waitForEvent, notice } = await run(t);
  await client.prompt("/persistent 2 --delay 2s offline test");
  await waitForEvent("first step", (e) => e.type === "agent_settled");
  await client.prompt("unrelated question");
  await notice("stopped iteration limit");
  const replies = (await client.getMessages()).filter((m) => m.role === "assistant");
  const missions = replies.map((m) => {
    const text = m.content[0].text;
    return JSON.parse(text.slice(text.indexOf("{"))).mission;
  });
  assert.deepEqual(missions, [1, 0, 1]);
  assert.ok(!events.some((e) => e.message?.includes?.("paused user input")));
});

async function journalRows(sessionFile) {
  return (await readFile(sessionFile, "utf8")).trim().split("\n")
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.type === "custom" && entry.customType === "pi-persistent:v1")
    .map((entry) => entry.data);
}

function messageText(message) {
  return message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
}

function assertReply(message, label, mission, verifyPrior = false) {
  assert.equal(message.stopReason, "stop");
  assert.equal(messageText(message), label + " " + JSON.stringify({ mission, verifyPrior }));
}

function assertAccounting(state, owned, chat) {
  for (const reply of [...owned, ...chat]) {
    assert.ok(reply.usage.totalTokens > 0);
    assert.equal(reply.usage.cost.total, 0.01);
  }
  assert.equal(state.usedTokens, owned.reduce((total, reply) => total + reply.usage.totalTokens, 0));
  assert.equal(state.spent, owned.length / 100);
}

function assertDispatches(messages, expected) {
  const markers = messages.filter((message) => message.customType === "pi-persistent:v1");
  assert.deepEqual(markers.map((marker) => marker.content), expected);
  assert.ok(markers.every((marker) => typeof marker.details.dispatchId === "string"));
  assert.equal(new Set(markers.map((marker) => marker.details.dispatchId)).size, expected.length);
}

for (const untilDeadline of [false, true]) {
  const scenario = untilDeadline ? "protects the user reply at the deadline" : "resumes with the verification warning";
  test(`real Pi steering ${scenario}`, { timeout: 20000 }, async (t) => {
    const { client, initial, events, waitForEvent, notice } = await run(t, "intervention/steering");
    const state = async () => recover((await journalRows(initial.sessionFile)).reverse()).loop;
    const limit = untilDeadline ? "for 5s --max 3" : "3";
    await client.prompt(`/persistent goal ${limit} intervention test :: verify result`);
    await notice("Faux awaiting release: automatic steering");
    assert.equal(await client.steer("Steer to an unrelated question"), "queued");
    assert.equal((await state()).attempts, 2);
    await client.prompt("/release-faux");
    await notice("Faux awaiting release: steering reply");

    const staged = events.findIndex((e) => e.type === "tool_execution_end" && e.toolName === "persistent_goal");
    const delivered = events.findIndex((e) => e.type === "message_start" && e.message.role === "user");
    assert.ok(staged >= 0 && staged < delivered);
    assert.equal(events[staged].isError, false);
    assert.match(JSON.stringify(events[staged].result), /Pending until this turn finishes successfully.*tentative evidence/s);
    const yielded = await state();
    assert.equal(yielded.state, "running");
    assert.equal(yielded.attempts, 2);
    assert.equal(yielded.uncertain, true);
    assert.equal(yielded.goal.checks[0].evidence, undefined);
    assert.match(yielded.checkpoint, /^baseline checkpoint /);
    assertDispatches(await client.getMessages(), ["Persistent work #1", "Persistent work #2"]);

    if (untilDeadline) {
      assert.match((await notice("stopped deadline")).message, /effects uncertain/);
      assert.equal((await client.getState()).isStreaming, true);
    }
    await client.prompt("/release-faux");
    if (untilDeadline) await waitForEvent("steered reply settled", (e) => e.type === "agent_settled");
    else {
      await notice("stopped iteration limit");
      await waitForEvent("resumed step settled", (e) => e.type === "agent_settled");
    }

    const messages = await client.getMessages();
    const [baseline, interrupted, user, ...resumed] = messages.filter((m) => m.role === "assistant");
    assertReply(baseline, "baseline checkpoint", true);
    assert.equal(interrupted.stopReason, "toolUse");
    assertReply(user, "steering reply", false);
    assert.equal(resumed.length, untilDeadline ? 0 : 1);
    if (!untilDeadline) assertReply(resumed[0], "resumed checkpoint", true, true);
    const final = await state();
    assertAccounting(final, [baseline, interrupted, ...resumed], [user]);
    assert.equal(final.reason, untilDeadline ? "deadline" : "iteration limit");
    assert.equal(final.uncertain, untilDeadline);
    assert.equal(final.cancellation, "");
    assert.equal(final.goal.checks[0].evidence, undefined);
    assert.equal(final.checkpoint, messageText(untilDeadline ? baseline : resumed[0]));
    if (untilDeadline) assert.equal(final.elapsed, yielded.elapsed);
    const expected = ["Persistent work #1", "Persistent work #2"];
    if (!untilDeadline) expected.push("Persistent work #3");
    assertDispatches(messages, expected);
  });
}

test("real Pi drains queued follow-ups before dispatching overdue work once", { timeout: 20000 }, async (t) => {
  const { client, initial, events, notice, waitForEvent } = await run(t, "intervention/follow-up");
  await client.prompt("/persistent 2 --delay 1s intervention test");
  await notice("Faux awaiting release: automatic follow-up");
  assert.equal(await client.followUp("First unrelated question"), "queued");
  assert.equal(await client.followUp("Second unrelated question"), "queued");
  await client.prompt("/release-faux");
  await notice("Faux awaiting release: first follow-up reply");

  const saved = recover((await journalRows(initial.sessionFile)).reverse()).loop;
  assert.equal(saved.attempts, 1);
  assert.equal(saved.uncertain, false);
  const first = (await client.getMessages()).find((m) => m.role === "assistant");
  assertReply(first, "first checkpoint", true);
  assertAccounting(saved, [first], []);
  assert.equal(saved.checkpoint, messageText(first));
  assert.ok(saved.wake > 0);
  await waitForEvent("scheduled wake during the first follow-up", (e) =>
    e.method === "setStatus" && e.statusText?.includes("running work · #1/2") && !e.statusText.includes("wait "),
  );
  assert.deepEqual(recover((await journalRows(initial.sessionFile)).reverse()).loop, saved);
  assertDispatches(await client.getMessages(), ["Persistent work #1"]);

  await client.prompt("/release-faux");
  await notice("stopped iteration limit");
  await waitForEvent("resumed step settled", (e) => e.type === "agent_settled");
  const messages = await client.getMessages();
  assert.deepEqual(messages.filter((m) => m.role === "user").map(messageText), [
    "First unrelated question", "Second unrelated question",
  ]);
  const replies = messages.filter((m) => m.role === "assistant");
  assert.equal(replies.length, 4);
  const [, firstChat, secondChat, resumed] = replies;
  assertReply(firstChat, "first follow-up reply", false);
  assertReply(secondChat, "second follow-up reply", false);
  assertReply(resumed, "resumed checkpoint", true);
  const rows = await journalRows(initial.sessionFile);
  assert.ok(rows.find((row) => row.loop?.attempts === 2).checkedAt >= saved.wake);
  const final = recover(rows.reverse()).loop;
  assertAccounting(final, [first, resumed], [firstChat, secondChat]);
  assert.equal(final.checkpoint, messageText(resumed));
  assert.equal(final.uncertain, false);
  assertDispatches(messages, ["Persistent work #1", "Persistent work #2"]);
  assert.equal(events.filter((event) => event.type === "agent_start").length, 2);
});

for (const fresh of [false, true]) {
  test("real Pi injects one current mission, fresh=" + fresh, { timeout: 20000 }, async (t) => {
    const { client, initial, notice } = await run(t);
    await client.prompt("/persistent rule add verify results");
    await client.prompt("/persistent 2 " + (fresh ? "--fresh " : "") + "offline test");
    await notice("stopped iteration limit");
    assert.equal((await client.getState()).sessionId !== initial.sessionId, fresh);
    const messages = await client.getMessages();
    const markers = messages.filter((m) => m.customType === "pi-persistent:v1");
    assert.equal(markers.length, fresh ? 1 : 2);
    assert.ok(markers.every((m) => m.content.length < 50));
    const response = messages
      .findLast((m) => m.role === "assistant")
      .content.find((x) => x.type === "text").text;
    assert.match(response, /^Completed step/);
    assert.deepEqual(JSON.parse(response.slice(response.indexOf("{"))), {
      mission: 1,
      rule: 1,
      previous: 1,
      final: 1,
      checkpoint: Number(fresh),
    });
  });
}

test("a saved session reloads paused and resumes with its checkpoint", { timeout: 20000 }, async (t) => {
  const { client, initial, notice, waitForEvent } = await run(t);
  await client.prompt("/persistent 2 --delay 1h save state");
  await waitForEvent("delay", (e) => e.method === "setStatus" && e.statusText?.includes("wait"));
  assert.equal((await client.newSession()).cancelled, false);
  assert.equal((await client.switchSession(initial.sessionFile)).cancelled, false);
  await client.prompt("/persistent status");
  assert.match((await notice("paused restored")).message, /Completed step 1/);
  await client.prompt("/persistent resume");
  await notice("stopped iteration limit");
});

test("deadline cancels the owned turn but leaves Pi usable", { timeout: 15000 }, async (t) => {
  const { client, events, waitForEvent, notice } = await run(t, "slowtest/slow");
  await client.prompt("/persistent for 1s slow mission");
  await waitForEvent("cancelled turn", (e) => e.type === "agent_end");
  assert.ok(events.some((e) => e.method === "notify" && e.message?.includes("stopped deadline")));
  assert.ok(events.some((e) => e.type === "message_end" && e.message.stopReason === "aborted"));
  assert.equal(events.filter((e) => e.type === "agent_start").length, 1);
  assert.equal((await client.getState()).isStreaming, false);
  await client.prompt("/persistent status");
  assert.match((await notice("Pi settled after cancellation")).message, /effects uncertain/);
  assert.equal((await client.newSession()).cancelled, false);
});
