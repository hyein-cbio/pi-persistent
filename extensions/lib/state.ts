import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Loop, Policy } from "./loop.ts";

export const key = "pi-persistent:v1";
// Full snapshots (including v1) carry policy. Deltas carry enough data for status/history.
type Progress = Pick<Loop, "state" | "attempts" | "reason" | "usedTokens"> & Partial<Loop>;
export type Snapshot = { loop?: Progress; policy?: Policy; checkedAt: number; v?: 2 };
export function snapshot(loop: Loop | undefined, policy: Policy, checkedAt: number): Snapshot {
  return { v: 2, checkedAt, loop, policy };
}

export function journal(pi: ExtensionAPI) {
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
      if (s && previous && previousPolicy === policy && depth < 31) {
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
    if (!row.loop) return { policy: row.policy };
    const loop = Object.assign({}, ...chain.reverse().map((r) => r.loop)) as Loop & { policy?: Policy };
    if (!row.v) {
      delete loop.policy;
      if (loop.goal) loop.mission = loop.mission.split(/\s+::(?=\s|$)/)[0].trim();
    }
    return { loop, policy: row.policy, checkedAt: chain.at(-1)!.checkedAt };
  }
  if (chain.length) throw Error("Incomplete persistent checkpoint");
  return {};
}

export function history(records: Iterable<Snapshot>) {
  const lines: string[] = [];
  for (const { loop: s } of records) {
    if (!s) continue;
    const line = `#${s.attempts} ${s.state} ${s.reason} · ${s.usedTokens} tokens · ${s.checkpoint?.slice(-160) ?? ""}`;
    if (lines.at(-1) !== line) lines.push(line);
    if (lines.length === 10) break;
  }
  return lines.reverse().join("\n") || "No loop history in this branch";
}
