import { entries } from "./lib/entries.ts";
import { startParameters, goalParameters } from "./lib/schema.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Engine = ReturnType<typeof import("./lib/controller.ts").default>;

export default function persistent(pi: ExtensionAPI) {
  // Share one in-flight import per Pi runtime. Never share session state across replacements.
  let engine: Promise<Engine> | undefined;
  let ready = false;
  function load(ctx: ExtensionContext, saved = entries(ctx)) {
    return (engine ??= import("./lib/controller.ts")
      .then((module) => {
        const instance = module.default(pi, entries, ctx, saved);
        ready = true;
        return instance;
      })
      .catch((error) => {
        engine = undefined;
        throw error;
      }));
  }
  async function restoreIfNeeded(_event: unknown, ctx: ExtensionContext) {
    if (ready) return;
    if (engine) {
      const loaded = await engine.catch(() => undefined);
      if (loaded) {
        loaded.restore(ctx);
        return;
      }
    }
    const branch = entries(ctx);
    const first = branch.next().value;
    if (!first?.loop || first.loop.state === "stopped") return;
    await load(
      ctx,
      (function* () {
        yield first;
        yield* branch;
      })(),
    );
  }
  pi.on("session_start", restoreIfNeeded);
  pi.on("session_tree", restoreIfNeeded);
  pi.registerCommand("persistent", {
    description: "Time-aware work loop. /persistent help",
    async handler(args, ctx) {
      await (await load(ctx)).handleCommand(args, ctx);
    },
  });
  pi.registerTool({
    name: "persistent_goal",
    label: "Goal checklist",
    description:
      "Read the current checklist with {}. Only during an automatic goal turn: provide a 1-based criterion and concrete verification evidence, or criterion and reopen:true to invalidate it. Updates commit on a clean turn ending. Never treat an assertion as independent verification.",
    parameters: goalParameters,
    async execute(_id, params, _signal, _update, ctx) {
      const { updateGoal } = await load(ctx);
      const text = updateGoal(params.criterion, params.evidence, params.reopen);
      return { content: [{ type: "text", text }], details: {} };
    },
  });
  pi.registerTool({
    name: "persistent_start",
    label: "Schedule persistent work",
    description:
      "Request approval for one bounded autonomous work loop after this turn settles. Read the pi-persistent skill first. Only for explicit user requests; never call from a loop.",
    promptSnippet: "Schedule explicitly requested repeated work using the pi-persistent skill",
    parameters: startParameters,
    async execute(_id, params, signal, _update, ctx) {
      const queued = await (await load(ctx)).requestStart(params, ctx, signal);
      const text = queued
        ? "Approved and queued. Finish this turn now; the controller starts when idle."
        : "Not approved. No loop scheduled.";
      return { content: [{ type: "text", text }], details: { queued } };
    },
  });
}
