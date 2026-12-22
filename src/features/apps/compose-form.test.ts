import { expect, test } from "bun:test";
import { type Kind, readForm, type Row, type Rows } from "./compose-form.ts";

/** Reads a file, lets `change` edit the rows, and writes it back. */
function edit(text: string, change: (rows: Rows) => void): string | undefined {
  const form = readForm(text)!;
  const rows: Rows = {};
  for (const { name, sections } of form.parts) {
    rows[name] = {
      settings: sections.settings.rows.map((row) => ({ ...row })),
      folders: sections.folders.rows.map((row) => ({ ...row })),
      addresses: sections.addresses.rows.map((row) => ({ ...row })),
    };
  }
  change(rows);
  return form.write(rows);
}

const added = (left: string, right: string): Row => ({
  id: `new ${left}`,
  left,
  right,
});
const rowsOf = (text: string, part: string, kind: Kind) =>
  readForm(text)!.parts.find(({ name }) => name === part)!.sections[kind];
const remove = (rows: Row[], left: string) =>
  rows.splice(
    rows.findIndex((row) => row.left === left),
    1,
  );

const media = `# The films
name: media
x-log: &log
  driver: local   # small

services:

  jellyfin:
    image:   jellyfin/jellyfin:10.11.4
    logging: *log
    environment:
        TZ:    Europe/Zurich     # as on the server
        JELLYFIN_LOG:  'info'
        # Only for the family
        WORKERS: 1000
        PRICE: 1.10
        DB_PASSWORD: \${DB_PASSWORD}
        LOGO: a$$b
    volumes:
    - ./config:/config
    - "/mnt/films:/films:ro"   # large
    - cache:/cache
    ports:   ['8096:8096', "127.0.0.1:8920:8920/udp"]
    restart: always


# The end
volumes: {cache: {}}
`;

test("one value changes one line, and nothing else in the file", () => {
  const result = edit(media, ({ jellyfin }) => {
    jellyfin!.settings[0]!.right = "Europe/Paris";
    jellyfin!.settings[1]!.right = "it's";
    jellyfin!.settings[2]!.right = "1001";
    jellyfin!.settings[3]!.right = "1.20";
    jellyfin!.settings[5]!.right = "a$c";
    jellyfin!.folders[1]!.left = "/mnt/more films";
    jellyfin!.addresses[1]!.left = "8921";
  });
  expect(result).toBe(
    media
      .replace("Europe/Zurich", "Europe/Paris")
      .replace("'info'", "'it''s'")
      .replace("1000", "1001")
      .replace("1.10", '"1.20"')
      .replace("a$$b", "a$$$$c")
      .replace("/mnt/films", "/mnt/more films")
      .replace("127.0.0.1:8920:", "8921:"),
  );
});

test("what isn't in the file or can't be told apart is not a value to edit", () => {
  expect(rowsOf(media, "jellyfin", "settings").rows).toMatchObject([
    { left: "TZ", right: "Europe/Zurich" },
    { left: "JELLYFIN_LOG", right: "info" },
    { left: "WORKERS", right: "1000" },
    { left: "PRICE", right: "1.10" },
    { left: "DB_PASSWORD", keptAs: "DB_PASSWORD" },
    { left: "LOGO", right: "a$b" },
  ]);
  expect(rowsOf(media, "jellyfin", "folders").rows).toMatchObject([
    { left: "./config", right: "/config" },
    { left: "/mnt/films", right: "/films", isReadOnly: true },
    { left: "cache", right: "/cache", isFixed: true },
  ]);
  const { rows } = rowsOf(
    `services:
  app:
    environment:
      - PASSWORD
      - URL=http://\${USER}:x@host
      - WORD=$HOME/x
      - EMPTY=
      - PRICE=5$
      - "TOKEN=\${TOKEN:?missing}"
`,
    "app",
    "settings",
  );
  expect(rows).toMatchObject([
    { left: "PASSWORD", keptAs: "PASSWORD" },
    { left: "URL", right: "http://${USER}:x@host" },
    { left: "WORD", right: "$HOME/x", isFixed: true },
    { left: "EMPTY", right: "" },
    { left: "PRICE", right: "5$" },
    { left: "TOKEN", keptAs: "TOKEN" },
  ]);
  expect(rows[1]).not.toHaveProperty("keptAs");
});

test("entries come and go as whole lines, in the style of their neighbours", () => {
  const result = edit(media, ({ jellyfin }) => {
    const { settings, folders, addresses } = jellyfin!;
    remove(settings, "JELLYFIN_LOG");
    settings.push(added("DEBUG", "yes"), added("NOTE", "a: b"));
    remove(folders, "cache");
    folders.push(added("/mnt/music", "/music"));
    remove(addresses, "8096");
    addresses.push(added("53", "53"));
  });
  expect(result).toBe(
    media
      .replace("        JELLYFIN_LOG:  'info'\n", "")
      .replace("a$$b\n", 'a$$$$b\n        DEBUG: "yes"\n        NOTE: "a: b"\n')
      .replace("    - cache:/cache\n", "    - /mnt/music:/music\n")
      .replace("'8096:8096', ", "")
      .replace('/udp"]', '/udp", "53:53"]'),
  );
});

