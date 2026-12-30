import { expect, test } from "bun:test";
import { reduce } from "../core";
import { applyDelta } from "./delta";
import type { State, Op } from "./types";

test("sparse batches retain the same branches and vector as full Blood reduction", () => {
  let expected: State = { scope: "s", vector: {}, heads: {} },
    actual = structuredClone(expected);
  for (let n = 1; n <= 60; n++) {
    const ops: Op[] = ["a", "b", "c"].map((actor, i) => ({
      scope: "s",
      actor,
      seq: n,
      deps: { ...expected.vector },
      key: ["__proto__", "constructor", "目录/笔记", ""][
        ((n % 3 === 0 ? 0 : i) + n) % 4
      ],
      kind: n % 5 === 0 ? "delete" : "put",
      value: n % 5 === 0 ? "" : actor + n,
    }));
    expected = reduce(expected, ops);
    actual = applyDelta(actual, ops);
    expect(actual).toEqual(expected);
  }
  const copy = structuredClone(actual);
  expect(() =>
    applyDelta(actual, [
      {
        scope: "s",
        actor: "new",
        seq: 2,
        deps: { new: 1 },
        key: "k",
        kind: "put",
        value: "x",
      },
    ]),
  ).toThrow();
  expect(actual).toEqual(copy);
});
