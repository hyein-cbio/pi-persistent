import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { StartParams } from "./schema.ts";
import type { entries } from "./entries.ts";
import { clock, split } from "./clock.ts";
import { editLoop, editPolicy, help, parseStart } from "./commands.ts";
import { checklist, recordCheck } from "./goal.ts";
import {
  assistantText,
  billingUnits,
  createLoop,
  evaluate,
  finishStep,
  isMarker,
  markerType,
  modelContext,
  normalize,
  phase,
  preflight,
  windowHistory,
  workEstimate,
  status,
  summary,
  toolBlock,
} from "./loop.ts";
import type { Flight, Loop, Policy, StartOptions } from "./loop.ts";
import { history, journal, recover, snapshot } from "./state.ts";

type Request = { id: string; options: StartOptions; approved: boolean };
export default function controller(
  pi: ExtensionAPI,
  records: typeof entries,
  initial?: ExtensionContext,
  saved?: ReturnType<typeof entries>,
) {
  const { key } = records;
  const store = journal(pi, key);
  let now = clock(),
    ctx: ExtensionContext,
    command: ExtensionCommandContext | undefined;
  let policy: Policy = { rule: [], guide: [] },
    loop: Loop | undefined,
    flight: Flight | undefined,
    streaming: Loop | undefined,
    cancelling: Loop | undefined;
  let pending: Request | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false,
    rotating = false,
    dialogs = 0,
    held = false,
    lastStatus: string | undefined;

  function busy(value: boolean) {
    if (held === value) return;
    held = value;
    pi.events.emit("pi-goal:busy", { source: "pi-persistent", count: Number(value) });
  }
  function show() {
    const text = loop && loop.state !== "stopped" ? `↻ ${status(loop, now(), true)}` : undefined;
    if (text !== lastStatus) {
      ctx.ui.setStatus(key, text);
      lastStatus = text;
    }
  }
  function save() {
    store.write(loop, policy, now());
    show();
  }
  function safeSave() {
    try {
      save();
    } catch (error) {
      show();
      ctx.ui.notify("Checkpoint storage failed: " + String(error), "error");
    }
  }
  function account() {
    if (loop && flight) {
      const t = performance.now();
      loop.elapsed += t - flight.accounted;
      flight.accounted = t;
    }
  }
  function reset() {
    clearTimeout(timer);
    pending = undefined;
    flight = undefined;
    streaming = undefined;
    cancelling = undefined;
    command = undefined;
    dialogs = 0;
    busy(false);
    store.reset();
  }
  function restore(c: ExtensionContext, branch = records(c)) {
    reset();
    ctx = c;
    closed = false;
    const data = recover(branch);
    policy = data.policy ?? { rule: [], guide: [] };
    loop = data.loop;
    if (data.checkedAt && Number.isFinite(data.checkedAt)) now = clock(Math.max(now(), data.checkedAt));
    if (loop?.state === "running") {
      loop.state = "paused";
      loop.reason = "restored; /persistent resume";
    }
    if (loop?.deadline && loop.state !== "stopped" && now() >= loop.deadline) return halt("deadline");
    show();
  }
  function halt(reason: string, pause = false, abort = false) {
    if (!loop) return;
    clearTimeout(timer);
    account();
    if (abort && flight && !ctx.isIdle()) {
      cancelling = loop;
      loop.cancellation = "requested";
      ctx.abort();
    }
    flight = undefined;
    loop.state = pause ? "paused" : "stopped";
    loop.reason = reason;
    loop.wake = 0;
    busy(false);
    // Stopping must never be rolled back, even on a full disk.
    safeSave();
    ctx.ui.notify(summary(loop, now()), pause ? "warning" : "info");
  }

  // Keep all checks at their event boundaries, with a single decision and cancellation policy.
  function guard(
    s: Loop,
    t: number,
    boundary: "timer" | "start" | "tool" | "context" | "usage" | "settle",
    aborted = false,
  ) {
    account();
    const decision = evaluate(s, t, flight);
    if (!decision) return;
    const { reason, kind } = decision;
    if (boundary === "usage" && flight?.text) s.checkpoint = flight.text.slice(-3000);
    if ("settle" in decision && decision.settle && flight) {
      if (boundary === "usage") {
        safeSave();
        return reason;
      }
      if (boundary === "timer") {
        schedule(1000);
        return reason;
      }
      if (boundary === "settle" && !aborted && !s.reason && !/\[PAUSE\]$/.test(flight.text)) s.goal = flight.staged;
    }
    if (boundary === "start") ctx.abort();
    halt(reason, kind === "pause", boundary !== "settle" && boundary !== "start");
    return reason;
  }
  function schedule(ms = 0) {
    clearTimeout(timer);
    if (closed || rotating || loop?.state !== "running") return;
    const left = loop.deadline ? loop.deadline - now() : Infinity;
    timer = setTimeout(
      () =>
        tick().catch((error) => {
          if (!closed) halt(String(error), true, true);
        }),
      Math.max(0, Math.min(ms, left, flight ? 1000 : 30000)),
    );
    timer.unref();
  }
  async function rotate(s: Loop) {
    if (!command) return halt("Missing session command context", true);
    const data = snapshot({ ...s, rotate: false, state: "paused", reason: "fresh handoff" }, policy, now());
    rotating = true;
    try {
      const result = await command.newSession({
        parentSession: ctx.sessionManager.getSessionFile(),
        setup: async (sm) => {
          sm.appendCustomEntry(key, structuredClone(data));
        },
        withSession: async (next) => {
          await next.sendUserMessage("/persistent resume", { expandPromptTemplates: true });
        },
      });
      if (result.cancelled && !closed) halt("session switch cancelled", true);
    } finally {
      rotating = false;
    }
  }
  async function tick() {
    const s = loop,
      t = now();
    if (closed || rotating || s?.state !== "running" || guard(s, t, "timer")) return;
    show();
    if (flight) {
      const elapsed = t - flight.dispatched;
      if (!flight.confirmed && elapsed >= 30000) return halt("turn did not start", true, true);
      return schedule(Math.min(s.timeout ? s.timeout - elapsed : Infinity, s.active ? s.active - s.elapsed : Infinity));
    }
    let stage = phase(s, t);
    if (stage === "work" && s.wake > t)
      return schedule(Math.min(s.wake - t, s.deadline ? s.deadline - s.reserve - t : Infinity));
    if (stage === "drain" && s.drained) return schedule(s.deadline - s.reserve / 3 - t);
    // Keep the original wake time. A missed slot needs just one dispatch once idle.
    if (dialogs || !ctx.isIdle() || ctx.hasPendingMessages()) return schedule(1000);
    if (!ctx.model) return halt("select a model first", true);
    const overrun = preflight(s);
    if (overrun) return halt(overrun, true);
    const earlyDrain = stage === "work" && !!s.deadline && s.deadline - s.reserve - t < workEstimate(s);
    if (earlyDrain) stage = "drain";
    if (stage === "work" && s.rotate) return rotate(s);
    // Persist before dispatch; charge the iteration only when the matching prompt starts.
    commit({ ...s, earlyDrain: s.earlyDrain || earlyDrain, wake: 0, rotate: false });
    const id = crypto.randomUUID();
    flight = {
      id,
      deadline: s.deadline,
      reserve: s.reserve,
      stage,
      dispatched: t,
      accounted: performance.now(),
      text: "",
      confirmed: false,
    };
    pi.sendMessage(
      {
        customType: markerType,
        details: { dispatchId: id },
        content: `Persistent ${stage} #${s.attempts + 1}`,
        display: true,
      },
      { triggerTurn: true },
    );
    schedule(s.active ? s.active - s.elapsed : 1000);
  }

  if (initial) restore(initial, saved);
  pi.on("session_start", (_, c) => restore(c));
  pi.on("session_tree", (_, c) => restore(c));
  pi.on("session_shutdown", () => {
    closed = true;
    reset();
  });
  // A queued prompt can join an existing run before agent_settled. Release ownership
  // at delivery, not enqueue, so the user's reply never inherits our limits or tools.
  function yieldToUser() {
    if (!flight || !loop) return;
    if (flight.confirmed && flight.finish === "stop") return settleFlight(false);
    account();
    // An interrupted step keeps its attempt and uncertainty, not staged evidence.
    flight = undefined;
    if (loop.reason) return halt(loop.reason, true);
    safeSave();
    schedule();
  }
  pi.on("input", (event) => {
    pending = undefined;
    if (loop?.state !== "running" || event.source !== "extension") return;
    if (flight && event.streamingBehavior) loop.reason = "input queued";
    else halt("another extension", true);
  });
  pi.on("message_start", ({ message }) => {
    if (message.role === "assistant") streaming = flight?.confirmed ? loop : undefined;
    if (message.role === "user") yieldToUser();
    if (flight?.finish === "stop" && message.role === "custom" && !isMarker(message.customType, key))
      halt("another extension", true);
  });
  pi.on("ui_prompt_start", () => {
    dialogs++;
    if (loop?.state !== "running" || !flight?.confirmed) return;
    loop.reason = "waiting for user approval";
    safeSave();
  });
  pi.on("ui_prompt_end", () => {
    dialogs = Math.max(0, dialogs - 1);
  });
  pi.on("before_agent_start", (event, c) => {
    if (event.messageType === "user") return yieldToUser();
    if (!isMarker(event.message.customType, key)) {
      if (loop?.state === "running") halt("another prompt started", true);
      return;
    }
    ctx = c;
    const id = (event.message.details as { dispatchId?: string })?.dispatchId;
    if (!flight || loop?.state !== "running" || flight.id !== id) return c.abort();
    const t = now();
    if (flight.confirmed) return c.abort();
    if (guard(loop, t, "start")) return;
    // A delayed callback may beat the watchdog after sleep or a blocked event loop.
    if (t - flight.dispatched >= 30000) {
      c.abort();
      return halt("turn did not start", true);
    }
    try {
      // A crash after this write leaves a durable warning even without message_end.
      flight.stage = phase(loop, t);
      flight.deadline = loop.deadline;
      flight.reserve = loop.reserve;
      flight.verifyPrior = loop.uncertain;
      commit({ ...loop, attempts: loop.attempts + 1, uncertain: true, cancellation: "" });
      cancelling = undefined;
      flight.confirmed = true;
    } catch (error) {
      c.abort();
      halt(String(error), true);
    }
  });
  pi.on("tool_call", (event) => {
    if (!flight?.confirmed || !loop) return;
    const t = now(),
      reason = guard(loop, t, "tool") || toolBlock(phase(loop, t), event.toolName);
    if (reason) return { block: true, reason };
  });
  pi.on("context", (event) => {
    if (!flight?.confirmed || !loop) return;
    const t = now();
    if (guard(loop, t, "context")) return;
    const overrun = preflight(loop);
    if (overrun) return halt(overrun, true, true);
    return modelContext(event.messages, key, loop, flight, policy, t);
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant") return;
    const owned = streaming;
    streaming = undefined;
    if (!loop || (!flight?.confirmed && owned !== loop)) return;
    loop.lastTokens = message.usage.totalTokens;
    loop.lastCost = message.usage.cost.total;
    loop.usedTokens += loop.lastTokens;
    loop.spent = (billingUnits(loop.spent) + billingUnits(message.usage.cost.total)) / 1e9;
    if (!flight?.confirmed) return safeSave();
    flight.text = assistantText(message);
    flight.finish = message.stopReason;
    if (!guard(loop, now(), "usage") && message.stopReason === "toolUse") safeSave();
  });
  pi.on("agent_settled", (event, c) => {
    streaming = undefined;
    if (cancelling && cancelling === loop) {
      cancelling.cancellation = "settled";
      cancelling = undefined;
      safeSave();
    }
    if (pending) {
      if (!pending.approved || event.aborted || closed || c.hasPendingMessages()) {
        pending = undefined;
        return;
      }
      if (pending.options.deadline && now() >= pending.options.deadline) {
        pending = undefined;
        c.ui.notify("Approved deadline expired; no loop started.", "warning");
        return;
      }
      // Acquire a command context for newSession without serializing the mission as a command.
      pi.sendUserMessage(`/persistent --approved ${pending.id}`, { expandPromptTemplates: true });
      return;
    }
    if (!flight) return schedule();
    settleFlight(event.aborted);
  });
  function settleFlight(aborted: boolean) {
    const s = loop,
      t = now();
    if (!flight?.confirmed || !s || guard(s, t, "settle", aborted)) return;
    if (!aborted && !s.reason && flight.finish === "stop") {
      // Cleanup cannot establish that side effects from interrupted work were reconciled.
      s.uncertain = !!flight.verifyPrior && (flight.stage !== "work" || /\[PAUSE\]$/.test(flight.text));
    }
    const result = finishStep(s, flight, t, aborted);
    flight = undefined;
    if (result) return halt(result.reason, result.kind === "pause");
    try {
      save();
      schedule();
    } catch (error) {
      halt(String(error), true);
    }
  }

  // Publish edits only after persistence. Preserve identity for late usage after pause.
  function commit(next: Loop | undefined, nextPolicy = policy, replace = false) {
    if (replace) store.reset();
    store.write(next, nextPolicy, now());
    policy = nextPolicy;
    if (loop && next && !replace) Object.assign(loop, next);
    else loop = next;
    show();
  }
  async function handleCommand(args: string, c: ExtensionCommandContext) {
    try {
      if (rotating) throw Error("Session change in progress");
      ctx = c;
      command = c;
      const [op, arg] = split(args),
        notify = (text: string) => c.ui.notify(text, "info");
      if (op === "help") return notify(help);
      if (op === "windows") return notify(loop ? windowHistory(loop) : "No loop in this branch");
      if (op === "history") return notify(history(records(c)));
      if (op === "rule" || op === "guide") {
        const next = editPolicy(policy, op, arg);
        if (next !== policy) commit(loop, next);
        return notify(policy[op].map((x, i) => `${i + 1}. ${x}`).join("\n") || "Empty");
      }
      account();
      const t = now();
      if (!op || op === "status") return notify(loop ? summary(loop, t) : help);
      if (op === "stop" || op === "pause") {
        if (pending) {
          pending = undefined;
          return notify("Queued start cancelled");
        }
        if (!loop || loop.state === "stopped") throw Error("No open loop");
        return halt(op === "stop" ? "stopped by user" : "paused by user", op === "pause", true);
      }
      const idle = !flight && c.isIdle() && !c.hasPendingMessages();
      if (op === "renew") {
        if (!loop || pending) throw Error("No renewable loop or a start is pending");
        commit(editLoop(loop, op, arg, t, idle));
      } else if (
        ["resume", "preflight", "wait", "delay", "prompt", "append", "extend", "time"].includes(op) ||
        (op === "until" && !split(arg)[1])
      ) {
        if (!loop || loop.state === "stopped") throw Error("No open loop");
        commit(editLoop(loop, op, arg, t, idle));
      } else {
        const approved = op === "--approved" ? pending : undefined;
        if (op === "--approved") {
          if (!approved?.approved || approved.id !== arg) throw Error("No matching approval");
          pending = undefined;
        }
        if (loop && loop.state !== "stopped") throw Error("Stop the existing loop first");
        if (!idle) throw Error("Wait for Pi to be idle");
        commit(createLoop(approved?.options ?? parseStart(args, t), t), policy, true);
      }
      if (!loop) return;
      pending = undefined;
      busy(loop.state === "running");
      schedule();
      notify(status(loop, t));
    } catch (error) {
      c.ui.notify(String(error), "error");
    }
  }
  function updateGoal(criterion?: number, evidence?: string, reopen?: boolean) {
    if (!loop?.goal) throw Error("No goal in this session");
    if (criterion === undefined) {
      if (evidence !== undefined || reopen) throw Error("Specify the criterion number");
      return checklist(flight?.staged ?? loop.goal);
    }
    if (!flight?.confirmed || guard(loop, now(), "tool"))
      throw Error("Only the current automatic goal turn may update checks");
    const draft = structuredClone(flight.staged ?? loop.goal);
    recordCheck(draft, criterion, evidence, reopen);
    flight.staged = draft;
    return `Pending until this turn finishes successfully:\n${checklist(draft)}`;
  }
  async function requestStart(params: StartParams, c: ExtensionContext, signal?: AbortSignal) {
    if (closed || pending || rotating || (loop && loop.state !== "stopped"))
      throw Error("A loop or start request is already open");
    const options = normalize(params, now());
    if (!options.durationMs && !options.max) throw Error("Specify a deadline, duration or iteration count");
    if (!c.hasUI || signal?.aborted) return false;
    const request: Request = { id: crypto.randomUUID(), options, approved: false };
    pending = request;
    try {
      const preview = JSON.stringify({ ...params, iterations: options.max || undefined }, null, 2);
      const approved = await c.ui.confirm("Start autonomous Pi work?", preview, { signal });
      request.approved = approved && pending === request && !signal?.aborted && !closed;
      return request.approved;
    } finally {
      if (!request.approved && pending === request) pending = undefined;
    }
  }
  return { handleCommand, requestStart, updateGoal, restore };
}
