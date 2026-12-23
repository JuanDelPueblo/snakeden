import { findExposed, findMistakes, type Mistake } from "./compose-check.ts";
import {
  type Draft,
  isChanged,
  leftFolders,
  rowProblems,
  textOf,
} from "./draft.ts";

import { isCompose } from "./settings-files.ts";

/** What a person sees before anything is saved. */
export type Review = {
  /** The app is made from one file, so nobody has to be told which. */
  isSingle: boolean;
  changed: { path: string; before: string; after: string }[];
  /** What to fill in or correct in the form first. */
  missing: string[];
  mistakes: Mistake[];
  /** The names of settings whose value would become readable. */
  exposed: string[];
  /** Folders that the app wouldn't use anymore. */
  left: string[];
};

export function reviewOf(all: Draft[]): Review {
  const drafts = all.filter(({ git }) => isCompose(git));
  const others = all.filter(({ git }) => !isCompose(git));
  const missing = drafts.flatMap((draft) => [...rowProblems(draft).values()]);
  const texts = drafts.map((draft) => {
    const text = textOf(draft);
    if (text === undefined && missing.length === 0) {
      missing.push(
        "The form can't make this change. Undo it and use the whole file instead.",
      );
    }
    return {
      file: draft.git.file,
      path: draft.git.path,
      before: draft.git.text,
      after: text ?? draft.git.text,
    };
  });
  const before = texts.map(({ file, before }) => ({ file, text: before }));
  const after = texts.map(({ file, after }) => ({ file, text: after }));
  const changed = texts.filter((one) => one.before !== one.after);
  const changedOthers = others.flatMap((draft) => {
    const { path, text: before } = draft.git;
    const text = textOf(draft);
    return isChanged(draft) && text !== undefined
      ? [{ path, before, after: text }]
      : [];
  });
  return {
    isSingle: drafts.length === 1 && changedOthers.length === 0,
    changed: [...changed, ...changedOthers],
    missing,
    mistakes: missing.length > 0 ? [] : findMistakes(after, before),
    exposed: findExposed(after, before),
    left: changed.flatMap((one) => leftFolders(one.before, one.after)),
  };
}

/** The last part of its place in the repository, for example "compose.yaml". */
export const fileName = (path: string) => path.split("/").at(-1) ?? path;
