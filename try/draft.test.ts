import { test } from "bun:test";
import { openDraft, rebase, textOf, toForm, toText, withRows, isChanged } from "../src/features/apps/draft.ts";
import { reviewOf } from "../src/features/apps/review.ts";
import { changedImages, findMistakes } from "../src/features/apps/compose-check.ts";
const git = (text: string, version = "1") => ({ file: "r@main:c.yaml", path: "c.yaml", version, text, others: [] });
const old = "services:\n  app:\n    image: nextcloud:31.0\n    environment:\n      TZ: UTC\n      LANG: en\n    volumes:\n      - /a:/b:ro\n";
const theirs = old.replace("31.0", "32.0");
const set = (d: any, kind: any, i: number, more: object) => withRows(d, "app", kind, d.edit.rows.app[kind].map((r: any, j: number) => (i === j ? { ...r, ...more } : r)));
const show = (name: string, d: any) => console.log(`== ${name}: by=${d.edit.by}\n${textOf(d)}`, "images:", changedImages([{ file: "f", text: textOf(d)! }], [{ file: "f", text: d.git.text }]));
test("x", () => {
  const plain = set(openDraft(git(old)), "settings", 0, { right: "Europe/Paris" });
  show("form only", rebase(plain, git(theirs, "2")));
  const back = toForm(toText(plain)!)!;
  console.log("back in the form:", back.edit.by, isChanged(back));
  const kept = rebase(back, git(theirs, "2"));
  show("form -> text -> form", kept);
  // looked at the text before typing anything
  const looked = set(toForm(toText(openDraft(git(old)))!)!, "settings", 0, { right: "Europe/Paris" });
  show("text -> form, then typed", rebase(looked, git(theirs, "2")));
  // section became shared
  show("theirs uses a merge", rebase(plain, git("x-e: &e { A: b }\n" + theirs.replace("environment:\n", "environment:\n      <<: *e\n"), "2")));
  const folder = set(openDraft(git(old)), "folders", 0, { left: "/a2" });
  show("folder, theirs changed target", rebase(folder, git(old.replace("/a:/b:ro", "/a:/c:ro"), "2")));
  // mistake check of result
  console.log(reviewOf([kept]).mistakes, reviewOf([kept]).exposed);
});
