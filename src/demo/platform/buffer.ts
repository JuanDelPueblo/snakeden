/** `Buffer` for a browser, with the one encoding that it lacks. */
import { Buffer } from "node:buffer";

const { from } = Buffer;
const { toString } = Buffer.prototype;

Buffer.from = ((data: unknown, encoding?: unknown, length?: number) =>
  typeof data === "string" && encoding === "base64url"
    ? // It reads the letters of both.
      from(data, "base64")
    : (from as (...all: unknown[]) => Buffer)(
        data,
        encoding,
        length,
      )) as typeof from;

Buffer.prototype.toString = function (
  encoding?: string,
  start?: number,
  end?: number,
): string {
  return encoding === "base64url"
    ? toString
        .call(this, "base64", start, end)
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "")
    : toString.call(this, encoding as "utf8", start, end);
};

export { Buffer };
