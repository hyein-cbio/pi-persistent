import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const cli = resolve("node_modules/.bin/pi");
const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);
  return (sorted[half] + sorted[sorted.length - 1 - half]) / 2;
};

// Do not use RpcClient.start(): its startup sleep would distort the timing.
async function sample(cwd, pkg, tmpdir) {
  const agent = join(cwd, "agent");
  mkdirSync(tmpdir, { recursive: true });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: pkg ? [pkg] : [] }));
  const env = {
    PATH: process.env.PATH,
    HOME: cwd,
    PI_CODING_AGENT_DIR: agent,
    PI_OFFLINE: "1",
    TMPDIR: tmpdir,
    NODE_COMPILE_CACHE: join(tmpdir, "node-cache"),
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
  };
  const start = performance.now();
  const child = spawn(process.execPath, [cli, "--mode", "rpc", "--no-session", "--no-context-files"], {
    cwd,
    env,
  });
  const closed = once(child, "close");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 15000);
  let elapsed,
    commands,
    stderr = "";
  child.stderr.setEncoding("utf8").on("data", (s) => (stderr += s));
  const lines = createInterface({ input: child.stdout });
  const send = (type) => child.stdin.write(JSON.stringify({ type, id: type }) + "\n");
  let failed = false;
  try {
    send("get_state");
    for await (const line of lines) {
      const event = JSON.parse(line);
      assert.ok(event.type !== "extension_error" && event.success !== false, line);
      if (event.id === "get_state") {
        elapsed = performance.now() - start;
        send("get_commands");
      } else if (event.id === "get_commands") {
        commands = event.data.commands.map((c) => c.name);
        break;
      }
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    lines.close();
    child.stdin.end();
    const [code] = await closed;
    clearTimeout(timeout);
    if (!failed) assert.equal(code, 0, stderr);
  }
  assert.ok(elapsed && commands, stderr);
  for (const name of ["persistent", "skill:pi-persistent"])
    assert.equal(commands.includes(name), !!pkg, `Unexpected ${name} registration: ${commands}`);
  return elapsed;
}

export async function benchmark(cwd, installed, full) {
  mkdirSync(join(cwd, "agent"), { recursive: true });
  const reference = full && process.env.PI_BENCH_REFERENCE;
  const paths = { base: null, packed: installed };
  if (reference) paths.previous = resolve(reference);
  const orders = reference ? ["012", "120", "201", "210", "102", "021"] : ["01", "10"];
  const names = Object.keys(paths);
  const runs = full ? 24 : 6;
  for (const mode of ["warm", "cold"]) {
    const rows = [];
    for (let round = -1; round < runs; round++) {
      const row = {};
      for (const position of orders[(round + 1) % orders.length]) {
        const name = names[Number(position)];
        const tmp = join(cwd, mode === "warm" ? "warm" : `cold-${round}-${name}`);
        row[name] = await sample(cwd, paths[name], tmp);
      }
      if (round >= 0) rows.push(row);
    }
    const baseline = median(rows.map((r) => r.base));
    const overhead = median(rows.map((r) => r.packed - r.base));
    console.log(
      `${mode} (${runs} runs, ms)`,
      Object.fromEntries(
        names.map((name) => [
          name,
          {
            median: median(rows.map((r) => r[name])).toFixed(2),
            p90: rows
              .map((r) => r[name])
              .sort((a, b) => a - b)
              [Math.ceil(runs * 0.9) - 1].toFixed(2),
          },
        ]),
      ),
      "paired overhead:",
      overhead.toFixed(2),
    );
    // The deterministic lazy-load check is primary. Tolerate noisy shared CI machines.
    const limit = Math.max(35, baseline * 0.25);
    assert.ok(
      overhead < limit,
      `${mode} startup overhead ${overhead.toFixed(1)} ms exceeds ${limit.toFixed(1)} ms`,
    );
  }
}
