import { expect, test } from "bun:test";
import { clientOf, LoginLimit } from "./login-limit.ts";

test("wrong passwords make one client wait longer and leave the others alone", () => {
  const limit = new LoginLimit();
  for (let i = 0; i < 4; i++) limit.failed("a", 0);
  expect(limit.waitMs("a", 0)).toBe(0);
  limit.failed("a", 0);
  expect(limit.waitMs("a", 0)).toBe(1000);
  expect(limit.waitMs("a", 1000)).toBe(0);
  limit.failed("a", 1000);
  expect(limit.waitMs("a", 1000)).toBe(2000);
  for (let i = 0; i < 50; i++) limit.failed("a", 2000);
  expect(limit.waitMs("a", 2000)).toBe(5 * 60 * 1000);

  expect(limit.waitMs("b", 2000)).toBe(0);
  limit.succeeded("a");
  expect(limit.waitMs("a", 2000)).toBe(0);
});

test("only the address that a nearby proxy added counts", () => {
  // The client made up the first entry.
  const header = "198.51.100.1, 203.0.113.9";
  expect(clientOf("172.18.0.2", header)).toBe("203.0.113.9");
  expect(clientOf("::ffff:10.0.0.2", header)).toBe("203.0.113.9");
  // A client that connects directly can write anything in the header.
  expect(clientOf("203.0.113.50", header)).toBe("203.0.113.50");
  expect(clientOf("172.18.0.2", null)).toBe("172.18.0.2");
  expect(clientOf("172.18.0.2", "nonsense")).toBe("172.18.0.2");
});

test("in the network of the den, only Traefik says who the visitors are", () => {
  expect(clientOf("172.30.254.2", "203.0.113.9")).toBe("203.0.113.9");
  // This is the machine itself, with an app that shares its network.
  expect(clientOf("::ffff:172.30.254.1", "203.0.113.9")).toBe("172.30.254.1");
});

test("changing the address inside an IPv6 network doesn't make a new client", () => {
  const one = clientOf("2001:db8:1:2::1", null);
  expect(clientOf("2001:db8:1:2:aaaa:bbbb:cccc:dddd", null)).toBe(one);
  expect(clientOf("2001:db8:1:3::1", null)).toBe(one);
  expect(clientOf("2001:db8:1::", null)).toBe(one);
  expect(clientOf("2001:db8:2:2::1", null)).not.toBe(one);
  expect(clientOf("::1", "2001:db8:1:2::9")).toBe(one);
});

test("going through all the networks that one person can get doesn't reset the count", () => {
  const limit = new LoginLimit();
  let guesses = 0;
  for (let i = 0; i < 6 * 10_050; i++) {
    const network = (i % 10_050).toString(16);
    const client = clientOf("::1", `2001:db8:1:${network}::1`);
    if (limit.waitMs(client, 0) > 0) continue;
    limit.failed(client, 0);
    guesses += 1;
  }
  expect(guesses).toBe(5);
});
