import { deadlineAt, duration, split } from "./clock.ts";
import { evaluate, normalize, windowFor, type Loop, type Policy } from "./loop.ts";
import type { StartParams } from "./schema.ts";

export const help =
  "/persistent [goal] [for 2h | until HH:mm | until ISO | N] [--fresh] [--preflight] [--delay 5m] mission\n/persistent goal [for 2h] mission :: check 1 :: check 2\n/persistent for 2h --goal mission\nstatus · history · windows · renew 2h · renew until HH:mm · preflight on|off · pause · resume · wait 5m · extend 30m · time 2h · until 09:00 · delay 0 · prompt · append · rule · guide · stop";

function goalText(text: string) {
  const [mission, ...checks] = text.split(/(?:^|\s+)::(?=\s|$)/).map((x) => x.trim());
  if (!mission || checks.some((c) => !c)) throw Error("Empty goal or criterion");
  return { mission, criteria: checks.length ? checks : [mission] };
}

const obsoleteZone =
  /^(?:UTC\b|GMT\b|--zone\b|(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Brazil|Canada|Chile|Etc|Europe|Indian|Mexico|Pacific|SystemV|US)\/)/i;

export function parseStart(input: string, now: number) {
  const p: StartParams = { mission: "" };
  const [prefix, body] = split(input);
  const goal = prefix === "goal";
  let rest = goal ? body.replace(/^--(until|for)\s+/, "$1 ") : input.trim();
  const [kind, tail] = split(rest);
  if (kind === "for") [p.duration, rest] = split(tail);
  else if (kind === "until") {
    [p.deadline, rest] = split(tail);
    // Refuse obsolete zone syntax rather than silently scheduling in the host zone.
    if (obsoleteZone.test(rest))
      throw Error("Use ISO with offset for a named zone; use -- before literal mission text");
  } else if (/^\d+$/.test(kind)) {
    p.iterations = Number(kind);
    rest = tail;
  }
  while (rest.startsWith("--")) {
    const [flag, args] = split(rest);
    rest = args;
    if (flag === "--") break;
    if (flag === "--fresh" || flag === "--preflight") {
      p[flag === "--fresh" ? "fresh" : "preflight"] = true;
      continue;
    }
    if (flag === "--goal" && !goal) {
      p.continueAfterGoal = true;
      continue;
    }
    const [value, next] = split(rest);
    rest = next;
    const name = flag === "--max" ? "iterations" : flag.slice(2);
    if (name === "iterations" || name === "cost" || name === "tokens") p[name] = Number(value);
    else if (name === "delay" || name === "active" || name === "reserve" || name === "timeout") p[name] = value;
    else throw Error(`Unknown option: ${flag}`);
  }
  return normalize({ ...p, ...(goal || p.continueAfterGoal ? goalText(rest) : { mission: rest }) }, now, true);
}

export function editPolicy(policy: Policy, op: keyof Policy, arg: string) {
  const [action, value] = split(arg),
    list = policy[op].slice();
  if (action === "list") return policy;
  if (action === "add" && value) list.push(value);
  else if (action === "remove" && Number.isInteger(+value) && +value > 0 && +value <= list.length)
    list.splice(+value - 1, 1);
  else throw Error(`${op} add TEXT | remove N | list`);
  return { ...policy, [op]: list };
}

export function editLoop(s: Loop, op: string, arg: string, t: number, idle: boolean): Loop {
  if (op === "renew") {
    if (!idle) throw Error("Wait for Pi to be idle");
    const expired = s.state === "paused" && s.deadline && t >= s.deadline;
    if (!expired && !(s.state === "stopped" && ["deadline", "reported"].includes(s.reason)))
      throw Error("Renew only an expired or reported window");
    const [kind, rest] = split(arg);
    const next = kind === "until" ? editLoop(s, "until", rest, t, idle) : editLoop(s, "time", arg, t, idle);
    const limit = evaluate(next, t);
    if (limit) throw Error("Cannot renew: " + limit.reason);
    const windows = s.windows.slice(-9);
    windows[windows.length - 1] = { ...windows.at(-1)!, deadline: s.deadline };
    windows.push({ started: t, attempts: s.attempts, tokens: s.usedTokens, spent: s.spent });
    return {
      ...next, windows, state: "running", reason: "", wake: 0, failures: 0, repeats: 0,
      rotate: s.fresh, workTimes: [], originalExpression: "renew " + arg,
    };
  }
  if (op === "preflight") {
    if (arg !== "on" && arg !== "off") throw Error("Use preflight on or off");
    return { ...s, preflight: arg === "on" };
  }
  if (op === "resume" || op === "wait") {
    if (!idle) throw Error("Wait for Pi to be idle");
    const reset = s.reason === "fresh handoff" ? {} : { failures: 0, repeats: 0 };
    if (op === "resume") {
      if (s.state === "running" && !s.wake) throw Error("Already running");
      return { ...s, ...reset, state: "running", reason: "", wake: 0 };
    }
    const [when, target] = split(arg);
    const wake = when === "until" ? deadlineAt(target, t, true).deadline : t + duration(arg);
    if (s.deadline && wake >= s.deadline - s.reserve) throw Error("Wake must precede cleanup");
    return { ...s, ...reset, wake, state: "running", reason: "" };
  }
  if (op === "delay") return { ...s, delay: arg === "0" ? 0 : duration(arg) };
  if (op === "prompt" || op === "append") {
    if (!arg) throw Error("Missing instruction");
    if (s.goal && !idle) throw Error("Pause before editing a goal");
    const next = s.goal && op === "prompt" ? goalText(arg) : undefined;
    const mission = op === "append" ? `${s.mission}\n${arg}` : (next?.mission ?? arg);
    const criteria = next?.criteria ?? s.goal?.checks.map((c) => c.criterion);
    const checks = criteria?.map((criterion) => ({
      criterion: op === "append" && criteria.length === 1 && criterion === s.mission ? mission : criterion,
    }));
    return {
      ...s,
      mission,
      goal: s.goal && checks ? { mode: s.goal.mode, checks } : undefined,
      checkpoint: "",
      workTimes: [],
      repeats: 0,
    };
  }
  if (!["time", "extend", "until"].includes(op)) throw Error("Stop the existing loop first");
  const target = op === "until" ? deadlineAt(arg, t, true) : undefined;
  const extend = op === "extend" && s.deadline > t;
  const deadline = target?.deadline ?? (extend ? s.deadline : t) + duration(arg);
  if (s.explicitReserve >= deadline - t) throw Error("Reserve must be shorter than the time window");
  return {
    ...s,
    deadline,
    zone: target?.zone ?? s.zone,
    drained: false,
    earlyDrain: false,
    reserve: s.explicitReserve || windowFor(deadline - t),
    originalExpression: extend ? s.originalExpression : `${op} ${arg}`,
    durationMs: extend ? s.durationMs + (deadline - s.deadline) : Math.round(deadline - t),
  };
}
