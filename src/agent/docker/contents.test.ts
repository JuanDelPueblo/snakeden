import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { newsIn, readContents } from "./contents.ts";

let folder: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "contents-"));
});
afterAll(() => rmSync(folder, { recursive: true }));

let count = 0;
/** What a real tar makes of these files, in pieces that end anywhere. */
async function contentsOf(
  files: Record<string, string>,
  { format = "pax", settings = "", change = (_: string) => {} } = {},
) {
  const place = join(folder, String(count++));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(place, path)), { recursive: true });
    writeFileSync(join(place, path), text);
    // Each time another one, as with a real build.
    utimesSync(join(place, path), count * 1000, count * 1000);
  }
  change(place);
  const { stdout, exitCode } = Bun.spawnSync([
    ...["tar", "--create", `--format=${format}`, "--sort=name"],
    ...["--directory", place, "."],
  ]);
  expect(exitCode).toBe(0);
  const pieces = (async function* () {
    for (let at = 0; at < stdout.length; at += 777) {
      yield new Uint8Array(stdout.subarray(at, at + 777));
    }
  })();
  return await readContents(pieces, settings);
}

const status = (version: string) =>
  `Package: base-files\nVersion: 1\n\nPackage: firefox\nVersion: ${version}\nDescription: A browser\n Version: 9\n`;
const usual = {
  "usr/bin/tool": "x".repeat(5000),
  "etc/passwd": "root:x:0:0\n",
  empty: "",
  "var/lib/dpkg/status": status("140.6"),
};

test("the same files at another time are nothing new", async () => {
  for (const format of ["pax", "gnu", "ustar"]) {
    const [one, other] = [
      await contentsOf(usual),
      await contentsOf(usual, { format }),
    ];
    expect([...one.files.keys()]).toContain("usr/bin/tool");
    expect(newsIn(one, other)).toEqual([]);
  }
});

test("each package with another version has a line of its own, and then the files", async () => {
  const before = await contentsOf(usual);
  const after = await contentsOf({
    ...usual,
    "usr/bin/tool": `${"x".repeat(4999)}y`,
    "var/lib/dpkg/status": `${status("140.7")}\nPackage: curl\nVersion: 8\n`,
    "usr/bin/new": "",
  });
  expect(newsIn(before, after)).toEqual([
    "curl 8 is new",
    "firefox 140.6 is 140.7 now",
    "/usr/bin/new is new",
    "/usr/bin/tool is different",
    "/var/lib/dpkg/status is different",
  ]);
  expect(newsIn(after, before)).toContain("curl is gone");
  const alpine = { "lib/apk/db/installed": "C:Q1\nP:musl\nV:1.2.5-r9\n" };
  expect([...(await contentsOf(alpine)).packages]).toEqual([
    ["musl", "1.2.5-r9"],
  ]);
});

test("rights, links and long names count too", async () => {
  const long = `${"folder/".repeat(30)}file`;
  const files = { ...usual, [long]: "1", "usr/lib/a": "a" };
  const link = (to: string) => (place: string) =>
    symlinkSync(to, join(place, "link"));
  for (const format of ["pax", "gnu"]) {
    const before = await contentsOf(files, { format, change: link("etc") });
    expect(before.files.has(long)).toBeTrue();
    const same = await contentsOf(files, { format, change: link("etc") });
    expect(newsIn(before, same)).toEqual([]);
    const target = "usr/".repeat(60);
    const after = await contentsOf(files, { format, change: link(target) });
    expect(newsIn(before, after)).toEqual(["/link is different"]);
  }
  const before = await contentsOf(files);
  const after = await contentsOf(files, {
    change: (place) => chmodSync(join(place, "usr/bin/tool"), 0o4755),
  });
  expect(newsIn(before, after)).toEqual(["/usr/bin/tool is different"]);
  const linked = (from: string) =>
    contentsOf(files, {
      change: (place) => linkSync(join(place, from), join(place, "usr/z")),
    });
  expect(newsIn(await linked("usr/lib/a"), await linked("empty"))).toContain(
    "/usr/z is different",
  );
});

test("what differs after every build isn't new", async () => {
  const after = (n: number) => ({
    ...usual,
    "var/log/apt/history.log": `Start ${n}`,
    "var/cache/ldconfig/aux-cache": `${n}`,
    "var/lib/apt/lists/index": `${n}`,
    "etc/machine-id": `${n}`,
    "etc/shadow": `root:*:${20_000 + n}:0:99999:7:::\napp:!:${20_000 + n}::::::\n`,
    "usr/lib/python3/__pycache__/os.pyc": `${n}`,
    "root/.cache/pip/x": `${n}`,
    ".dockerenv": "",
  });
  const [one, other] = [await contentsOf(after(1)), await contentsOf(after(2))];
  expect(newsIn(one, other)).toEqual([]);
  // A password itself counts.
  const changed = await contentsOf({
    ...after(3),
    "etc/shadow": "root:other:20003:0:99999:7:::\napp:!:20003::::::\n",
  });
  expect(newsIn(one, changed)).toEqual(["/etc/shadow is different"]);
});

test("settings count, and long lists end", async () => {
  const before = await contentsOf(usual, { settings: '{"Cmd":["a"]}' });
  const many = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [`opt/${i}`, ""]),
  );
  const after = await contentsOf(
    { ...usual, ...many },
    { settings: '{"Cmd":["b"]}' },
  );
  const news = newsIn(before, after);
  expect(news[0]).toBe("The settings of the image are different");
  // The folder itself is one of them.
  expect(news.at(-1)).toBe("16 more files are different");
  expect(news).toHaveLength(27);
});

test("an archive that ends too early isn't an image with fewer files", async () => {
  const cut = (async function* () {
    const header = new Uint8Array(512);
    header.set(new TextEncoder().encode("file"), 0);
    header.set(new TextEncoder().encode("00000001000\0"), 124);
    header[156] = "0".charCodeAt(0);
    yield header;
    yield new Uint8Array(100);
  })();
  await expect(readContents(cut, "")).rejects.toThrow("too early");
  await expect(readContents(new Response("").body!, "")).rejects.toThrow(
    "too early",
  );
});
