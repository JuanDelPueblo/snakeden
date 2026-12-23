import {
  type ComposeForm,
  isFolder,
  type Kind,
  kinds,
  readForm,
  type Row,
  type Rows,
} from "./compose-form.ts";
import type { SettingsFile } from "./settings-api.ts";
import { isCompose } from "./settings-files.ts";

/** What a person has made of one file so far. */
export type Draft = {
  /** The file in Git that this will be compared with and replaces. */
  git: SettingsFile;
  /**
   * The text itself, with the form that it came from while nobody has typed in it. Or the rows of a form
   * that was read from `start`.
   */
  edit: { by: "text"; text: string; form?: FormEdit } | FormEdit;
};
type FormEdit = { by: "form"; start: string; form: ComposeForm; rows: Rows };

export function openDraft(git: SettingsFile): Draft {
  const form = isCompose(git) ? editForm(git.text) : undefined;
  return { git, edit: form ?? { by: "text", text: git.text } };
}

function editForm(start: string): FormEdit | undefined {
  const form = readForm(start);
  if (!form || form.parts.every(isClosed)) return undefined;
  const rows: Rows = {};
  for (const { name, sections } of form.parts) {
    rows[name] = {
      settings: sections.settings.rows,
      folders: sections.folders.rows,
      addresses: sections.addresses.rows,
    };
  }
  return { by: "form", start, form, rows };
}

const isClosed = ({ sections }: ComposeForm["parts"][number]) =>
  kinds.every((kind) => sections[kind].isClosed);

export const isBlank = ({ left, right }: Row) =>
  left.trim() === "" && right.trim() === "";

/** What the file becomes, or undefined when the form can't write that safely. */
export function textOf({ edit }: Draft): string | undefined {
  if (edit.by === "text") return edit.text;
  const rows = Object.fromEntries(
    Object.entries(edit.rows).map(([part, sections]) => [
      part,
      {
        settings: sections.settings.filter((row) => !isBlank(row)),
        folders: sections.folders.filter((row) => !isBlank(row)),
        addresses: sections.addresses.filter((row) => !isBlank(row)),
      },
    ]),
  );
  return edit.form.write(rows);
}

/** A line break at the end that comes or goes is no change that anyone could see. */
function isSameText(one: string | undefined, other: string): boolean {
  const lines = (text?: string) => text?.replace(/\r?\n$/, "");
  return lines(one) === lines(other);
}

/** Whether anything would be lost by leaving. */
export const isChanged = (draft: Draft) =>
  !isSameText(textOf(draft), draft.git.text);

/** Undefined while a row is wrong in a way that the text can't show. */
export function toText(draft: Draft): Draft | undefined {
  const text = textOf(draft);
  if (text === undefined) return undefined;
  const form = draft.edit.by === "form" ? draft.edit : draft.edit.form;
  return { ...draft, edit: { by: "text", text, form } };
}

/** Undefined when the text can't be shown as a form. */
export function toForm(draft: Draft): Draft | undefined {
  // The form still knows which rows differ from Git. One that is read anew from this text wouldn't.
  if (draft.edit.by === "text" && draft.edit.form) {
    return { ...draft, edit: draft.edit.form };
  }
  const text = textOf(draft);
  const edit = text === undefined ? undefined : editForm(text);
  return edit && { ...draft, edit };
}

/**
 * A textarea gives every line break back as a single character. A line that wasn't touched gets back the
 * one that it had, because a file can have both kinds.
 */
export function withText(draft: Draft, typed: string): Draft {
  const before = draft.edit.by === "text" ? draft.edit.text : draft.git.text;
  const breaks = before.match(/\r?\n/g) ?? ["\n"];
  const old = before.split(/\r?\n/);
  const lines = typed.split(/\r?\n/);
  let same = 0;
  while (same < lines.length && lines[same] === old[same]) same++;
  const more = lines.length - old.length;
  const text = lines
    .map((line, i) => {
      if (i === lines.length - 1) return line;
      const place = i < same ? i : Math.max(i - more, 0);
      return line + (breaks[place] ?? breaks.at(-1)!);
    })
    .join("");
  return { ...draft, edit: { by: "text", text } };
}

