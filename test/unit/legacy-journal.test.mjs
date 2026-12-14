import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { harness } from "./extension-harness.mjs";

const fixture = readFileSync(new URL("./fixtures/v0.1.0.jsonl", import.meta.url), "utf8")
  .trimEnd()
  .split("\n")
  .map((line) => JSON.parse(line));
const full = fixture.findLastIndex(({ data }) => data.policy);
const deadline = Date.parse("2026-12-01T00:01:00Z");
const defaults = {
  windows: [{ started: null, attempts: 0, tokens: 0, spent: 0 }],
  earlyDrain: false,
  workTimes: [],
  lastTokens: 0,
  lastCost: 0,
  uncertain: false,
  cancellation: "",
  preflight: false,
};

for (const scenario of [
  {
    name: "full snapshot",
    entries: fixture.slice(0, full + 1),
    checkpoint: "input verification checkpoint",
    checks: ["input fixture verified", undefined, undefined],
    attempts: 1,
    usedTokens: 10,
    spent: 0.2,
    nextUsage: { tokens: 20, cost: 0.2 },
    limit: "token limit",
  },
  {
    name: "delta journal",
    entries: fixture,
    checkpoint: "output verification checkpoint",
    checks: ["input fixture verified", "output fixture verified", undefined],
    attempts: 2,
    usedTokens: 20,
    spent: 0.4,
    nextUsage: { tokens: 5, cost: 0.15 },
    limit: "cost limit",
  },
]) {
  test(`v0.1.0 ${scenario.name} restores safely and preserves cumulative limits on renew`, async (t) => {
    const { entries, checkpoint, checks, attempts, usedTokens, spent, nextUsage, limit } = scenario;
    const leaf = entries.at(-1).data;
    assert.equal(leaf.v, 2);
    assert.equal(leaf.loop.state, "running");
    assert.equal(Object.hasOwn(leaf, "policy"), scenario.name === "full snapshot");
    for (const { data } of entries) {
      for (const field of Object.keys(defaults)) assert.ok(!Object.hasOwn(data.loop, field), field);
    }

    const h = harness(t, { savedEntries: entries, now: Date.parse("2026-12-01T00:00:06Z") });
    const preserved = { checkpoint, attempts, usedTokens, spent, tokens: 30, cost: 0.55 };
    const assertEvidence = () => assert.deepEqual(h.state().goal.checks.map((check) => check.evidence), checks);

    assert.partialDeepStrictEqual(h.state(), { ...preserved, ...defaults, deadline });
    assertEvidence();
    await h.cmd("status");
    assert.match(h.notices.at(-1), /paused restored/);

    await h.cmd("renew 2m");
    assert.match(h.notices.at(-1), /Renew only an expired or reported window/);
    h.tick(60_000);
    h.emit("session_start");
    assert.partialDeepStrictEqual(h.state(), { ...preserved, deadline, state: "stopped", reason: "deadline" });
    assertEvidence();
    await h.cmd("resume");
    assert.match(h.notices.at(-1), /No open loop/);
    h.emit("agent_settled", { aborted: false });
    h.tick(0);
    assert.deepEqual(h.markers, []);
    assert.deepEqual(h.userMessages, []);
    assert.deepEqual(h.busy, []);

    const renewedAt = Date.now();
    await h.cmd("renew 2m");
    assert.partialDeepStrictEqual(h.state(), {
      ...preserved,
      deadline: renewedAt + 120_000,
      windows: [
        { ...defaults.windows[0], deadline },
        { started: renewedAt, attempts, tokens: usedTokens, spent },
      ],
    });
    assertEvidence();
    h.tick(0);
    assert.equal(h.markers.length, 1);
    assert.ok(h.prompts[0].includes(checkpoint));
    assert.match(h.prompts[0], /Keep the audit read-only/);
    for (const evidence of checks.filter(Boolean)) assert.ok(h.prompts[0].includes(evidence));

    h.settle("renewed fixture turn", "stop", nextUsage);
    h.tick(5000);
    assert.partialDeepStrictEqual(h.state(), {
      attempts: attempts + 1,
      usedTokens: usedTokens + nextUsage.tokens,
      spent: limit === "cost limit" ? 0.55 : 0.4,
      state: "stopped",
      reason: limit,
    });
    assertEvidence();
    assert.equal(h.markers.length, 1);
    assert.deepEqual(h.userMessages, []);
  });
}
