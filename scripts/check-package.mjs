import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { benchmark } from "./startup.mjs";

function installTarball(dir) {
  const npm = (...args) => execFileSync("npm", args, { stdio: "inherit" });
  npm("pack", "--pack-destination", dir, "--silent");
  const files = readdirSync(dir).filter((f) => f.endsWith(".tgz"));
  assert.equal(files.length, 1);
  // Pi provides peers. No network, other package installs or lifecycle hooks on the consumer side.
  npm(
    "install",
    "--prefix",
    dir,
    "--offline",
    "--legacy-peer-deps",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    join(dir, files[0]),
  );
  const root = join(dir, "node_modules", "@hyein-cbio", "pi-persistent");
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.deepEqual(manifest.pi.extensions, ["./extensions"]);
  assert.deepEqual(manifest.pi.skills, ["./skills"]);
  assert.deepEqual(readdirSync(join(root, "extensions"), { recursive: true }).sort(), [
    "dist",
    "dist/controller.js",
    "index.js",
  ]);
  assert.match(readFileSync(join(root, "skills/pi-persistent/SKILL.md"), "utf8"), /^name: pi-persistent$/m);
  return root;
}

async function checkLazyLoad(root) {
  const controller = pathToFileURL(join(root, "extensions/dist/controller.js")).href;
  let loads = 0;
  const hooks = registerHooks({
    load(url, context, next) {
      if (url === controller) loads++;
      return next(url, context);
    },
  });
  try {
    const { default: register } = await import(pathToFileURL(join(root, "extensions/index.js")));
    const events = new Map(),
      tools = [],
      commands = new Map();
    register({
      on: (name, fn) => events.set(name, fn),
      registerTool: (t) => tools.push(t.name),
      registerCommand: (name, c) => commands.set(name, c),
    });
    await events.get("session_start")({}, { sessionManager: { getLeafId: () => undefined } });
    for (const entries of [
      [],
      [{ type: "custom", customType: "pi-persistent:v1", data: { loop: { state: "stopped" } } }],
    ]) {
      await events.get("session_start")(
        {},
        { sessionManager: { getLeafId: () => "leaf", getEntry: () => entries.at(-1) } },
      );
    }
    assert.equal(loads, 0, "idle startup evaluated the controller");
    assert.deepEqual([...events.keys()].sort(), ["session_start", "session_tree"]);
    assert.deepEqual(tools.sort(), ["persistent_goal", "persistent_start"]);
    const ctx = { sessionManager: { getLeafId: () => undefined }, ui: { notify() {}, setStatus() {} } };
    await commands.get("persistent").handler("help", ctx);
    assert.equal(loads, 1);
    assert.ok(events.has("agent_settled"));
  } finally {
    hooks.deregister();
  }
}

const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-persistent-pack-")));
try {
  const installed = installTarball(dir);
  const full = process.argv.includes("--benchmark");
  await checkLazyLoad(installed);
  if (!full)
    execFileSync("npm", ["run", "test:integration"], {
      stdio: "inherit",
      env: { ...process.env, PI_PERSISTENT_PACKAGE_ROOT: installed },
    });
  await benchmark(join(dir, "benchmark"), installed, full);
} finally {
  rmSync(dir, { force: true, recursive: true });
}
