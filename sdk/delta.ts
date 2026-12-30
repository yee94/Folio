import { reduce } from "../core";
import type { Op, State } from "./types";

// Only for an exclusively owned, previously validated state. Each register is
// independent once Blood has the full causal vector. Replay may refer to an
// existing operation under a different key, so keep the full equivocation check.
export function applyDelta(state: State, ops: Op[]): State {
  const heads: State["heads"] = Object.create(null);
  for (const op of ops) {
    const seen = Object.hasOwn(state.vector, op.actor)
      ? state.vector[op.actor]
      : 0;
    if (op.seq <= seen) return reduce(state, ops);
    if (Object.hasOwn(state.heads, op.key)) heads[op.key] = state.heads[op.key];
  }
  const next = reduce({ scope: state.scope, vector: state.vector, heads }, ops);
  // No mutation until the entire batch was accepted. Preserve arbitrary keys.
  for (const [k, v] of Object.entries(next.heads)) {
    Object.defineProperty(state.heads, k, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  state.vector = next.vector;
  return state;
}
