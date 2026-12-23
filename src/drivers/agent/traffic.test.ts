import { expect, test } from "bun:test";
import { Traffic } from "./traffic.ts";

const mac = "02:00:00:12:34:56";

test("a speed needs two looks, and a new start of the VM begins anew", () => {
  let now = 0;
  const traffic = new Traffic(() => now);
  const hear = (received: number, sent: number) =>
    traffic.hear([{ vm: "dev", cards: [{ mac, received, sent }] }]);
  hear(1000, 500);
  expect(traffic.of("dev", mac)).toEqual({
    receivedBytes: 1000,
    sentBytes: 500,
  });
  now = 30_000;
  hear(31_000, 500);
  expect(traffic.of("dev", mac)).toEqual({
    ...{ receivedBytes: 31_000, sentBytes: 500 },
    ...{ receivedPerSecond: 1000, sentPerSecond: 0 },
  });
  now = 60_000;
  hear(200, 100);
  expect(traffic.of("dev", mac)).toEqual({
    receivedBytes: 200,
    sentBytes: 100,
  });
  traffic.hear([]);
  expect(traffic.of("dev", mac)).toBeUndefined();
});
