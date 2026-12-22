import { expect, test } from "bun:test";
import type { Kind, Row } from "./compose-form.ts";
import {
  type Draft,
  isChanged,
  leftFolders,
  openDraft,
  rebase,
  rowProblems,
  takesBack,
  textOf,
  toForm,
  toText,
  withRows,
  withText,
} from "./draft.ts";
import type { SettingsFile } from "./settings-api.ts";

const file = (text: string, version = "1"): SettingsFile => ({
  file: "example/homelab@main:films/compose.yaml",
  path: "films/compose.yaml",
  version,
  text,
  others: [],
});
const compose = `services:
  films:
    image: films:1.0
    environment:
      A: 1
      B: 2
      C: 3
    volumes:
      - /a:/data
    ports:
      - "53:53"
      - "53:53/udp"
`;
const row = (id: string, left: string, right: string): Row => ({
  id,
  left,
  right,
});
/** Lets `change` edit the settings of the only part. */
function change(draft: Draft, edit: (rows: Row[]) => Row[]): Draft {
  if (draft.edit.by !== "form") throw new Error("This isn't a form.");
  const { settings } = draft.edit.rows.films!;
  return withRows(draft, "films", "settings", edit(settings));
}
const set = (name: string, right: string) => (rows: Row[]) =>
  rows.map((one) => (one.left === name ? { ...one, right } : one));

test("an empty new row changes nothing, and a half filled one says what is missing", () => {
  const draft = change(openDraft(file(compose)), (rows) => [
    ...rows,
    row("n", "", ""),
  ]);
  expect(textOf(draft)).toBe(compose);
  expect(rowProblems(draft).size).toBe(0);
  const problems = (kind: "settings" | "folders" | "addresses", one: Row) => {
    if (draft.edit.by !== "form") throw new Error("This isn't a form.");
    const rows = [...draft.edit.rows.films![kind], one];
    return [...rowProblems(withRows(draft, "films", kind, rows)).values()];
  };
  expect(problems("settings", row("n", "", "x"))).toEqual(["Enter a name."]);
  expect(problems("settings", row("n", "A", "x"))).toEqual([
    "A is already in the list.",
  ]);
  expect(problems("settings", row("n", "D", ""))).toEqual([]);
  expect(problems("folders", row("n", "films", "/x"))).toHaveLength(1);
  expect(problems("folders", row("n", "/x", "/data"))).toEqual([
    "/data is already in the list.",
  ]);
  expect(problems("addresses", row("n", "53", "80"))).toHaveLength(1);
  // What the file had before is never a mistake.
  expect(problems("addresses", row("n", "54", "80"))).toEqual([]);
});

test("the form and the text show the same file, whatever was changed where", () => {
  const draft = change(openDraft(file(compose)), set("A", "9"));
  const text = toText(draft)!;
  expect(textOf(text)).toBe(compose.replace("A: 1", "A: 9"));
  const typed = withText(text, textOf(text)!.replace("B: 2", "B: 8"));
  const form = change(toForm(typed)!, set("C", "7"));
  expect(textOf(form)).toBe(
    compose
      .replace("A: 1", "A: 9")
      .replace("B: 2", "B: 8")
      .replace("C: 3", "C: 7"),
  );
  expect(toForm(withText(text, "services: {"))).toBeUndefined();
});

test("a file with the line breaks of Windows keeps them in a text field", () => {
  const windows = compose.replaceAll("\n", "\r\n");
  const draft = toText(openDraft(file(windows)))!;
  expect(textOf(withText(draft, compose))).toBe(windows);
  expect(textOf(withText(draft, `${compose}x: 1\n`))).toBe(
    `${windows}x: 1\r\n`,
  );
  // Only the lines that somebody touches can change, also when a file has both kinds.
  const mixed = "a: 1\r\nb: 2\nc: 3\n";
  const text = withText(openDraft(file(mixed)), "a: 1\nnew: 1\nb: 2\nc: 4\n");
  expect(textOf(text)).toMatch(/^a: 1\r\nnew: 1\r?\nb: 2\nc: 4\n$/);
});

