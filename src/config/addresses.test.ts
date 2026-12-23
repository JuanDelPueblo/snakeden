import { expect, test } from "bun:test";
import { clientKey, covers, networkOf } from "./addresses.ts";

test.each([
  ["192.0.2.10/24", "192.0.2.0/24"],
  ["192.0.2.200/25", "192.0.2.128/25"],
  ["10.1.2.3/0", "0.0.0.0/0"],
  ["192.0.2.10/32", "192.0.2.10/32"],
  ["192.0.2.20", "192.0.2.20"],
  ["2001:db8:1:2:3::4/64", "2001:db8:1:2::/64"],
  ["2001:db8:1:2:ffff::4/65", "2001:db8:1:2:8000::/65"],
  ["2001:db8::1", "2001:db8::1"],
])("%s is in %s", (address, network) => {
  expect(networkOf(address)).toBe(network);
});

test("two spellings of one client are the same", () => {
  for (const [one, other] of [
    ["192.0.2.10/24", "192.0.2.20/24"],
    ["192.0.2.20", "192.0.2.20/32"],
    ["2001:db8:0:0::7", "2001:DB8::7"],
    ["2001:db8::7/64", "2001:db8:0:0:1::/64"],
  ] as const) {
    expect(clientKey(one)).toBe(clientKey(other));
  }
  expect(clientKey("192.0.2.20")).not.toBe(clientKey("192.0.2.20/24"));
});

test("a network covers what is in it", () => {
  expect(covers("192.0.2.0/24", "192.0.2.20")).toBeTrue();
  expect(covers("192.0.2.9/24", "192.0.2.128/25")).toBeTrue();
  expect(covers("192.0.2.20", "192.0.2.0/24")).toBeFalse();
  expect(covers("192.0.2.0/24", "192.0.3.1")).toBeFalse();
  expect(covers("2001:db8::/32", "2001:db8:1::7")).toBeTrue();
  expect(covers("0.0.0.0/0", "2001:db8::7")).toBeFalse();
});
