import { expect, test } from "bun:test";
import type { FoundProblem } from "@/web/problems.ts";
import { mostUrgent } from "./urgent.ts";

const problem = (more: Partial<FoundProblem>): FoundProblem => ({
  id: "one",
  level: "warning",
  title: "One",
  href: "/",
  ...more,
});

test("a current battery alert comes before an old outage", () => {
  const outage = problem({
    id: "offline",
    level: "critical",
    title: "Workshop server is offline",
    since: "2026-12-25T06:00:00.000Z",
  });
  const battery = problem({
    id: "battery",
    onBattery: true,
    title: "Home server has 25 minutes left on battery",
    since: "2026-12-26T07:56:00.000Z",
  });
  expect(mostUrgent([outage, battery])?.title).toBe(battery.title);
  expect(mostUrgent([battery, outage])?.title).toBe(battery.title);
});

test("a recent warning doesn't hide a more serious problem", () => {
  const warning = problem({ since: "2026-12-26T07:56:00.000Z" });
  const critical = problem({ id: "critical", level: "critical" });
  expect(mostUrgent([critical, warning])).toBe(critical);
  expect(mostUrgent([])).toBeUndefined();
});
