import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";

const cases = [
  ["docs only", ["README.md"], []],
  ["unit test only", ["test/unit/extension.test.mjs"], ["check-unit"]],
  ["integration test only", ["test/integration/latest-pi.test.mjs"], ["check-integration", "check-package"]],
  ["nested unit test", ["test/unit/session/new.test.mjs"], ["check-unit"]],
  ["bundled skill", ["skills/pi-persistent/SKILL.md"], ["check-integration", "check-package"]],
  ["build script", ["scripts/build.mjs"], ["check-package"]],
  ["startup benchmark", ["scripts/startup.mjs"], ["check-package"]],
  ["integration helper", ["test/integration/pi.mjs"], ["check-integration", "check-package"]],
  ["shared fixture", ["test/shared/session.jsonl"], ["check-integration", "check-package", "check-unit"]],
  [
    "package manifest",
    ["package.json"],
    ["check-dispatcher", "check-integration", "check-package", "check-unit"],
  ],
  [
    "TypeScript config",
    ["tsconfig.json"],
    ["check-dispatcher", "check-integration", "check-package", "check-unit"],
  ],
  ["extension source", ["extensions/index.ts"], ["check-integration", "check-package", "check-unit"]],
  [
    "removed integration test",
    ["test/integration/removed example.test.mjs"],
    ["check-integration", "check-package"],
  ],
  ["Modal SDK pin", ["ci/requirements.txt"], ["check-dispatcher"]],
  [
    "Nx manifest",
    ["ci/nx/package.json"],
    ["check-dispatcher", "check-integration", "check-package", "check-unit"],
  ],
  [
    "Nx installer",
    ["ci/nx/install.sh"],
    ["check-dispatcher", "check-integration", "check-package", "check-unit"],
  ],
  [
    "incremental workflow",
    [".github/workflows/incremental-ci.yml"],
    ["check-dispatcher", "check-integration", "check-package", "check-unit"],
  ],
];

for (const [name, files, expected] of cases) {
  test(`Nx affected: ${name}`, () => {
    const { status, stdout, stderr, error } = spawnSync(
      ".nx/installation/node_modules/.bin/nx",
      [
        "affected",
        "-t",
        "check-unit",
        "check-integration",
        "check-dispatcher",
        "check-package",
        "--stdin",
        "--graph=stdout",
      ],
      {
        cwd: new URL("../../", import.meta.url),
        env: { ...process.env, NX_DAEMON: "false", NX_NO_CLOUD: "true" },
        encoding: "utf8",
        input: files.join("\n"),
      },
    );
    assert.ifError(error);
    assert.equal(status, 0, stdout + stderr);
    const { tasks, dependencies } = JSON.parse(stdout).tasks;
    const prepare = "pi-persistent:prepare-dependencies";
    const consumers = expected.filter((name) => ["check-integration", "check-package"].includes(name));
    for (const name of consumers)
      assert.ok(dependencies["pi-persistent:" + name].some((dep) => (dep.id ?? dep) === prepare));
    assert.deepEqual(
      Object.values(tasks)
        .map(({ target }) => target.target)
        .sort(),
      consumers.length ? [...expected, "prepare-dependencies"] : expected,
    );
  });
}
