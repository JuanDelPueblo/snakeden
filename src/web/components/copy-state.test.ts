import { expect, test } from "bun:test";
import { copyParts, runWords, withoutRuns } from "./copy-state.tsx";

const at = "2026-01-01T00:00:00.000Z";

test("each state of a run has its words", () => {
  expect(runWords({ state: "waiting" })).toBe("Waiting");
  expect(runWords({ state: "uploading" })).toBe("Backing up");
  expect(runWords({ state: "uploading", percent: 0 })).toBe(
    "Backing up, 0\u00a0%",
  );
  expect(runWords({ state: "uploading", percent: 42 })).toBe(
    "Backing up, 42\u00a0%",
  );
  expect(runWords({ state: "uploaded" })).toBe("Uploaded, not checked yet");
  expect(runWords({ state: "failed" })).toBe("Couldn't back up");
});

test("a run doesn't hide the good copy from before", () => {
  const target = "Drive";
  expect(copyParts({ target })).toEqual({ words: "No backup yet" });
  expect(copyParts({ target, at })).toEqual({ at });
  expect(copyParts({ target, run: { state: "waiting" } })).toEqual({
    words: "Waiting",
  });
  expect(copyParts({ target, at, run: { state: "uploaded" } })).toEqual({
    at,
    words: "Uploaded, not checked yet",
  });
});

test("an old run can be left out", () => {
  expect(
    withoutRuns({
      ...{ id: "app:wiki", kind: "app", name: "Wiki" },
      copies: [{ target: "Drive", at, run: { state: "uploading" } }],
    }).copies,
  ).toEqual([{ target: "Drive", at }]);
});