test("a section appears with its first entry and disappears with its last", () => {
  const before = `services:
  app:
    image: a
    ports:
      - 80:80
      # none
      - 81:81
    restart: always

  db: # small
    image: b`;
  const result = edit(before, ({ app, db }) => {
    app!.addresses = [];
    app!.settings.push(added("A", "1"));
    db!.folders.push(added("/data", "/var/lib/db"));
    db!.settings.push(added("B", "2"));
  });
  expect(result).toBe(
    `services:
  app:
    image: a
    restart: always
    environment:
      A: 1

  db: # small
    image: b
    environment:
      B: 2
    volumes:
      - /data:/var/lib/db
`.trimEnd(),
  );
});

test("a file from Windows keeps its line breaks", () => {
  const before = "services:\r\n  app:\r\n    environment:\r\n      - A=1\r\n";
  const result = edit(before, ({ app }) => {
    app!.settings[0]!.right = "2";
    app!.settings.push(added("B", "3"));
  });
  expect(result).toBe(
    "services:\r\n  app:\r\n    environment:\r\n      - A=2\r\n      - B=3\r\n",
  );
});

test("the long form of a folder and an address keeps its other lines", () => {
  const before = `services:
  app:
    volumes:
      - type: bind
        source: /a # here
        target: /b
        read_only: true
      - type: tmpfs
        target: /tmp
    ports:
      - target: 80
        published: "8080"
        mode: host
      - target: 81
`;
  expect(rowsOf(before, "app", "folders").rows).toMatchObject([
    { left: "/a", right: "/b", isReadOnly: true },
    { right: "/tmp", isFixed: true },
  ]);
  const result = edit(before, ({ app }) => {
    app!.folders[0]!.left = "/c";
    app!.addresses[0]!.left = "9090";
    app!.addresses.pop();
  });
  expect(result).toBe(
    before
      .replace("/a #", "/c #")
      .replace("8080", "9090")
      .replace("      - target: 81\n", ""),
  );
});

test("what several places share, and unusual shapes, stay closed", () => {
  const text = `x-env: &env
  TZ: Europe/Zurich
services:
  merged:
    environment:
      <<: *env
      A: b
  whole:
    environment: *env
  source:
    environment: &own
      A: b
  value:
    environment:
      A: &a b
      B: *a
  tagged:
    environment: !reset
      A: b
  nested:
    environment:
      A: [b]
  based: &base
    environment:
      A: b
  copy:
    <<: *base
    ports: ["80:80"]
  extended:
    extends: { service: copy }
    image: a
  flow: { image: a, environment: { A: b } }
  fine:
    image: a
`;
  const form = readForm(text)!;
  const isOpen = form.parts
    .filter(({ sections }) => !sections.settings.isClosed)
    .map(({ name }) => name);
  expect(isOpen).toEqual(["fine"]);
  expect(readForm("services: [a]")).toBeUndefined();
  expect(readForm("services:\n  a: {")).toBeUndefined();
});

test("a value stays exactly what was typed, whatever YAML makes of it", () => {
  const values = [
    "yes",
    "null",
    "~",
    "012",
    "1e3",
    "0x1f",
    "2024-01-01",
    "22:22",
    ".inf",
    " a ",
    "a #b",
    "a: b",
    "a:",
    "- a",
    "'a'",
    '"a"',
    "a\\b",
    "{a}",
    "[a",
    "*a",
    "&a",
    "!a",
    "%a",
    "@a",
    "`a",
    "|",
    ">",
    "?",
    "-",
    "",
    "$a",
    "$$",
    "50%",
    "é",
    "\u2028x",
    "a\tb",
    "#a",
    "a,b",
    "${A}/b",
    "p$ss${w",
    "<<",
    "=",
  ];
  for (const style of ["x", "'x'", '"x"']) {
    for (const value of values) {
      for (const text of [
        `services:\n  app:\n    environment:\n      A: ${style}\n    restart: "no"\n`,
        `services:\n  app:\n    environment: { A: ${style}, B: c }\n`,
        `services:\n  app:\n    environment:\n      - ${style.replace("x", "A=x")}\n`,
        `services:\n  app:\n    environment: [ ${style.replace("x", "A=x")} ]\n`,
      ]) {
        const result = edit(text, ({ app }) => {
          app!.settings[0]!.right = value;
          app!.settings.push(added("C", value));
        });
        expect(result, `${value} in ${text}`).toBeDefined();
        const { rows } = rowsOf(result!, "app", "settings");
        expect(rows[0]!.right).toBe(value);
        expect(rows.at(-1)!.right).toBe(value);
      }
    }
  }
});
