/** Reads `$NAME` and `${NAME:-value}` as Docker Compose does, in its own files and in a ".env". */

export type Variable = {
  name: string;
  /** What stands behind the name: "" or one of - + ?, with or without a colon in front. */
  sign: string;
  /** What follows the sign, as it is. */
  rest: string;
};

/**
 * Puts a text in the place of each variable. `dollar` is what "$$" becomes. Undefined when a "${" has no
 * name or no end, which Compose refuses.
 */
export function substitute(
  text: string,
  replace: (variable: Variable) => string,
  dollar: "$" | "$$",
): string | undefined {
  let result = "";
  let at = 0;
  for (;;) {
    const next = text.indexOf("$", at);
    if (next < 0) return result + text.slice(at);
    result += text.slice(at, next);
    if (text[next + 1] === "$") {
      result += dollar;
      at = next + 2;
      continue;
    }
    if (text[next + 1] !== "{") {
      const [name] = readName(text, next + 1);
      result += name === "" ? "$" : replace({ name, sign: "", rest: "" });
      at = next + 1 + name.length;
      continue;
    }
    const [name, behind] = readName(text, next + 2);
    const end = endOf(text, behind);
    if (name === "" || end < 0) return undefined;
    const [, sign = "", rest = ""] =
      /^(:?[-+?])?(.*)$/s.exec(text.slice(behind, end)) ?? [];
    if (sign === "" && rest !== "") return undefined;
    result += replace({ name, sign, rest });
    at = end + 1;
  }
}

const nameAt = /[A-Za-z_]\w*/y;
function readName(text: string, at: number): [name: string, end: number] {
  nameAt.lastIndex = at;
  const name = nameAt.exec(text)?.[0] ?? "";
  return [name, at + name.length];
}

/** Where the bracket ends that is open at `at`. */
function endOf(text: string, at: number): number {
  let open = 1;
  for (let i = at; i < text.length; i++) {
    if (text[i] === "}" && --open === 0) return i;
    if (text[i] === "$" && text[i + 1] === "{") open += 1;
  }
  return -1;
}

const longestValue = 32 * 1024;
const longestInAll = 512 * 1024;
const deepest = 10;

export type EnvFile = {
  values: Map<string, string>;
  /** What Compose would refuse, or what is too much. */
  mistake?: { line: number; text: string };
};

/** Reads a ".env": quotes, comments, escapes, texts of several lines, and variables in it. */
export function readEnv(text: string): EnvFile {
  const values = new Map<string, string>();
  const source = text.replaceAll("\r\n", "\n").replace(/^\ufeff/, "");
  let line = 1;
  let at = 0;
  let total = 0;
  const wrong = (sentence: string): EnvFile => ({
    values,
    mistake: { line, text: sentence },
  });

  /** Undefined when it can't be read. A name without a value counts as empty, as in Compose. */
  const expand = (value: string, depth = 0): string | undefined => {
    if (depth > deepest) return undefined;
    let isGood = true;
    const result = substitute(
      value,
      ({ name, sign, rest }) => {
        const known = values.get(name);
        const isUnset = known === undefined || (sign[0] === ":" && !known);
        const other = () => {
          const inner = expand(rest, depth + 1);
          isGood &&= inner !== undefined;
          return inner ?? "";
        };
        if (sign.endsWith("+")) return isUnset ? "" : other();
        if (sign.endsWith("-") && isUnset) return other();
        if (sign.endsWith("?") && isUnset) isGood = false;
        return known ?? "";
      },
      "$",
    );
    return isGood ? result : undefined;
  };

  while (at < source.length) {
    const end = source.indexOf("\n", at);
    const stop = end < 0 ? source.length : end;
    const whole = source.slice(at, stop);
    const start = /^\s*(?:export\s+)?([\w.-]+)[ \t]*([=:])[ \t]*/.exec(whole);
    // A name alone means the value that the person has in their terminal, and there is none here.
    if (/^\s*(#|$|(export\s+)?[\w.-]+\s*$)/.test(whole)) {
      at = stop + 1;
      line += 1;
      continue;
    }
    if (!start) {
      return wrong("This has to look like NAME=value.");
    }
    const name = start[1]!;
    const from = at + start[0].length;
    const quote = source[from];
    let value: string | undefined;
    let next = stop + 1;
    let lines = 1;
    if (quote === '"' || quote === "'") {
      const close = closingQuote(source, from + 1, quote);
      if (close < 0)
        return wrong(`The value of ${name} has a quote that never ends.`);
      const inside = source.slice(from + 1, close);
      const after = source.indexOf("\n", close);
      const rest = source.slice(close + 1, after < 0 ? undefined : after);
      if (!/^\s*(#.*)?$/.test(rest)) {
        return wrong(`There is something behind the quotes of ${name}.`);
      }
      const plain = inside.replaceAll(`\\${quote}`, quote);
      value = quote === "'" ? plain : expand(readEscapes(plain));
      next = after < 0 ? source.length : after + 1;
      lines = inside.split("\n").length;
    } else {
      const raw = source.slice(from, stop);
      const comment = raw.indexOf(" #");
      value = expand((comment < 0 ? raw : raw.slice(0, comment)).trimEnd());
    }
    if (value === undefined) {
      return wrong(`The value of ${name} has a variable that can't be read.`);
    }
    total += value.length;
    if (value.length > longestValue || total > longestInAll) {
      return wrong(`The value of ${name} gets too long.`);
    }
    values.set(name, value);
    at = next;
    line += lines;
  }
  return { values };
}

/** Behind a backslash, it belongs to the text. */
function closingQuote(text: string, from: number, quote: string): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === quote) return i;
  }
  return -1;
}

const escapes: Record<string, string> = {
  ...{ n: "\n", r: "\r", t: "\t", a: "\x07", b: "\b", f: "\f", v: "\v" },
  ...{ "\\": "\\", '"': '"' },
};
/** `\$` becomes "$$", which stands for the character itself afterwards. */
const readEscapes = (text: string) =>
  text.replace(/\\([abfnrtv"\\$])/g, (_, one: string) =>
    one === "$" ? "$$" : escapes[one]!,
  );
