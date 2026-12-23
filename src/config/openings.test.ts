import { expect, test } from "bun:test";
import { readApp } from "./app.ts";
import { openingsOf } from "./openings.ts";

const openings = (services: string, settings: string) =>
  openingsOf(
    readApp(
      "home/films",
      new Map([
        ["compose.yaml", `services: ${services}`],
        ["app.toml", settings],
      ]),
    ).app,
  );

test("opens the port that visitors use, for the one in the container", () => {
  const web = (ports: string) => `{ web: { image: a, ports: ${ports} } }`;
  expect(openings(web('["8081:80"]'), 'ports = ["80/tcp"]')).toEqual([
    { from: 8081, to: 8081, protocol: "tcp" },
  ]);
  expect(openings(web('["8081:80"]'), "ports = []")).toEqual([]);
  expect(openings(web('["8081:80"]'), 'ports = ["80/udp"]')).toEqual([]);
  expect(
    openings(
      web('["192.0.2.1:53:53/udp", "[2001:db8::1]:53:53/udp", "80:80"]'),
      'ports = ["53/udp"]',
    ),
  ).toEqual([
    { from: 53, to: 53, protocol: "udp", address: "192.0.2.1" },
    { from: 53, to: 53, protocol: "udp", address: "2001:db8::1" },
  ]);
  expect(
    openings(web('["9000-9010:8000-8010"]'), 'ports = ["8000-8010/tcp"]'),
  ).toEqual([{ from: 9000, to: 9010, protocol: "tcp" }]);
  expect(openings(web('["127.0.0.1:81:80"]'), 'ports = ["80/tcp"]')).toEqual(
    [],
  );
});

test("in the network of the machine, the number is the same", () => {
  const host = "{ web: { image: a, network_mode: host } }";
  expect(openings(host, 'ports = ["8123/tcp"]')).toEqual([
    { from: 8123, to: 8123, protocol: "tcp" },
  ]);
  // The port of another container of the app isn't one of the machine.
  const both = `{ web: { image: a, network_mode: host }, db: { image: b, ports: ["8081:80"] } }`;
  expect(openings(both, 'ports = ["80/tcp"]')).toEqual([
    { from: 8081, to: 8081, protocol: "tcp" },
  ]);
});