export function withRows(
  draft: Draft,
  part: string,
  kind: Kind,
  rows: Row[],
): Draft {
  if (draft.edit.by !== "form") return draft;
  const { edit } = draft;
  const sections = { ...edit.rows[part]!, [kind]: rows };
  return {
    ...draft,
    edit: { ...edit, rows: { ...edit.rows, [part]: sections } },
  };
}

/** What is missing or wrong in the rows that someone fills in, by part, kind and row. */
export function rowProblems({ edit }: Draft): Map<string, string> {
  const problems = new Map<string, string>();
  if (edit.by !== "form") return problems;
  for (const { name, sections } of edit.form.parts) {
    for (const kind of kinds) {
      const rows = edit.rows[name]![kind];
      for (const row of rows) {
        // The app runs with the others, however strange they look.
        if (sections[kind].rows.includes(row) || isBlank(row)) continue;
        // Nobody can change the name of a setting that the file has.
        const isKnown = sections[kind].rows.some(({ id }) => id === row.id);
        if (kind === "settings" && isKnown) continue;
        const problem = rowProblem(kind, row, rows);
        if (problem) problems.set(rowKey(name, kind, row), problem);
      }
    }
  }
  return problems;
}

export const rowKey = (part: string, kind: Kind, { id }: Row) =>
  `${part}/${kind}/${id}`;

function rowProblem(kind: Kind, row: Row, all: Row[]): string | undefined {
  const left = row.left.trim();
  const right = row.right.trim();
  /** The same number can stand for two kinds of traffic, as in 53 and 53/udp. */
  const suffix = (text: string) => /\/\w+$/.exec(text)?.[0] ?? "/tcp";
  const isTwice = all.some(
    (one) =>
      one.id !== row.id &&
      (kind === "settings"
        ? one.left.trim() === left
        : kind === "folders"
          ? one.right.trim() === right
          : left !== "" &&
            one.left.trim() === left &&
            suffix(one.right) === suffix(right)),
  );
  switch (kind) {
    case "settings":
      if (left === "") return "Enter a name.";
      if (/[\s=:]/.test(left)) return "Names can't have spaces, = or colons.";
      return isTwice ? `${left} is already in the list.` : undefined;
    case "folders":
      if (left === "" || right === "") return "Fill in both folders.";
      if (!isFolder(left)) {
        return "The folder on the machine has to start with a slash.";
      }
      if (!/^(\/|\$\{)/.test(right)) {
        return "The folder in the app has to start with a slash.";
      }
      if (/:/.test(`${left}${right}`.replace(/\$\{[^}]*\}/g, ""))) {
        return "Folder names can't have colons.";
      }
      return isTwice ? `${right} is already in the list.` : undefined;
    case "addresses":
      if (right === "") return "The number in the app is missing.";
      return isTwice ? `${left} is already in the list.` : undefined;
  }
}

/**
 * The folders on the machine that an app would leave for others. What is in them stays behind, so the
 * app may start as if it were new.
 */
export function leftFolders(before: string, after: string): string[] {
  const now = readForm(after)?.parts ?? [];
  const isSame = (one: string, other: string) =>
    one.replace(/\/$/, "") === other.replace(/\/$/, "");
  return (readForm(before)?.parts ?? []).flatMap(({ name, sections }) => {
    const rows = now.find((part) => part.name === name)?.sections.folders.rows;
    return sections.folders.rows.flatMap((old) => {
      const same = rows?.find(({ right }) => isSame(right, old.right));
      return same && old.left !== "" && !isSame(same.left, old.left)
        ? [old.left]
        : [];
    });
  });
}

