import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Snapshot } from "./state.ts";

// Only follow the active branch. A caller needing one checkpoint stops at the first match.
export function* entries(ctx: ExtensionContext): Generator<Snapshot> {
  const sm = ctx.sessionManager;
  for (let id = sm.getLeafId(); id;) {
    const entry = sm.getEntry(id);
    if (!entry) break;
    if (entry.type === "custom" && entry.customType === "pi-persistent:v1") yield entry.data as Snapshot;
    id = entry.parentId;
  }
}
