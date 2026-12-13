import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Loop, Policy } from "./loop.ts";

// Full snapshots (including v1) carry policy. Deltas carry enough data for status/history.
type Progress = Pick<Loop, "state" | "attempts" | "reason" | "usedTokens"> & Partial<Loop>;
export type Snapshot = { loop?: Progress; policy?: Policy; checkedAt: number; v?: 2 };
export function snapshot(loop: Loop | undefined, policy: Policy, checkedAt: number): Snapshot {
  return { v: 2, checkedAt, loop, policy };
}

export function journal(pi: ExtensionAPI, key: string) {
  let previous: Loop | undefined,
    previousPolicy: Policy | undefined,
    depth = 0;
  return {
    reset() {
      previous = undefined;
    },
    write(s: Loop | undefined, policy: Policy, t: number) {
      let data = snapshot(s, policy, t);
      // Nested goal/policy changes are copy-on-write. Bound branch replay to 32 records.
      const cleared =
        !!s &&
        !!previous &&
        (Object.keys(previous) as (keyof Loop)[]).some((k) => previous![k] !== undefined && s[k] === undefined);
      if (s && previous && previousPolicy === policy && depth < 31 && !cleared) {
        const { state, attempts, reason, usedTokens } = s;
        const changes: Progress = { state, attempts, reason, usedTokens };
        for (const k of Object.keys(s) as (keyof Loop)[]) {
          if (s[k] !== previous[k]) Object.assign(changes, { [k]: s[k] });
        }
        data = { v: 2, checkedAt: t, loop: changes };
      }
      pi.appendEntry(key, structuredClone(data));
      previous = s && { ...s };
      previousPolicy = policy;
      depth = data.policy ? 0 : depth + 1;
    },
  };
}

export function recover(records: Iterable<Snapshot>) {
  const chain: Snapshot[] = [];
  for (const row of records) {
    chain.push(row);
    if (!row.policy) continue;
    const policy = structuredClone(row.policy);
    if (!row.loop) return { policy };
    const loop = structuredClone(
      Object.assign({}, ...chain.reverse().map((r) => r.loop)),
    ) as Loop & { policy?: Policy };
    // Older journals have no window baseline or admission samples.
    loop.windows ??= [{ started: null, attempts: 0, tokens: 0, spent: 0 }];
    loop.earlyDrain ??= false;
    loop.workTimes ??= [];
    loop.lastTokens ??= 0;
    loop.lastCost ??= 0;
    loop.uncertain ??= false;
    loop.cancellation ??= "";
    loop.preflight ??= false;
    if (!row.v) {
      delete loop.policy;
      if (loop.goal) loop.mission = loop.mission.split(/\s+::(?=\s|$)/)[0].trim();
    }
    return { loop, policy, checkedAt: chain.at(-1)!.checkedAt };
  }
  if (chain.length) throw Error("Incomplete persistent checkpoint");
  return {};
}

export function history(records: Iterable<Snapshot>) {
  const lines: string[] = [];
  const unresolved: Progress[] = [];
  const push = (s: Progress, checkpoint: string) => {
    const line = `#${s.attempts} ${s.state} ${s.reason} · ${s.usedTokens} tokens · ${checkpoint.slice(-160)}`;
    if (lines.at(-1) !== line) lines.push(line);
  };
  for (const { loop: s } of records) {
    if (!s) continue;
    if (s.checkpoint === undefined) {
      unresolved.push(s);
      continue;
    }
    for (const item of unresolved) {
      push(item, s.checkpoint);
      if (lines.length === 10) break;
    }
    unresolved.length = 0;
    if (lines.length === 10) break;
    push(s, s.checkpoint);
    if (lines.length === 10) break;
  }
  for (const item of unresolved) {
    if (lines.length === 10) break;
    push(item, "");
  }
  return lines.reverse().join("\n") || "No loop history in this branch";
}