/**
 * Puts what a person changed onto a newer file from Git. In a form that is each changed row, so what
 * somebody else has changed next to it stays. A text can't be told apart like that. It stays whole,
 * and the comparison with the newer file shows what it takes back.
 */
export function rebase(draft: Draft, git: SettingsFile): Draft {
  const text = textOf(draft);
  if (text === draft.git.text || text === git.text) return openDraft(git);
  /** With a row that is still wrong there is no text, so the form has to stay as it is. */
  const whole: Draft =
    text === undefined
      ? { ...draft, git }
      : { git, edit: { by: "text", text } };
  const { edit } = draft;
  const next = editForm(git.text);
  // Rows that were read from a text of one's own don't say what was different in Git.
  if (edit.by !== "form" || edit.start !== draft.git.text || !next) {
    return whole;
  }
  const rows: Rows = { ...next.rows };
  for (const { name, sections } of edit.form.parts) {
    const theirs = next.form.parts.find((part) => part.name === name);
    for (const kind of kinds) {
      const [old, mine] = [sections[kind].rows, edit.rows[name]![kind]];
      if (old === mine) continue;
      if (!theirs || theirs.sections[kind].isClosed) return whole;
      const merged = rebaseRows(old, mine, rows[name]![kind], kind);
      rows[name] = { ...rows[name]!, [kind]: merged };
    }
  }
  const rebased: Draft = { git, edit: { ...next, rows } };
  return text !== undefined && textOf(rebased) === undefined ? whole : rebased;
}

/** Whether `rebase` keeps the whole text, and so takes back what somebody else has changed. */
export function takesBack(draft: Draft, git: SettingsFile): boolean {
  const { edit } = rebase(draft, git);
  return (edit.by === "form" ? edit.start : edit.text) !== git.text;
}

function rebaseRows(old: Row[], mine: Row[], theirs: Row[], kind: Kind): Row[] {
  /** What a row is about, which stays the same when its value changes. */
  const about = (row: Row) => (kind === "settings" ? row.left : row.right);
  const isMine = (row: Row) =>
    !old.some(
      ({ id, left, right }) =>
        id === row.id && left === row.left && right === row.right,
    );
  // Several addresses can lead to the same number in the app, so the exact ones find each other first.
  const pairs = new Map<Row, Row>();
  const paired = new Set<Row>();
  const isSame = (a: Row, b: Row) => a.left === b.left && a.right === b.right;
  const rules = [isSame, (a: Row, b: Row) => about(a) === about(b)];
  // A folder that leads to another place in the app by now is still the same one, with its options.
  if (kind === "folders") rules.push((a, b) => a.left === b.left);
  for (const fits of rules) {
    for (const row of theirs) {
      if (pairs.has(row)) continue;
      const before = old.find((one) => !paired.has(one) && fits(one, row));
      if (!before) continue;
      pairs.set(row, before);
      paired.add(before);
    }
  }
  /** Two new rows that can't both be there. */
  const clash = (a: Row, b: Row) =>
    kind === "addresses" ? a.left === b.left : about(a) === about(b);
  const used = new Set<Row>();
  const kept = theirs.flatMap((row) => {
    const before = pairs.get(row);
    const now = before
      ? mine.find(({ id }) => id === before.id)
      : mine.find((one) => isMine(one) && !used.has(one) && clash(one, row));
    if (!now) return before ? [] : [row];
    used.add(now);
    if (!isMine(now)) return [row];
    // The value is one's own now, even if theirs is stored outside of Git.
    const next: Row = {
      id: row.id,
      left: now.left === before?.left ? row.left : now.left,
      right: now.right === before?.right ? row.right : now.right,
    };
    if (row.isReadOnly) next.isReadOnly = true;
    return [next];
  });
  const added = mine
    .filter((row) => isMine(row) && !used.has(row))
    .map((row) => ({ ...row, id: `mine-${row.id}` }));
  return [...kept, ...added];
}