test("one's own rows move onto a newer file without taking anything back", () => {
  const draft = change(openDraft(file(compose)), (rows) => [
    ...set("B", "20")(rows).filter(({ left }) => left !== "C"),
    row("n", "D", "4"),
    row("m", "E", "5"),
  ]);
  const newer = compose
    .replace("films:1.0", "films:1.1")
    .replace("A: 1", "A: 10")
    .replace("      C: 3\n", "      C: 30\n      D: 40\n");
  const result = rebase(draft, file(newer, "2"));
  expect(result.git.version).toBe("2");
  expect(textOf(result)).toBe(
    newer
      .replace("B: 2", "B: 20")
      .replace("      C: 30\n      D: 40\n", "      D: 4\n      E: 5\n"),
  );
  // They removed the setting that was changed here, so it comes back.
  const without = file(compose.replace("      B: 2\n", ""), "3");
  expect(textOf(rebase(draft, without))).toContain("      B: 20\n");
});

/** What a file with these lines becomes when a row is edited and somebody else changes it meanwhile. */
function mergeRow(lines: string, mine: [Kind, Partial<Row>], newer: string) {
  const part = (rest: string) => file(`services:\n  films:\n    ${rest}\n`);
  const [kind, next] = mine;
  const draft = openDraft(part(lines));
  if (draft.edit.by !== "form") throw new Error("This isn't a form.");
  const [first, ...others] = draft.edit.rows.films![kind];
  const rows = [{ ...first!, ...next }, ...others];
  return rebase(withRows(draft, "films", kind, rows), part(newer));
}

test("on a newer file, a row changes only what a person changed in it", () => {
  // Both addresses lead to the same number, and only one of them was changed.
  const ports = 'ports: ["8080:80", "8081:80"]';
  expect(
    textOf(
      mergeRow(ports, ["addresses", { left: "9090" }], `x-a: 1\n    ${ports}`),
    ),
  ).toContain('ports: ["9090:80", "8081:80"]');
  expect(
    textOf(
      mergeRow(
        "volumes: [/a:/data]",
        ["folders", { right: "/films" }],
        "volumes: [/b:/data]",
      ),
    ),
  ).toContain("volumes: [/b:/films]");
});

test("a look at the whole file doesn't change what a newer file keeps", () => {
  const newer = file(compose.replace("films:1.0", "films:2.0"), "2");
  const draft = change(openDraft(file(compose)), set("A", "9"));
  const looked = toForm(toText(draft)!)!;
  expect(takesBack(looked, newer)).toBe(false);
  expect(textOf(rebase(looked, newer))).toBe(
    newer.text.replace("A: 1", "A: 9"),
  );
  // The other way round too: first the text, then a change in the form.
  const opened = toForm(toText(openDraft(file(compose)))!)!;
  const later = change(opened, set("A", "9"));
  expect(takesBack(later, newer)).toBe(false);
});

test("it is known beforehand when keeping a change takes back what somebody else did", () => {
  const newer = file(compose.replace("films:1.0", "films:2.0"), "2");
  const draft = change(openDraft(file(compose)), set("A", "9"));
  // Typed as text, and shown as a form again.
  const typed = withText(
    toText(draft)!,
    textOf(draft)!.replace("B: 2", "B: 8"),
  );
  expect(takesBack(typed, newer)).toBe(true);
  expect(takesBack(toForm(typed)!, newer)).toBe(true);
  // The form has no place anymore for the row that was changed.
  const merged = newer.text
    .replace("services:", "x-e: &e { X: 1 }\nservices:")
    .replace("environment:\n", "environment:\n      <<: *e\n");
  expect(takesBack(draft, file(merged, "3"))).toBe(true);
  expect(takesBack(openDraft(file(compose)), newer)).toBe(false);
});

test("a folder that the app may only read stays one on a newer file", () => {
  const moved: [Kind, Partial<Row>] = ["folders", { left: "/a2" }];
  const lines = "volumes: [/a:/b:ro, /x:/y]";
  const keep = (newer: string) => textOf(mergeRow(lines, moved, newer));
  expect(keep("volumes: [/a:/c:ro, /x:/y]")).toContain(
    "volumes: [/a2:/c:ro, /x:/y]",
  );
  // Somebody has removed it.
  expect(keep("volumes: [/x:/y]")).toContain("volumes: [/x:/y, /a2:/b:ro]");
});

