import { expect, test } from "bun:test";
import { lastLogOf } from "../docker/by-hand.ts";
import { AgentProblem } from "../system.ts";
import { certificateStep, findFailure } from "./certificate.ts";

/** As Traefik writes it, with its colours. */
const failed = (error: string, at = "2026-12-23T10:20:39Z") =>
  `${at} \u001b[90m2026-12-23T11:20:39+01:00\u001b[0m \u001b[31mERR\u001b[0m \u001b[1mUnable to obtain ACME certificate for domain\u001b[0m \u001b[36merror=\u001b[0m\u001b[31m\u001b[1m${JSON.stringify(error)}\u001b[0m\u001b[0m \u001b[36mACME CA=\u001b[0mhttps://acme-v02.api.letsencrypt.org/directory`;
const usual = `2026-12-23T10:20:31Z ERR Error while creating certificate store error="unable to find certificate for domains \\"*.example.org,example.org\\": falling back to the internal generated certificate" tlsStoreName=default`;
const directory =
  "cannot get ACME client get directory at 'https://acme-v02.api.letsencrypt.org/directory': unable to communicate with the API server: error:";
const lost = `${directory} dial tcp: lookup acme-v02.api.letsencrypt.org on 127.0.0.11:53: server misbehaving`;
const refused =
  "error: one or more domains had a problem:\n[example.org] acme: error: 403 :: urn:ietf:params:acme:error:unauthorized :: Incorrect TXT record";

/** `answers` says what comes of each time that Traefik asks: a certificate, a failure or nothing. */
function traefik(
  ...answers: ("certificate" | "nothing" | { error: string })[]
) {
  let asked = 0;
  let log = "";
  const ask = () => {
    const answer = answers[asked++] ?? "nothing";
    log = usual;
    if (typeof answer === "object") {
      const at = new Date(Date.UTC(2026, 11, 23, 10, 0, asked)).toISOString();
      log += `\n${failed(answer.error, at)}`;
    }
  };
  ask();
  const said: string[] = [];
  const step = certificateStep("den.example.org", {
    askAgain: async () => ask(),
    readLog: async () => log,
    isTrusted: async () => answers[asked - 1] === "certificate",
    timing: { limitMs: 400, silentMs: 60, lookMs: 5, pauseMs: 1 },
  });
  return {
    ...{ said, asked: () => asked },
    apply: () => step.apply((line) => said.push(line)),
  };
}

test("what Traefik says becomes a sentence for people", () => {
  const reasonOf = (error: string) => findFailure(failed(error))?.reason;
  expect(findFailure(usual)).toBeUndefined();
  expect(findFailure("")).toBeUndefined();
  expect(findFailure(`${usual}\n${failed(lost)}`)).toMatchObject({
    ...{ said: lost, kind: "way" },
    reason:
      "Traefik can't look up names, because the name server of this machine doesn't answer it.",
  });
  for (const [error, words] of [
    [`${directory} dial tcp 172.65.32.248:443: i/o timeout`, "can't reach"],
    [
      "acme: error: 429 :: urn:ietf:params:acme:error:rateLimited :: too many certificates (5) already issued, retry after 2026-12-24",
      "no more certificates",
    ],
    [refused, "doesn't see the record"],
    [
      "propagation: time limit exceeded: last error: dial udp 1.1.1.1:53: i/o timeout",
      "port 53",
    ],
    [
      "cloudflare: failed to find zone example.org.: [status code 403] 9109: Invalid access token",
      "doesn't accept the token",
    ],
    ["something new", "Traefik got no certificate."],
  ] as const) {
    expect(reasonOf(error)).toContain(words);
  }
});

test("a failure from before is told at once, and Traefik asks again without a wait", async () => {
  const { apply, said, asked } = traefik({ error: lost }, "certificate");
  await apply();
  expect(asked()).toBe(2);
  expect(said).toEqual([
    "This takes a minute or two",
    "Traefik can't look up names, because the name server of this machine doesn't answer it.",
    "Asking once more",
  ]);
});

test("as long as nobody hears Traefik, it tries again, and says each reason once", async () => {
  const away = { error: lost };
  const { apply, said, asked } = traefik(away, away, away, away, "certificate");
  await apply();
  expect(asked()).toBe(5);
  expect(said.filter((line) => line.includes("look up names"))).toHaveLength(1);
});

test("what Let's Encrypt counts is asked only once more, and then setup ends with the reason", async () => {
  const no = { error: refused };
  const { apply, asked } = traefik("nothing", no, no, "certificate");
  const problem = await apply().catch((error: unknown) => error);
  expect(problem).toBeInstanceOf(AgentProblem);
  expect((problem as Error).message).toContain("doesn't see the record");
  expect((problem as Error).message).toContain("Incorrect TXT record");
  expect(asked()).toBe(2);

  const limit = { error: "acme:error:rateLimited :: retry after 2026-12-24" };
  // It may be from last week, so one more is right. After that, only waiting helps.
  const full = traefik(limit, limit, "certificate");
  await expect(full.apply()).rejects.toThrow("retry after 2026-12-24");
  expect(full.asked()).toBe(2);
});

test("a Traefik that says nothing is asked once more", async () => {
  const { apply, asked } = traefik("nothing", "certificate");
  await apply();
  expect(asked()).toBe(2);
  const silent = traefik();
  await expect(silent.apply()).rejects.toThrow("snakeden logs traefik");
  expect(silent.asked()).toBe(2);
});

test("the log comes from the container of Traefik, or is empty", async () => {
  const commands: string[][] = [];
  const answer = (out: string, code = 0) => ({ code, out, error: "" });
  const log = await lastLogOf(async (command) => {
    commands.push(command);
    return command[1] === "ps" ? answer("0a1b2c\n") : answer(failed(lost));
  }, "traefik");
  expect(findFailure(log)?.said).toBe(lost);
  expect(commands[1]!.at(-1)).toBe("0a1b2c");
  expect((await lastLogOf(async () => answer("", 1), "traefik")).trim()).toBe(
    "",
  );
  const missing = async () => {
    throw new Error("docker isn't there");
  };
  expect(await lastLogOf(missing, "traefik")).toBe("");
});
