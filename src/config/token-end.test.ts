import { expect, test } from "bun:test";
import { aboutTokenEnd, readTokenEnd } from "./token-end.ts";

const read = (text: string) =>
  readTokenEnd(new Headers({ "github-authentication-token-expiration": text }));

test("the end of a token is read in each way that GitHub writes it", () => {
  expect(read("2027-01-06 08:39:44 UTC")).toBe("2027-01-06T08:39:44.000Z");
  expect(read("2027-01-06 08:39:44 -0430")).toBe("2027-01-06T13:09:44.000Z");
  expect(read("2027-01-06 08:39:44 +0200")).toBe("2027-01-06T06:39:44.000Z");
  for (const other of ["", "never", "2027-13-45 08:39:44 UTC", "2027-01-06"]) {
    expect(read(other)).toBeUndefined();
  }
  expect(readTokenEnd(new Headers())).toBeUndefined();
});

test("a token is worth a word two weeks before its end", () => {
  const token = { name: "GITHUB_TOKEN", endsAt: "2027-01-20T12:00:00.000Z" };
  const at = (now: string) => aboutTokenEnd(token, "Save it.", new Date(now));
  expect(at("2027-01-06T11:59:59Z")).toBeUndefined();
  const soon = at("2027-01-06T12:00:00Z");
  expect(soon).toEqual({
    level: "warning",
    title: "GITHUB_TOKEN ends on 20 January 2027",
    text: "Create a new token on GitHub. Save it.",
    since: "2027-01-06T12:00:00.000Z",
  });
  // The same words each day, so that it rings only once.
  expect(at("2027-01-19T12:00:00Z")).toEqual(soon);
  expect(at("2027-01-20T12:00:00Z")).toMatchObject({
    ...{ level: "critical", title: "GITHUB_TOKEN ended on 20 January 2027" },
  });
  const day = new Date("2027-01-10T12:00:00Z");
  expect(aboutTokenEnd(token, "Save it.", day, { service: "ntfy" })?.text).toBe(
    "Create a new token in ntfy. Save it.",
  );
});
