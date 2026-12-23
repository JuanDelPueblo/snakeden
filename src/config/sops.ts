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
      path =
        typeof path_regex === "string" ? new RegExp(path_regex) : undefined;
    } catch {
      return {
        mistake: `"${path_regex as string}" isn't a pattern for a path.`,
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

export const recipientsFor = (rules: SopsRules, path: string) =>
  rules.find((rule) => !rule.path || rule.path.test(path))?.recipients;

export const isRecipient = (text: string) => /^age1[a-z0-9]{58,}$/.test(text);
