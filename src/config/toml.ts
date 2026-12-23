import { type Data, isData } from "./data.ts";
import type { Report } from "./problem.ts";

/** Undefined when it can't be read. */
export function readToml(text: string, report: Report): Table | undefined {
  try {
    return new Table(Bun.TOML.parse(text) as Data, "", report);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    report(
      `This isn't valid TOML. ${reason.replace(/^TOML Parse error: /, "")}.`,
    );
    return undefined;
  }
}

type Rule<T> = { is: (value: T) => boolean; hint: string };

/**
 * Takes the keys of a TOML table one by one and reports what is wrong with them. Whatever nobody asked
 * for in the end is a mistake too, because it would do nothing without a word.
 */
export class Table {
  private readonly asked = new Set<string>();

  constructor(
    private readonly data: Data,
    /** For people, for example `[[job]] "Clean up"`. */
    readonly place: string,
    private readonly sendReport: Report,
  ) {}

  /**
   * Reports each text with a character that nobody sees, such as a line break, wherever it is. The values
   * go into the files of other programs, where a new line can be a new setting.
   */
  refuseHidden() {
    const look = (value: unknown, path: string) => {
      if (typeof value === "string") {
        if (!/[\p{Cc}\u2028\u2029]/u.test(value)) return;
        this.report(
          `${path} has a line break or another character that can't be seen. Remove it.`,
        );
      } else if (Array.isArray(value)) {
        for (const one of value) look(one, path);
      } else if (isData(value)) {
        for (const [key, one] of Object.entries(value)) {
          look(one, path ? `${path}.${key}` : key);
        }
      }
    };
    look(this.data, "");
  }

  report(text: string) {
    this.sendReport(this.place ? `${this.place}: ${text}` : text);
  }

  has(key: string): boolean {
    return this.data[key] !== undefined;
  }

  isList(key: string): boolean {
    return Array.isArray(this.data[key]);
  }

  text(key: string, rule?: Rule<string>): string | undefined {
    return this.read(
      key,
      (value) => typeof value === "string" && value !== "",
      "a text in quotes",
      rule,
    );
  }

  number(key: string, rule?: Rule<number>): number | undefined {
    return this.read(key, Number.isInteger, "a whole number", rule);
  }

  boolean(key: string, wanted = "true or false"): boolean | undefined {
    return this.read(key, (value) => typeof value === "boolean", wanted);
  }

  /** Reports the ones that break the rule and returns the others. */
  texts(key: string, rule?: Rule<string>): string[] {
    const list =
      this.read<string[]>(
        key,
        (value) =>
          Array.isArray(value) &&
          value.every((one) => typeof one === "string" && one !== ""),
        'a list, such as ["one", "two"]',
      ) ?? [];
    return list.filter((one, index) => {
      if (rule && !rule.is(one)) {
        this.report(`"${one}" in ${key} isn't right. ${rule.hint}`);
        return false;
      }
      if (list.indexOf(one) < index) {
        this.report(`"${one}" is in ${key} twice. Remove one.`);
        return false;
      }
      return true;
    });
  }

  need<T>(key: string, value: T | undefined): T | undefined {
    if (!this.has(key)) this.report(`"${key}" is missing.`);
    return value;
  }

  /** A `[key]` with its own keys. */
  table(key: string): Table | undefined {
    const place = `[${this.pathOf(key)}]`;
    const data = this.read<Data>(key, isData, `a table that starts ${place}`);
    return data && new Table(data, place, this.sendReport);
  }

  /** Each `[[key]]`. The name is the value that tells them apart for people. */
  tables(key: string, name = "name"): Table[] {
    const place = `[[${this.pathOf(key)}]]`;
    const list =
      this.read<Data[]>(
        key,
        (value) => Array.isArray(value) && value.every(isData),
        `a table that starts ${place}`,
      ) ?? [];
    return list.map((data, index) => {
      const called =
        typeof data[name] === "string" ? `"${data[name]}"` : `${index + 1}`;
      return new Table(data, `${place} ${called}`, this.sendReport);
    });
  }

  /** With the tables around it, as the file has it. */
  private pathOf(key: string): string {
    const [, outer] = /^\[+([\w.]+)\]/.exec(this.place) ?? [];
    return outer ? `${outer}.${key}` : key;
  }

  /** The keys that the owner of the file chose. */
  names(): string[] {
    return Object.keys(this.data);
  }

  /** Call it when every key was asked for. */
  finish() {
    for (const key of Object.keys(this.data)) {
      if (this.asked.has(key)) continue;
      const known = [...this.asked].join(", ");
      this.report(
        `"${key}" isn't a setting here. Remove it, or check the spelling. The settings are ${known}.`,
      );
    }
  }

  private read<T>(
    key: string,
    isRight: (value: unknown) => boolean,
    wanted: string,
    rule?: Rule<T>,
  ): T | undefined {
    this.asked.add(key);
    const value = this.data[key];
    if (value === undefined) return undefined;
    if (!isRight(value)) {
      this.report(`"${key}" has to be ${wanted}.`);
      return undefined;
    }
    if (rule && !rule.is(value as T)) {
      this.report(`"${key}" isn't right. ${rule.hint}`);
      return undefined;
    }
    return value as T;
  }
}

/** Reports a value that several entries have, where each needs its own. */
export function findRepeated<T>(
  entries: T[],
  valueOf: (entry: T) => string | number | undefined,
  found: (value: string | number) => void,
) {
  const seen = new Map<string | number, number>();
  for (const entry of entries) {
    const value = valueOf(entry);
    if (value === undefined) continue;
    const times = (seen.get(value) ?? 0) + 1;
    seen.set(value, times);
    if (times === 2) found(value);
  }
}
