import { afterEach, expect, test } from "bun:test";
import { densToReach, MainLine, placeOf, reachDen } from "./reach.ts";

const servers: Bun.Server<undefined>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
});
function serve(answer: () => Response) {
  const server = Bun.serve({ port: 0, fetch: answer });
  servers.push(server);
  return { address: `http://localhost:${server.port}`, port: server.port! };
}
const timeoutMs = 300;

test("the den is reached when one of its addresses answers as a den", async () => {
  const den = serve(() => Response.json({ ok: true }));
  const router = serve(() => new Response("<h1>Log in to the router</h1>"));
  const closed = "http://localhost:9";
  const reach = (...addresses: string[]) => reachDen({ addresses, timeoutMs });
  expect(await reach(closed, den.address)).toBe(true);
  expect(await reach(closed, router.address)).toBe(false);
  expect(await reach(serve(() => Response.redirect(den.address)).address)).toBe(
    false,
  );
});

test("next to the den, something outside has to answer too", async () => {
  const den = serve(() => Response.json({ ok: true }));
  const { port } = serve(() => new Response());
  const reach = (port: number) =>
    reachDen({
      ...{ addresses: [den.address], timeoutMs },
      outside: { host: "localhost", port },
    });
  expect(await reach(port)).toBe(true);
  expect(await reach(9)).toBe(false);
});

test("the place of the config repo", () => {
  expect(placeOf("https://github.com/sam/config.git")).toEqual({
    ...{ host: "github.com", port: 443 },
  });
  expect(placeOf("https://git.example.com:3000/config")?.port).toBe(3000);
  expect(placeOf("not an address")).toBeUndefined();
});

test("the den at home alone doesn't prove the way to a main den that was there before", () => {
  let now = 0;
  const line = new MainLine(() => now);
  const state = {
    ...{ addresses: ["https://den.example.com"] },
    ...{ given: "https://den.example.com", machineId: "garage" },
    ...{ denKey: "k", keys: { publicKey: "p", privateKey: "s" } },
    home: { url: "https://home.den.example.com", denKey: "h" },
  };
  const places = () => densToReach(state, line.isNeeded());
  // It has been away for long, and the network may still have to change.
  expect(places()).toHaveLength(2);
  line.changed(true);
  expect(places()).toEqual(["https://den.example.com"]);
  // The change of the network itself has cut the line.
  line.changed(false);
  now += 2 * 60_000;
  expect(places()).toEqual(["https://den.example.com"]);
  now += 10 * 60_000;
  expect(places()).toHaveLength(2);
});
