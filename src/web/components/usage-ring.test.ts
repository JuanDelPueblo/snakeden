import { expect, test } from "bun:test";
import type { Part } from "@/web/usage-parts.ts";
import { usageLevel } from "@/web/components/usage-bar.tsx";
import { ringArcs, ringDescription } from "./usage-ring.tsx";

const parts: Part[] = [
  { kind: "apps", amount: 0.5 },
  { kind: "vms", amount: 0.25 },
  { kind: "system", amount: 0.25 },
];

test("a ring draws one arc for a plain share and nothing at zero", () => {
  expect(ringArcs(undefined, 0)).toEqual([]);
  expect(ringArcs(undefined, -1)).toEqual([]);
  expect(ringArcs(undefined, 0.5)).toEqual([
    { kind: "plain", start: 0, length: 0.5 },
  ]);
  expect(ringArcs(undefined, 2)).toEqual([
    { kind: "plain", start: 0, length: 1 },
  ]);
});

test("a ring splits its share into the parts that are big enough to see", () => {
  expect(ringArcs(parts, 0.5)).toEqual([
    { kind: "apps", start: 0, length: 0.25 },
    { kind: "vms", start: 0.25, length: 0.125 },
    { kind: "system", start: 0.375, length: 0.125 },
  ]);
  expect(
    ringArcs(
      [
        { kind: "apps", amount: 0.995 },
        { kind: "files", amount: 0.005 },
      ],
      0.5,
    ),
  ).toEqual([{ kind: "apps", start: 0, length: 0.5 }]);
});

test("a ring without parts in its total is one plain arc", () => {
  expect(
    ringArcs(
      [
        { kind: "apps", amount: 0 },
        { kind: "system", amount: 0 },
      ],
      0.5,
    ),
  ).toEqual([{ kind: "plain", start: 0, length: 0.5 }]);
});

test("storage turns amber and red at the same shares as the bars", () => {
  const usage = (usedBytes: number, totalBytes = 100) => ({
    usedBytes,
    totalBytes,
  });
  expect(usageLevel({ usage: usage(84) })).toBeUndefined();
  expect(usageLevel({ usage: usage(85) })).toBe("warning");
  expect(usageLevel({ usage: usage(94) })).toBe("warning");
  expect(usageLevel({ usage: usage(95) })).toBe("critical");
  expect(usageLevel({ usage: usage(99), level: null })).toBeUndefined();
  expect(usageLevel({ usage: usage(10), level: "warning" })).toBe("warning");
  expect(usageLevel({ usage: usage(99), level: "critical" })).toBe("critical");
  expect(usageLevel({ memory: usage(99) })).toBeUndefined();
  expect(usageLevel({ value: 1 })).toBeUndefined();
});

test("a ring says its label, number, warning, amount and pending state", () => {
  expect(ringDescription({ label: "Processor", value: 0.5 })).toBe(
    "Processor: 50%",
  );
  expect(
    ringDescription({
      label: "Memory",
      value: 0.375,
      memory: { usedBytes: 6 * 2 ** 30, totalBytes: 16 * 2 ** 30 },
    }),
  ).toBe("Memory: 38%, 6 GB of 16 GB");
  expect(
    ringDescription({
      label: "/srv/backups",
      value: 0.97,
      usage: { usedBytes: 97e9, totalBytes: 100e9 },
      level: "warning",
    }),
  ).toBe("/srv/backups: 97% full, 97 GB of 100 GB");
  expect(
    ringDescription({ label: "/mnt/read-only (read-only)", value: 1 }),
  ).toBe("/mnt/read-only (read-only): 100%");
  expect(
    ringDescription({ label: "Processor", value: 0, isPending: true }),
  ).toBe("Processor: not known yet");
  expect(ringDescription({ label: "Processor", value: 2 })).toBe(
    "Processor: 100%",
  );
});
