import {
  type ComposeForm,
  type Kind,
  kinds,
  readForm,
  type Row,
  type Rows,
} from "./compose-form.ts";
import type { SettingsFile } from "./settings-api.ts";

/** What a person has made of one file so far. */
export type Draft = {
  /** The file in Git that this will be compared with and replaces. */
  git: SettingsFile;
  /** The text itself, or the rows of a form that was read from `start`. */
  edit:
    | { by: "text"; text: string }
    | { by: "form"; start: string; form: ComposeForm; rows: Rows };
};

export function openDraft(git: SettingsFile): Draft {
  return { git, edit: editForm(git.text) ?? { by: "text", text: git.text } };
}

function editForm(start: string): Draft["edit"] | undefined {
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

/** Whether anything would be lost by leaving. */
export const isChanged = (draft: Draft) => textOf(draft) !== draft.git.text;

/** Undefined while a row is wrong in a way that the text can't show. */
export function toText(draft: Draft): Draft | undefined {
  const text = textOf(draft);
  return text === undefined
    ? undefined
    : { ...draft, edit: { by: "text", text } };
}

/** Undefined when the text can't be shown as a form. */
export function toForm(draft: Draft): Draft | undefined {
  const text = textOf(draft);
  const edit = text === undefined ? undefined : editForm(text);
  return edit && { ...draft, edit };
}

/** A textarea gives every line break back as a single character, whatever the file had. */
export function withText(draft: Draft, typed: string): Draft {
  const text = draft.git.text.includes("\r\n")
    ? typed.replace(/\r?\n/g, "\r\n")
    : typed;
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
      if (left === "") return "This setting needs a name.";
      if (/[\s=:]/.test(left)) return "A name has no spaces, = or colons.";
      return isTwice ? `${left} is there twice.` : undefined;
    case "folders":
      if (left === "" || right === "") return "This folder needs both sides.";
      if (!/^(\/|\.\.?\/|~|\$\{)/.test(left)) {
        return "The folder on the machine has to start with a slash.";
      }
      if (!/^(\/|\$\{)/.test(right)) {
        return "The folder in the app has to start with a slash.";
      }
      if (/:/.test(`${left}${right}`.replace(/\$\{[^}]*\}/g, ""))) {
        return "A folder can't have a colon in its name.";
      }
      return isTwice ? `Two entries lead to ${right} in the app.` : undefined;
    case "addresses":
      if (right === "") return "This address needs the number in the app.";
      return isTwice ? `${left} is there twice.` : undefined;
  }
}

/**
 * The folders on the machine that an app would leave for others. What is in them stays behind, so the
 * app may start as if it were new.
 */
export function leftFolders(before: string, after: string): string[] {
  const now = readForm(after)?.parts ?? [];
  return (readForm(before)?.parts ?? []).flatMap(({ name, sections }) => {
    const rows = now.find((part) => part.name === name)?.sections.folders.rows;
    return sections.folders.rows.flatMap((old) => {
      const same = rows?.find(({ right }) => right === old.right);
      return same && old.left !== "" && same.left !== old.left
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
  if (
    edit.by !== "form" ||
    edit.start !== draft.git.text ||
    next?.by !== "form"
  ) {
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

function rebaseRows(old: Row[], mine: Row[], theirs: Row[], kind: Kind): Row[] {
  /** What a row is about, which stays the same when its value changes. */
  const about = (row: Row) => (kind === "settings" ? row.left : row.right);
  const isMine = (row: Row) =>
    !old.some(
      ({ id, left, right }) =>
        id === row.id && left === row.left && right === row.right,
    );
  const used = new Set<Row>();
  const kept = theirs.flatMap((row) => {
    const before = old.find((one) => about(one) === about(row));
    const now = before
      ? mine.find(({ id }) => id === before.id)
      : mine.find((one) => isMine(one) && about(one) === about(row));
    if (!now) return before ? [] : [row];
    used.add(now);
    return [isMine(now) ? { ...row, left: now.left, right: now.right } : row];
  });
  const added = mine
    .filter((row) => isMine(row) && !used.has(row))
    .map((row) => ({ ...row, id: `mine-${row.id}` }));
  return [...kept, ...added];
}
