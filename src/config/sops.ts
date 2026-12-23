import { asData, asList, isData, readYaml } from "./data.ts";

/** What can be told about a file from SOPS without the key. */
export type Encrypted = {
  /** The public keys of age that can open it. */
  recipients: string[];
  /** The names in a dotenv file. SOPS leaves them readable. */
  names: string[];
  /** Names whose value isn't encrypted, because someone added them by hand. */
  plain: string[];
  /** Names without a value, as in a copy of the example that nobody filled in. */
  empty: string[];
};

/** Undefined when the file isn't encrypted. */
export function readEncryptedValues(text: string): Encrypted | undefined {
  const values = text.split(/\r?\n/).flatMap((line) => {
    const [, name, value = ""] = /^([A-Za-z_]\w*)=(.*)$/.exec(line) ?? [];
    return name ? [{ name, value }] : [];
  });
  const isOwn = ({ name }: { name: string }) => name.startsWith("sops_");
  if (!values.some(({ name }) => name === "sops_mac")) return undefined;
  const others = values.filter((one) => !isOwn(one));
  return {
    recipients: values
      .filter(({ name }) => /^sops_age__list_\d+__map_recipient$/.test(name))
      .map(({ value }) => value),
    names: others.map(({ name }) => name),
    // SOPS leaves empty values as they are.
    plain: others
      .filter(({ value }) => value !== "" && !isEncrypted(value))
      .map(({ name }) => name),
    empty: others.filter(({ value }) => value === "").map(({ name }) => name),
  };
}

/** Undefined when the file isn't encrypted. "structured" when only the values in it are. */
export function readEncryptedFile(
  text: string,
): Encrypted | "structured" | undefined {
  // As a binary file, it is JSON with everything in one value.
  const yaml = readYaml(text);
  if ("mistake" in yaml || !isData(yaml.data.sops)) return undefined;
  const { sops, ...rest } = yaml.data;
  if (Object.keys(rest).join() !== "data" || !text.trimStart().startsWith("{"))
    return "structured";
  return {
    recipients: asList(asData(sops).age).flatMap((one) => {
      const { recipient } = asData(one);
      return typeof recipient === "string" ? [recipient] : [];
    }),
    names: [],
    plain: isEncrypted(String(rest.data)) ? [] : ["data"],
    empty: [],
  };
}

/**
 * For a message about this file. A secret over several lines can look like a name, for example the end of a
 * key in base64, and a message gets to more places than the file. So a strange name becomes its line.
 */
export function nameOrLine(text: string, name: string): string {
  const isUsual = name.split("_").every((part) => part.length <= 20);
  if (isUsual && name.length <= 60) return name;
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((line) => line.trimStart().startsWith(`${name}=`));
  return `line ${at + 1}`;
}

const isEncrypted = (value: string) => value.startsWith("ENC[");

/** The rules in .sops.yaml. SOPS takes the first one that fits the path of a file. */
export type SopsRules = { path?: RegExp; recipients: string[] }[];

export function readSopsRules(
  text: string,
): { rules: SopsRules } | { mistake: string; line?: number } {
  const yaml = readYaml(text);
  if ("mistake" in yaml) return yaml;
  const rules: SopsRules = [];
  for (const [i, rule] of asList(yaml.data.creation_rules).entries()) {
    const { path_regex, age, key_groups } = asData(rule);
    const lists = [age, ...asList(key_groups).map((one) => asData(one).age)];
    let path: RegExp | undefined;
    try {
      path = typeof path_regex === "string" ? patternOf(path_regex) : undefined;
    } catch {
      return {
        mistake: "The path_regex here isn't a pattern for a path.",
        line: yaml.lineOf(["creation_rules", i, "path_regex"]),
      };
    }
    rules.push({
      ...(path && { path }),
      recipients: lists.flatMap((list) =>
        (typeof list === "string" ? list.split(",") : asList(list))
          .map((one) => String(one).trim())
          .filter(Boolean),
      ),
    });
  }
  return { rules };
}

/** SOPS reads them as Go does, where the flags can stand in front. */
function patternOf(text: string): RegExp {
  const [, flags = "", rest = text] = /^\(\?([ims]+)\)(.*)$/s.exec(text) ?? [];
  return new RegExp(rest, [...new Set(flags)].join(""));
}

export const recipientsFor = (rules: SopsRules, path: string) =>
  rules.find((rule) => !rule.path || rule.path.test(path))?.recipients;

export const isRecipient = (text: string) => /^age1[a-z0-9]{58,}$/.test(text);
