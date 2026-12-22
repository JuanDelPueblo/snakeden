import { expect, spyOn, test } from "bun:test";
import { hideInLog, logError } from "./log.ts";

test("a key inside an error or its cause never reaches the log", () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  hideInLog(["very-secret-key", ""]);
  logError(
    "Reading failed",
    new Error("GET /?key=very-secret-key", {
      cause: { headers: { "X-Api-Key": "very-secret-key" } },
    }),
  );
  const text = log.mock.calls.join();
  log.mockRestore();
  expect(text).toContain("Reading failed");
  expect(text).toContain("[hidden]");
  expect(text).toContain("log.test.ts");
  expect(text).not.toContain("hideInLog(");
  expect(text).not.toContain("very-secret-key");
});
