import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import test from "node:test";
import { harness } from "../extension-harness.mjs";

// Copy this script and the harness into a detached v0.1.0 worktree (see TESTING.md).
const commit = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: new URL("../../../", import.meta.url),
  encoding: "utf8",
}).trim();
assert.equal(commit, "5145813578717a2ea96a6577eeaea8cb298a88af");
const output = process.argv[2];
assert.ok(output, "Specify the output JSONL path");

test("generate journal rows with the v0.1.0 controller", async (t) => {
  const h = harness(t);
  await h.cmd(
    "goal until 2026-12-01T00:01:00Z --delay 5s --tokens 30 --cost 0.55 " +
      "audit legacy results :: check inputs :: check outputs :: review",
  );
  h.tick(0);
  h.updateGoal(1, "input fixture verified");
  h.settle("input verification checkpoint");

  // A policy edit forces a full snapshot of the existing progress.
  await h.cmd("rule add Keep the audit read-only");
  assert.ok(h.entries.at(-1).data.policy);

  h.tick(5000);
  h.updateGoal(2, "output fixture verified");
  h.settle("output verification checkpoint");
  assert.equal(h.entries.at(-1).data.policy, undefined);
  h.emit("session_shutdown");

  writeFileSync(output, h.entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
});
