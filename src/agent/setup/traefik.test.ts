import { expect, test } from "bun:test";
import { parse } from "yaml";
import { traefikFile } from "./traefik.ts";

const read = (...options: Parameters<typeof traefikFile>) =>
  parse(traefikFile(...options)).services.traefik;

test("one certificate covers the domain and every name below it", () => {
  const { command, environment } = read("example.com");
  expect(command).toContain(
    "--entrypoints.websecure.http.tls.domains[0].main=example.com",
  );
  expect(command).toContain(
    "--entrypoints.websecure.http.tls.domains[0].sans=*.example.com",
  );
  // The token itself is never in the file.
  expect(environment.CF_DNS_API_TOKEN).toBe("${CF_DNS_API_TOKEN}");
});

test("it listens everywhere, or only at one address", () => {
  expect(read("example.com").ports).toEqual(["80:80", "443:443"]);
  expect(read("example.com", "100.64.0.7").ports).toEqual([
    "100.64.0.7:80:80",
    "100.64.0.7:443:443",
  ]);
});

test("it reads its routes from files and never talks to Docker", () => {
  const { volumes } = read("example.com");
  expect(volumes).toContain("/var/lib/snakeden/traefik:/routes:ro");
  expect(JSON.stringify(volumes)).not.toContain("docker.sock");
});
