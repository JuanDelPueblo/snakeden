// Checks what the tests can't know without the internet: `bun scripts/check-templates.ts [ids...]`.
// Every image of the catalog has to exist, with all of its volumes mounted, and Docker Compose has to
// accept each file. It starts nothing. Needs Docker Compose, but no running Docker.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { readCompose } from "../src/config/compose.ts";
import { asData, asList, readYaml } from "../src/config/data.ts";
import { describeImages } from "../src/drivers/registry/index.ts";
import { catalog } from "../src/features/apps/install/catalog.ts";
import {
  addressOf,
  fillTemplate,
  fillTexts,
  passwordName,
  type Template,
} from "../src/features/apps/install/template.ts";

const describe = describeImages();

/** As short an answer to every question as there can be. */
const fill = (template: Template) =>
  fillTemplate(
    template,
    Object.fromEntries(
      template.questions.map(({ id, kind, options }) => [
        id,
        kind === "folder"
          ? `/mnt/tank/${id}`
          : id === "lan"
            ? "192.0.2.10"
            : (options?.[0]?.value ?? "test"),
      ]),
    ),
    addressOf("app.example.com"),
  );

async function findProblems(template: Template): Promise<string[]> {
  const problems: string[] = [];
  const text = fill(template);
  const folder = mkdtempSync(join(tmpdir(), "template-"));
  try {
    await Bun.write(join(folder, "compose.yaml"), text);
    for (const [path, own] of fillTexts(
      template,
      addressOf("app.example.com"),
    )) {
      await Bun.write(join(folder, path), own);
    }
    const names = [
      ...template.secrets.map(({ name }) => name),
      ...template.questions
        .filter(({ kind }) => kind === "password")
        .map(({ id }) => passwordName(id)),
    ];
    const { exitCode, stderr } = Bun.spawnSync(
      ["docker", "compose", "config", "--quiet"],
      {
        cwd: folder,
        env: {
          ...process.env,
          ...{ APP_DATA: "/data", APP_CACHE: "/cache", TZ: "Etc/UTC" },
          ...Object.fromEntries(names.map((name) => [name, "test"])),
        },
      },
    );
    if (exitCode !== 0 || stderr.length > 0) {
      problems.push(`Docker Compose says: ${stderr.toString().trim()}`);
    }
  } finally {
    rmSync(folder, { recursive: true });
  }

  const read = readCompose(text);
  const yaml = readYaml(text);
  if ("mistake" in read || "mistake" in yaml) return problems;
  for (const { name, image = "", mounts } of read.compose.services) {
    try {
      const facts = await describe(image);
      console.log(`  ${facts.image}`);
      const { tmpfs } = asData(asData(yaml.data.services)[name]);
      const targets = [
        ...mounts.map(({ target }) => target),
        ...asList(tmpfs).map(String),
      ].map((path) => posix.join(path, "/"));
      const missing = facts.volumes.filter(
        (path) => !targets.includes(posix.join(path, "/")),
      );
      if (missing.length > 0) {
        problems.push(`${name} needs something at ${missing.join(", ")}.`);
      }
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  return problems;
}

const wanted = process.argv.slice(2);
const unknown = wanted.find((id) => !catalog.some((one) => one.id === id));
if (unknown) {
  console.error(`There's no template "${unknown}".`);
  process.exit(1);
}
let isGood = true;
for (const template of catalog) {
  if (wanted.length > 0 && !wanted.includes(template.id)) continue;
  console.log(template.id);
  for (const problem of await findProblems(template)) {
    isGood = false;
    console.error(`  Problem: ${problem}`);
  }
}
process.exit(isGood ? 0 : 1);
