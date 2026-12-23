import { expect, test } from "bun:test";
import { connected } from "@/web/components/usage-chart.tsx";

test("a gap stays a gap in the chart", () => {
  expect(connected([0.1, 0.2, null, null, 0.3, null, 0.4])).toEqual([
    { start: 0, values: [0.1, 0.2] },
    { start: 4, values: [0.3] },
    { start: 6, values: [0.4] },
  ]);
});