test("a new address of somebody else stays next to one's own", () => {
  const draft = openDraft(file(compose));
  if (draft.edit.by !== "form") throw new Error("This isn't a form.");
  const rows = [...draft.edit.rows.films!.addresses, row("n", "9000", "80")];
  const newer = `${compose}      - "9001:80"\n`;
  expect(
    textOf(rebase(withRows(draft, "films", "addresses", rows), file(newer))),
  ).toBe(`${newer}      - "9000:80"\n`);
});

test("a value typed over one that is stored outside Git by now shows as what it is", () => {
  const { edit } = mergeRow(
    "environment: { P: a }",
    ["settings", { right: "b" }],
    "environment: { P: $P }",
  );
  if (edit.by !== "form") throw new Error("This isn't a form.");
  expect(edit.rows.films!.settings).toEqual([row("settings-0", "P", "b")]);
});

test("only what a person can correct in a row is wrong with it", () => {
  const strange = file(`services:
  films:
    environment:
      "Logging:Level": info
    volumes:
      - .:/data
`);
  const draft = openDraft(strange);
  if (draft.edit.by !== "form") throw new Error("This isn't a form.");
  const { settings, folders } = draft.edit.rows.films!;
  const changed = withRows(
    withRows(draft, "films", "settings", [{ ...settings[0]!, right: "debug" }]),
    "films",
    "folders",
    [{ ...folders[0]!, right: "/films" }],
  );
  expect([...rowProblems(changed).values()]).toEqual([]);
  expect(textOf(changed)).toBe(
    strange.text.replace("info", "debug").replace("/data", "/films"),
  );
});

test("an alias without an anchor leaves the text, and doesn't break the page", () => {
  const draft = openDraft(file(`${compose}    labels: *none\n`));
  expect(draft.edit.by).toBe("text");
  expect(isChanged(draft)).toBe(false);
});

test("a line break at the end is no change", () => {
  const draft = toText(openDraft(file(compose)))!;
  expect(isChanged(withText(draft, compose.trimEnd()))).toBe(false);
  expect(isChanged(withText(draft, `${compose}\n\n`))).toBe(true);
});

test("nothing that was typed gets lost on a newer file, not even what is wrong", () => {
  const wrong = change(openDraft(file(compose)), (rows) => [
    ...rows,
    row("n", "A", "twice"),
  ]);
  expect(textOf(wrong)).toBeUndefined();
  expect(toText(wrong)).toBeUndefined();
  const newer = file(compose.replace("1.0", "1.1"), "2");
  const { edit, git } = rebase(wrong, newer);
  expect(git).toBe(newer);
  expect(edit.by === "form" && edit.rows.films!.settings.at(-1)?.right).toBe(
    "twice",
  );
  // The part has another name by now, so the form has no place for the change.
  const draft = change(openDraft(file(compose)), set("A", "9"));
  const renamed = file(compose.replace("  films:\n", "  cinema:\n"), "3");
  expect(textOf(rebase(draft, renamed))).toBe(compose.replace("A: 1", "A: 9"));
});

test("a text stays whole on a newer file, and an unchanged one gives way", () => {
  const newer = file(compose.replace("1.0", "1.1"), "2");
  expect(textOf(rebase(openDraft(file(compose)), newer))).toBe(newer.text);
  const mine = compose.replace("A: 1", "A: 9");
  const text = withText(toText(openDraft(file(compose)))!, mine);
  expect(rebase(text, newer)).toEqual({
    git: newer,
    edit: { by: "text", text: mine },
  });
});

test("a folder that the app leaves is named, one that it loses isn't", () => {
  expect(leftFolders(compose, compose.replace("/a:", "/b:"))).toEqual(["/a"]);
  expect(leftFolders(compose, compose.replace("/a:", "/a/:"))).toEqual([]);
  expect(leftFolders(compose, compose.replace("      - /a:/data\n", ""))) //
    .toEqual([]);
});
