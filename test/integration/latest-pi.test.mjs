import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { sessionHeader } from "../shared/session.mjs";
import {
  CURRENT_SESSION_VERSION,
  DefaultResourceLoader,
  SettingsManager,
  VERSION,
} from "@earendil-works/pi-coding-agent";
import { packageRoot, startPi, workspace } from "./pi.mjs";

test("Pi package advertises the natural-language skill and tool", async (t) => {
  const loader = new DefaultResourceLoader({
    ...(await workspace(t)),
    settingsManager: SettingsManager.inMemory({ packages: [packageRoot] }),
    noContextFiles: true,
  });
  await loader.reload();
  const skill = loader.getSkills().skills.find((s) => s.name === "pi-persistent");
  assert.equal(skill?.filePath, join(packageRoot, "skills/pi-persistent/SKILL.md"));
  assert.equal(skill.disableModelInvocation, false);
  assert.ok(loader.getExtensions().extensions.some((e) => e.tools.has("persistent_start")));
});

// A healthy RPC session alone does not prove a no-op extension loaded.
test(`Pi ${VERSION}: discovers the package entry point`, async (t) => {
  const loader = new DefaultResourceLoader({
    ...(await workspace(t)),
    additionalExtensionPaths: [packageRoot],
    noExtensions: true,
    noContextFiles: true,
  });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  assert.deepEqual(errors, []);
  const entry = process.env.PI_PERSISTENT_PACKAGE_ROOT ? "index.js" : "index.ts";
  assert.ok(extensions.some(({ path }) => path === join(packageRoot, "extensions", entry)));
});

for (const ephemeral of [false, true]) {
  test(`Pi ${VERSION}: new session and resume (ephemeral=${ephemeral})`, { timeout: 90_000 }, async (t) => {
    const { client, cwd, initial } = await startPi(t, ephemeral ? ["--no-session"] : []);
    assert.equal(!initial.sessionFile, ephemeral);
    assert.equal((await client.newSession()).cancelled, false);
    const fresh = await client.getState();
    assert.notEqual(fresh.sessionId, initial.sessionId);
    assert.equal(!fresh.sessionFile, ephemeral);

    const saved = sessionHeader(cwd, CURRENT_SESSION_VERSION);
    const path = join(cwd, "saved.jsonl");
    await writeFile(path, JSON.stringify(saved) + "\n");
    assert.equal((await client.switchSession(path)).cancelled, false);
    const resumed = await client.getState();
    assert.equal(resumed.sessionId, saved.id);
    assert.equal(resumed.sessionFile, path);
  });
}
