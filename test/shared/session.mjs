import { randomUUID } from "node:crypto";

// A header alone is a valid saved Pi session. No model request is needed.
export function sessionHeader(cwd, version) {
  return { type: "session", version, id: randomUUID(), timestamp: new Date().toISOString(), cwd };
}
