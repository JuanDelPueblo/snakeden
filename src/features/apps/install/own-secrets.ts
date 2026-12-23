import { isFreeName } from "../../../config/app.ts";
import type { Question } from "./shared.ts";
import type { Secret } from "./template.ts";

/** Stands for a password that somebody has to choose, and everybody knows it. */
const isPlaceholder = (value: string) =>
  /^(change|replace|your|enter|insert|please)[-_ ]?(me|this|it|with|a|your|random|secure|super|long|secret|password)?\b.*$|^<.*>$|^(x{3,}|\*{3,}|todo|secret|password|example)$/i.test(
    value,
  );

/**
 * An ordinary word or something short. It can stand for other things in the same file, such as the name
 * of a database, so finding it somewhere says nothing.
 */
export const isWeak = (value: string) =>
  value.length < 6 || /^[a-z]{1,11}$/i.test(value);

/** Where a text has this value, also as it is written in an address. */
export const holds = (text: string, value: string) =>
  text.includes(value) || text.includes(encodeURIComponent(value));

/** The passwords of a pasted file: each value once, under a name that stays in the file. */
export class Keeper {
  readonly secrets = new Map<string, Secret>();
  /** The names of passwords that are asked for, by what stands for them in the file. */
  private readonly chosen = new Map<string, string>();

  constructor(
    private readonly ask: (question: Question) => void,
    /** Whether something else in the file has this name. */
    private readonly isTaken: (name: string) => boolean,
  ) {}

  get names(): string[] {
    return [...this.secrets.keys(), ...this.chosen.values()];
  }

  /** Keeps a password, and says by which name the file reaches it. */
  keep(name: string, value: string): string {
    const known =
      this.chosen.get(value) ??
      [...this.secrets.values()].find((one) => one.value === value)?.name;
    if (known) return known;
    const plain = name.toUpperCase().replace(/\W/g, "_");
    const start =
      /^[A-Z_]/.test(plain) && isFreeName(plain) ? plain : `APP_${plain}`;
    let free = start;
    const isUsed = () => this.names.includes(free) || this.isTaken(free);
    for (let i = 2; isUsed(); i++) free = `${start}_${i}`;
    if (isPlaceholder(value)) {
      this.chosen.set(value, free);
      this.ask({ id: free, kind: "password", label: free });
    } else this.secrets.set(free, { name: free, length: 32, value });
    return free;
  }

  /** Puts their names in the place of passwords, wherever these are in a text of the file. */
  hideKnown(text: string): string {
    const known = [
      ...[...this.secrets.values()]
        .filter(({ value = "" }) => !isWeak(value))
        .map(({ name, value = "" }) => ({ name, value })),
      ...[...this.chosen]
        // Such words are also in the names of options.
        .filter(([value]) => !/^(secret|password|example)$/i.test(value))
        .map(([value, name]) => ({ name, value })),
    ].sort((a, b) => b.value.length - a.value.length);
    // What is a variable already isn't a text of the file.
    return text
      .split(/(\$\{[^}]*\}|\{\{\w+\}\})/)
      .map((part, i) =>
        i % 2 === 1
          ? part
          : known.reduce(
              (result, { name, value }) =>
                hide(
                  result,
                  value.replaceAll("$", () => "$$"),
                  name,
                ),
              part,
            ),
      )
      .join("");
  }
}

const hide = (text: string, value: string, name: string) =>
  text.replaceAll(value, () => `\${${name}}`);

/** Whether a text looks as if somebody has written a password into it. */
export const seemsToHavePassword = (text: string) =>
  /pass(word|wd)?\b["']?[\s=:]+["']?(?![\s$-])[^\s"']{3}|(secret|token|api-?key)["']?\s*[=:]\s*["']?(?!\$)[^\s"']{3}|\s-p(?!\$|ort|ath|re|id|ing|lug|ro|ri|ass)[^\s\d,"'][^\s"']{3}/i.test(
    text,
  );
