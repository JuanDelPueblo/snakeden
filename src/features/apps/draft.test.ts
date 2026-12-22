import { expect, test } from "bun:test";
import type { Row } from "./compose-form.ts";
import {
  type Draft,
  leftFolders,
  openDraft,
  rebase,
  rowProblems,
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
  expect(problems("settings", row("n", "", "x"))).toEqual([
    "This setting needs a name.",
  ]);
  expect(problems("settings", row("n", "A", "x"))).toEqual([
    "A is there twice.",
  ]);
  expect(problems("settings", row("n", "D", ""))).toEqual([]);
  expect(problems("folders", row("n", "films", "/x"))).toHaveLength(1);
  expect(problems("folders", row("n", "/x", "/data"))).toEqual([
    "Two entries lead to /data in the app.",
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
  expect(leftFolders(compose, compose.replace("      - /a:/data\n", ""))) //
    .toEqual([]);
});
