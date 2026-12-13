import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";

const checkout = fileURLToPath(new URL("../../", import.meta.url));
export const packageRoot = process.env.PI_PERSISTENT_PACKAGE_ROOT || checkout;

export async function workspace(t, teardown) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-persistent-"));
  t.after(async () => {
    try {
      await teardown?.();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
  return { cwd, agentDir: join(cwd, "agent") };
}

export async function startPi(t, args = []) {
  const events = [];
  let client;
  const { cwd, agentDir } = await workspace(t, async () => {
    await client?.stop();
    assert.deepEqual(
      events.filter((event) => event.type === "extension_error"),
      [],
    );
  });
  client = new RpcClient({
    cliPath: join(checkout, "node_modules/.bin/pi"),
    cwd,
    env: { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" },
    args: [
      "--no-extensions",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--session-dir",
      join(cwd, "sessions"),
      "--extension",
      packageRoot,
      ...args,
    ],
  });
  let cursor = 0,
    wake;
  client.onEvent((event) => {
    events.push(event);
    wake?.();
  });
  // Consume matches in order, including events emitted before prompt() resolves.
  function waitForEvent(label, predicate, timeout = 7000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        wake = undefined;
        reject(
          new Error(
            "Timed out waiting for " +
              label +
              ": " +
              JSON.stringify(events.slice(-5)).slice(-1200) +
              client.getStderr(),
          ),
        );
      }, timeout);
      wake = () => {
        while (cursor < events.length) {
          const event = events[cursor++];
          if (!predicate(event)) continue;
          clearTimeout(timer);
          wake = undefined;
          resolve(event);
          break;
        }
      };
      wake();
    });
  }
  await client.start();
  const initial = await client.getState();
  const notice = (text) => waitForEvent(text, (e) => e.method === "notify" && e.message?.includes(text));
  return { client, cwd, events, initial, waitForEvent, notice };
}
