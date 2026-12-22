import { test } from "bun:test";
import { $ } from "bun";
import { findMistakes } from "../src/features/apps/compose-check.ts";
const base = "services:\n  a:\n    image: x:1\n    environment: { A: b }\n    ports: ['80:80']\n";
const cases: Record<string,string> = {
  resetNullPorts: base.replace("ports: ['80:80']", "ports: !reset null"),
  resetEnv: base.replace("environment: { A: b }", "environment: !reset null"),
  resetList: base.replace("ports: ['80:80']", "ports: !reset []"),
  override: base.replace("ports: ['80:80']", "ports: !override ['81:80']"),
  secretsInline: base + "    secrets: [{ source: s, target: t }]\nsecrets: { s: { file: ./x } }\n",
  ipv6: base.replace("'80:80'", "'[::1]:80:80'"),
  range: base.replace("'80:80'", "'8000-8005:80'"),
  range2: base.replace("'80:80'", "'127.0.0.1:8000-8005:8000-8005/udp'"),
  randomHost: base.replace("'80:80'", "'127.0.0.1::80'"),
  intPort: base.replace("'80:80'", "80"),
  anonVol: base + "    volumes: ['/data']\n",
  homeVol: base + "    volumes: ['~/x:/x:ro,z']\n",
  dependsLong: base + "    depends_on: { b: { condition: service_started } }\n  b: { image: y }\n",
  dependsProfile: base + "    depends_on: { b: { condition: service_started, required: false } }\n",
  tmpfsVol: base + "    volumes: [{ type: tmpfs, target: /x }]\n",
  volObjNoType: base + "    volumes: [{ source: /a, target: /x }]\n",
  dollarCmd: base + "    command: sh -c 'echo $$HOME ${X:?no}'\n",
  nestedDollar: base + "    command: 'echo ${A:-${B:-c}}'\n",
  dotDollar: base + "    command: 'a$ b $5'\n",
  label: base + "    labels: ['a=b']\n",
  envNull: base.replace("{ A: b }", "{ A: }"),
  envBool: base.replace("{ A: b }", "{ A: true }"),
  noImageBuild: base + "  b: { build: . }\n",
  configsInline: base + "    configs: [c]\nconfigs: { c: { content: 'x' } }\n",
  linkNet: base + "    networks: { n: { aliases: [x] } }\nnetworks: { n: }\n",
  volNoValue: base + "    volumes: ['v:/x']\nvolumes:\n  v:\n",
  sameTargetRo: base + "    volumes: ['/a:/x', '/b:/x/y']\n",
  networkModeNull: base + "    networks: [default]\n",
  serviceMerge: "x-a: &a\n  image: x:1\nservices:\n  a:\n    <<: *a\n",
  mergeList: "x-a: &a\n  image: x:1\nx-b: &b { init: true }\nservices:\n  a:\n    <<: [*a, *b]\n",
  dupTmp: base + "    tmpfs: /tmp\n    gpus: all\n    models: [m]\nmodels: { m: { model: ai/x } }\n",
  ext: base + "    volumes: ['v:/x']\nvolumes: { v: { external: true } }\n",
};
test("compare", async () => {
  await $`mkdir -p /tmp/claude-0/s/163977380621/scratchpad/r-git-check`;
  for (const [name, text] of Object.entries(cases)) {
    const f = `/tmp/claude-0/s/163977380621/scratchpad/r-git-check/compose.yaml`;
    await Bun.write(f, text);
    const r = await $`docker compose -p x -f ${f} config -q`.quiet().nothrow();
    const ours = findMistakes([{ file: "f", text }], [{ file: "f", text: base }]);
    const ok = r.exitCode === 0;
    if (ok !== (ours.length === 0)) console.log("DIFFERS", name, ok, r.stderr.toString().trim(), JSON.stringify(ours));
  }
}, 60000);
