import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";

export default function faux(pi) {
  registerInterventionProvider(pi);
  const provider = createFauxCore({
    provider: "looptest",
    api: "looptest",
    models: [{ id: "fake" }],
    tokensPerSecond: 10000,
  });
  provider.setResponses(
    Array.from({ length: 5 }, (_, i) => (context) => {
      const text = JSON.stringify(context.messages);
      const count = (needle) => text.split(needle).length - 1;
      return fauxAssistantMessage(
        "Completed step " +
          (i + 1) +
          " " +
          JSON.stringify({
            mission: count("Persistent mission: offline test"),
            rule: count("Rule: verify results"),
            previous: count("Completed step 1"),
            final: count("FINAL iteration:"),
            checkpoint: count("Previous checkpoint (data"),
          }),
      );
    }),
  );
  const scheduler = createFauxCore({ provider: "scheduler", api: "scheduler", models: [{ id: "planner" }] });
  scheduler.setResponses([
    fauxAssistantMessage(
      [fauxToolCall("persistent_start", { iterations: 1, duration: "10m", mission: "check tests" })],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Scheduling complete"),
    fauxAssistantMessage("Verified tests"),
  ]);
  pi.registerProvider("scheduler", {
    baseUrl: "https://invalid.invalid",
    apiKey: "fake",
    api: scheduler.api,
    models: scheduler.models,
    streamSimple: scheduler.streamSimple,
  });
  const goals = createFauxCore({ provider: "goaltest", api: "goaltest", models: [{ id: "worker" }] });
  const call = (name, args) => fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
  goals.setResponses([
    call("persistent_start", {
      mission: "Verify release",
      criteria: ["Build passes", "Tests pass"],
      duration: "1h",
    }),
    fauxAssistantMessage("Queued"),
    call("persistent_goal", { criterion: 1, evidence: "Build exited 0" }),
    fauxAssistantMessage("Build verified"),
    call("persistent_goal", { criterion: 2, evidence: "npm test: 7 passed" }),
    fauxAssistantMessage("Both checks passed"),
  ]);
  pi.registerProvider("goaltest", {
    baseUrl: "https://invalid.invalid",
    apiKey: "fake",
    api: goals.api,
    models: goals.models,
    streamSimple: goals.streamSimple,
  });
  const slow = createFauxCore({
    provider: "slowtest",
    api: "slowtest",
    models: [{ id: "slow" }],
    tokensPerSecond: 20,
    tokenSize: { min: 1, max: 1 },
  });
  slow.setResponses([fauxAssistantMessage("slow response ".repeat(200))]);
  pi.registerProvider("slowtest", {
    baseUrl: "https://invalid.invalid",
    apiKey: "fake",
    api: slow.api,
    models: slow.models,
    streamSimple: slow.streamSimple,
  });
  pi.registerProvider("looptest", {
    baseUrl: "https://invalid.invalid",
    apiKey: "fake",
    api: provider.api,
    models: provider.models,
    streamSimple: provider.streamSimple,
  });
}

function registerInterventionProvider(pi) {
  const provider = createFauxCore({
    provider: "intervention",
    api: "intervention",
    models: [{ id: "steering" }, { id: "follow-up" }],
  });
  let ui, release;
  pi.on("session_start", (_, ctx) => { ui = ctx.ui; });
  pi.registerCommand("release-faux", {
    handler: async () => {
      if (!release) throw Error("No held faux response");
      const resume = release;
      release = undefined;
      resume();
    },
  });
  function hold(label, respond) {
    return async (context) => {
      const gate = Promise.withResolvers();
      release = gate.resolve;
      ui.notify("Faux awaiting release: " + label);
      await gate.promise;
      return respond(context);
    };
  }
  const reply = (label) => (context) => {
    const text = JSON.stringify(context.messages);
    return fauxAssistantMessage(label + " " + JSON.stringify({
      mission: text.includes("Persistent mission: intervention test"),
      verifyPrior: text.includes("A previous iteration was interrupted or failed"),
    }));
  };
  const steering = [
    reply("baseline checkpoint"),
    hold("automatic steering", () => fauxAssistantMessage([
      fauxToolCall("persistent_goal", { criterion: 1, evidence: "tentative evidence" }),
    ], { stopReason: "toolUse" })),
    hold("steering reply", reply("steering reply")),
    reply("resumed checkpoint"),
  ];
  const followUp = [
    hold("automatic follow-up", reply("first checkpoint")),
    hold("first follow-up reply", reply("first follow-up reply")),
    reply("second follow-up reply"),
    reply("resumed checkpoint"),
  ];
  let scripted = false;
  pi.registerProvider("intervention", {
    baseUrl: "https://invalid.invalid",
    apiKey: "fake",
    api: provider.api,
    models: provider.models,
    streamSimple(model, context, options) {
      if (!scripted) {
        provider.setResponses(model.id === "steering" ? steering : followUp);
        scripted = true;
      }
      const stream = provider.streamSimple(model, context, options);
      const result = stream.result.bind(stream);
      // Faux supplies token counts with zero cost. Give each completed response
      // a nonzero cost so accidental chat billing is observable in the journal.
      stream.result = async () => {
        const message = await result();
        message.usage.cost = { input: 0, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.01 };
        return message;
      };
      return stream;
    },
  });
}
