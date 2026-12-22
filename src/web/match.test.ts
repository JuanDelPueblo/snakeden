import { expect, test } from "bun:test";
import { match } from "@/web/match.ts";

test("the start of a name wins over the middle and over other words", () => {
  const scores = [
    ["Grafana"],
    ["Cloud Grafana"],
    ["Photografana"],
    ["Charts", "made with grafana"],
    ["Jellyfin"],
  ].map((words) => match("", "grafana", words));
  expect(scores).toEqual(scores.toSorted((a, b) => b - a));
  expect(new Set(scores).size).toBe(5);
  expect(scores.at(-1)).toBe(0);
});

test("words can come from the name and the machine together", () => {
  expect(match("", "jelly home", ["Jellyfin", "Home server"])).toBeGreaterThan(
    0,
  );
});
