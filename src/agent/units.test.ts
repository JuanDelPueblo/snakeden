import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentUnit } from "./units.ts";

test("the service on Debian is the one of the image", () => {
  const image = join(
    import.meta.dir,
    "../../image/root/usr/lib/systemd/system/snakeden-agent.service",
  );
  expect(agentUnit).toBe(readFileSync(image, "utf8"));
});
