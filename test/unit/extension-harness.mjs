import assert from "node:assert/strict";
import { entries as records } from "../../extensions/lib/entries.ts";
import { recover } from "../../extensions/lib/state.ts";
import extension from "../../extensions/lib/controller.ts";

export function harness(
  t,
  {
    failWrite = () => false,
    autoStart = true,
    hasUI = true,
    confirm = async () => true,
    newSession,
    savedEntries = [],
    now = Date.UTC(2026, 11, 1),
  } = {},
) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  t.mock.method(performance, "now", () => Date.now());
  const hooks = {},
    prompts = [],
    entries = structuredClone(savedEntries),
    markers = [],
    statuses = [],
    busy = [],
    notices = [],
    userMessages = [];
  let idle = true,
    aborted = 0;
  const ctx = {
    model: { id: "fake" },
    hasUI,
    isIdle: () => idle,
    hasPendingMessages: () => false,
    abort() {
      aborted++;
      idle = true;
    },
    ...(newSession ? { newSession } : {}),
    sessionManager: {
      getLeafId: () => entries.at(-1)?.id,
      getEntry: (id) => entries[Number(id)],
      getSessionFile: () => "/tmp/session.jsonl",
    },
    ui: {
      confirm,
      setStatus(_, value) {
        statuses.push(value);
      },
      notify(message) {
        notices.push(message);
      },
    },
  };
  const emit = (name, event = {}) => hooks[name](event, ctx);
  const { handleCommand, requestStart, updateGoal } = extension(
    {
      events: {
        emit(name, data) {
          assert.equal(name, "pi-goal:busy");
          busy.push(data.count);
        },
      },
      on(name, fn) {
        hooks[name] = fn;
      },

      appendEntry(customType, data) {
        if (failWrite()) throw Error("disk full");
        entries.push({
          id: String(entries.length),
          parentId: entries.at(-1)?.id,
          type: "custom",
          customType,
          data: JSON.parse(JSON.stringify(data)),
        });
      },
      sendMessage(message) {
        idle = false;
        markers.push({ role: "custom", ...message });
        if (autoStart) {
          emit("before_agent_start", { messageType: "custom", message });
          prompts.push(emit("context", { messages: markers }).messages.at(-1).content);
        }
      },
      sendUserMessage(text, options) {
        userMessages.push({ text, options });
      },
    },
    records,
  );
  emit("session_start");
  function settle(text, stopReason = "stop", { tokens = 10, cost = 0.2 } = {}) {
    emit("message_end", {
      message: {
        role: "assistant",
        content: [{ type: "text", text }],
        usage: { totalTokens: tokens, cost: { total: cost } },
        stopReason,
      },
    });
    idle = true;
    emit("agent_settled", { aborted: stopReason === "aborted" });
  }
  return {
    ctx,
    emit,
    cmd: (args) => handleCommand(args, ctx),
    requestStart: (params, signal) => requestStart(params, ctx, signal),
    updateGoal,
    settle,
    prompts,
    busy,
    notices,
    userMessages,
    aborts: () => aborted,
    state: () => recover(records(ctx)).loop,
    entries,
    markers,
    statuses,
    tick: (ms) => t.mock.timers.tick(ms),
  };
}
