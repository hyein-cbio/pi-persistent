import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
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
