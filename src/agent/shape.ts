/**
 * Checks what arrives from the other side of a connection. Every text and list has a limit, unknown
 * fields are dropped, and anything else that doesn't fit is an error.
 */
export type Shape<T> = (value: unknown) => T;

export class ShapeError extends Error {
  override name = "ShapeError";
}

function fail(what: string): never {
  throw new ShapeError(`Expected ${what}.`);
}

export const text =
  (longest = 200, pattern?: RegExp): Shape<string> =>
  (value) =>
    typeof value === "string" &&
    value.length <= longest &&
    value.isWellFormed() &&
    (!pattern || pattern.test(value))
      ? // Characters that steer a terminal or turn the direction of writing have no business here.
        value.replace(/[\p{Cc}\p{Cf}]/gu, "")
      : fail(`a text of ${longest} characters or fewer`);

/** Text in several lines, such as a diff. */
export const lines =
  (longest: number): Shape<string> =>
  (value) =>
    typeof value === "string" && value.length <= longest && value.isWellFormed()
      ? value.replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, "")
      : fail(`a text of ${longest} characters or fewer`);

/** Taken exactly as it is, because nobody may change a secret without a word. */
export const exactly =
  (longest: number): Shape<string> =>
  (value) =>
    typeof value === "string" &&
    value.length <= longest &&
    value.isWellFormed() &&
    !value.includes("\0")
      ? value
      : fail(`a text of ${longest} characters or fewer`);

export const number =
  (low = 0, high = Number.MAX_SAFE_INTEGER): Shape<number> =>
  (value) =>
    typeof value === "number" && value >= low && value <= high
      ? value
      : fail(`a number from ${low} to ${high}`);

export const whole =
  (low = 0, high = Number.MAX_SAFE_INTEGER): Shape<number> =>
  (value) =>
    Number.isInteger(value) ? number(low, high)(value) : fail("a whole number");

export const flag: Shape<boolean> = (value) =>
  typeof value === "boolean" ? value : fail("true or false");

export const date: Shape<string> = (value) =>
  typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/.test(value) &&
  !Number.isNaN(Date.parse(value))
    ? value
    : fail("a date");

export const oneOf =
  <const T extends string>(...values: T[]): Shape<T> =>
  (value) =>
    values.find((one) => one === value) ?? fail(`one of ${values.join(", ")}`);

export const list =
  <T>(shape: Shape<T>, longest = 100): Shape<T[]> =>
  (value) =>
    Array.isArray(value) && value.length <= longest
      ? value.map((one) => shape(one))
      : fail(`a list of ${longest} entries or fewer`);

export const optional =
  <T>(shape: Shape<T>): Shape<T | undefined> =>
  (value) =>
    value === undefined || value === null ? undefined : shape(value);

export const nullable =
  <T>(shape: Shape<T>): Shape<T | null> =>
  (value) =>
    value === null ? null : shape(value);

type Fields = Record<string, Shape<unknown>>;
type OptionalKeys<F extends Fields> = {
  [K in keyof F]: undefined extends ReturnType<F[K]> ? K : never;
}[keyof F];
type Fitting<F extends Fields> = {
  [K in Exclude<keyof F, OptionalKeys<F>>]: ReturnType<F[K]>;
} & { [K in OptionalKeys<F>]?: ReturnType<F[K]> };

export const object =
  <F extends Fields>(fields: F): Shape<Fitting<F>> =>
  (value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return fail("an object");
    }
    const found: Record<string, unknown> = {};
    for (const [key, shape] of Object.entries(fields)) {
      const own = Object.hasOwn(value, key)
        ? (value as Record<string, unknown>)[key]
        : undefined;
      try {
        const fitting = shape(own);
        if (fitting !== undefined) found[key] = fitting;
      } catch (error) {
        if (!(error instanceof ShapeError)) throw error;
        throw new ShapeError(`${key}: ${error.message}`);
      }
    }
    return found as Fitting<F>;
  };
