import { asList, readYaml } from "./data.ts";
import { readSopsRules, recipientsFor } from "./sops.ts";

const places = (machine: string) => [
  `${machine}/secrets.env`,
  `${machine}/any-app/secrets.env`,
  `${machine}/any-app/secrets/file`,
  `${machine}/backup.env`,
  `${machine}/backup/rclone.conf`,
];

/**
 * Adds a rule to `.sops.yaml` that encrypts the secrets of a machine for its key. Everything else in the
 * file stays as it is. Undefined when that isn't possible, for example because the file has a rule for
 * everything, which SOPS would take first.
 */
export function addKey(
  text: string,
  machine: string,
  publicKey: string,
): string | undefined {
  const rule = (indent: string) =>
    [
      `${indent}- path_regex: ^${machine}/(backup(\\.env|/[^/]+)|([^/]+/)?secrets(\\.env|/[^/]+))$`,
      `${indent}  age: ${publicKey}`,
    ].join("\n");
  const next = insert(text, rule);
  const read = next === undefined ? undefined : readSopsRules(next);
  if (!read || !("rules" in read)) return undefined;
  const isRight = places(machine).every(
    (path) => recipientsFor(read.rules, path)?.join() === publicKey,
  );
  return isRight ? next : undefined;
}

function insert(
  text: string,
  rule: (indent: string) => string,
): string | undefined {
  const yaml = readYaml(text);
  if ("mistake" in yaml) return undefined;
  const start = text === "" || text.endsWith("\n") ? text : `${text}\n`;
  if (yaml.data.creation_rules === undefined) {
    return `${start}creation_rules:\n${rule("  ")}\n`;
  }
  const lines = start.split("\n");
  const at = lines.findIndex((line) => /^creation_rules:\s*(#.*)?$/.test(line));
  // Written in one line, or with nothing below it.
  if (at < 0 || asList(yaml.data.creation_rules).length === 0) return undefined;
  const first = lines.slice(at + 1).find((line) => /^\s*- /.test(line)) ?? "";
  const [indent = ""] = /^\s*/.exec(first) ?? [];
  // In front, because SOPS takes the first rule that fits.
  return lines.toSpliced(at + 1, 0, rule(indent)).join("\n");
}
