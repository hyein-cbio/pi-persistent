import { Type, type Static } from "typebox";
const interval = Type.String({ description: "Elapsed time such as 5m or 2h30m" });
export const startParameters = Type.Object(
  {
    mission: Type.String({ minLength: 1 }),
    criteria: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        description:
          "Enables goal mode. Stop when all criteria have evidence. Without a time or count cap, defaults to 20 iterations.",
      }),
    ),
    continueAfterGoal: Type.Optional(
      Type.Boolean({ description: "Keep improving after success; requires criteria and a time limit." }),
    ),
    duration: Type.Optional(interval),
    deadline: Type.Optional(Type.String({ description: "Future ISO timestamp with Z or numeric offset" })),
    iterations: Type.Optional(Type.Integer({ minimum: 1 })),
    fresh: Type.Optional(Type.Boolean()),
    preflight: Type.Optional(
      Type.Boolean({ description: "Pause if repeating the last model request would exceed remaining tokens or cost." }),
    ),
    delay: Type.Optional(interval),
    reserve: Type.Optional(interval),
    timeout: Type.Optional(interval),
    active: Type.Optional(interval),
    tokens: Type.Optional(Type.Integer({ minimum: 1 })),
    cost: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
  },
  { additionalProperties: false },
);
export type StartParams = Static<typeof startParameters>;

export const goalParameters = Type.Object(
  {
    criterion: Type.Optional(Type.Integer({ minimum: 1 })),
    evidence: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
    reopen: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
