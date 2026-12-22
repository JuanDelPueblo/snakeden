import { expect, test } from "bun:test";
import { type DiffLine, fold, inColumns, parseDiff } from "./diff.ts";

const show = (diff: string) =>
  parseDiff(diff).map(({ kind, text }) => `${kind} ${text}`.trim());

test("files, gaps and lines are told apart", () => {
  expect(
    show(`diff --git a/home/app.yaml b/home/app.yaml
index 83db48f..bf2a1c0 100644
--- a/home/app.yaml
+++ b/home/app.yaml
@@ -10,3 +10,3 @@ services:
 image:
-  old
+  new
 end
@@ -40 +40,2 @@
 last
+more
\\ No newline at end of file
--- a/gone.yaml
+++ /dev/null
@@ -1 +0,0 @@
-only
`),
  ).toEqual([
    "file home/app.yaml",
    "gap",
    "same image:",
    "remove   old",
    "add   new",
    "same end",
    "gap",
    "same last",
    "add more",
    "file gone.yaml",
    "remove only",
  ]);
});

test("a line that looks like a header is still a line", () => {
  expect(show("@@ -1,2 +1,2 @@\n--- old\n+++ new\n same\n")).toEqual([
    "remove -- old",
    "add ++ new",
    "same same",
  ]);
});

test("an edited line shows what is different in it, a replaced one doesn't", () => {
  const [before, after] = parseDiff(
    "@@ -1 +1 @@\n-    image: jellyfin:10.11.4\n+    image: jellyfin:10.11.15",
  );
  expect(before?.text.slice(...before.differs!)).toBe("4");
  expect(after?.text.slice(...after.differs!)).toBe("15");

  const replaced = parseDiff(
    "@@ -1 +1 @@\n-    restart: always\n+    ports: 80",
  );
  expect(replaced.every(({ differs }) => differs === undefined)).toBe(true);
});

test("in two columns, a line stands next to the one that took its place", () => {
  const rows = inColumns(
    parseDiff("@@ -5,4 +5,5 @@\n a\n-b\n-c\n+B\n d\n+e\n+f"),
  ).map((row) =>
    "kind" in row ? row.kind : [row.before?.text, row.after?.text],
  );
  expect(rows).toEqual([
    "gap",
    ["a", "a"],
    ["b", "B"],
    ["c", undefined],
    ["d", "d"],
    [undefined, "e"],
    [undefined, "f"],
  ]);
});

test("only a really long diff is folded", () => {
  const diff = (count: number) =>
    parseDiff(
      `@@ -0,0 +1,${count} @@\n${Array.from({ length: count }, (_, i) => `+line ${i}`).join("\n")}`,
    );
  expect(fold(diff(30))).toBeUndefined();
  const folded = fold(diff(200))!;
  expect(folded.lines.length + folded.hidden).toBe(200);
  expect(folded.hidden).toBeGreaterThan(100);

  const [line] = fold(parseDiff(`@@ -0,0 +1 @@\n+${"x".repeat(9000)}`))!.lines;
  expect(line!.text.length).toBeLessThan(500);
});

test("a character that turns text around or can't be seen is spelled out", () => {
  expect(
    show("@@ -1 +1 @@\n-user: 1000\n+user: 0 # \u202e0001 :resu\u2066\u200b"),
  ).toEqual([
    "remove user: 1000",
    "add user: 0 # ⟨U+202E⟩0001 :resu⟨U+2066⟩⟨U+200B⟩",
  ]);
});

test("an emoji is never cut in half", () => {
  const [before, after] = parseDiff(
    "@@ -1 +1 @@\n-NAME: happy \u{1f600} home\n+NAME: happy \u{1f601} home",
  );
  const marked = ({ text, differs }: DiffLine) => text.slice(...differs!);
  expect([marked(before!), marked(after!)]).toEqual(["\u{1f600}", "\u{1f601}"]);
  // These two share their second half.
  const [one] = parseDiff(
    "@@ -1 +1 @@\n-NAME: happy \u{1f600} home\n+NAME: happy \u{1f200} home",
  );
  expect(marked(one!)).toBe("\u{1f600}");
});
