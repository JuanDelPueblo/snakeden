import { type App, readApp as readFiles } from "../config/app.ts";
import { planApp } from "../config/plan.ts";
import { AppProblem, type ReadApp } from "./apps/types.ts";

/** Reads and checks the files of an app with the same checks that run in the config repo. */
export const readApp: ReadApp = (input) => {
  try {
    const { app } = readFiles(`${input.machine}/${input.app}`, input.files);
    return { ...planApp(input), images: imagesOf(app) };
  } catch (error) {
    // The engine counts on an answer, and one strange file must not hide the other apps.
    console.error(`Couldn't check the files of ${input.app}:`, error);
    throw new AppProblem(`The files of this app can't be checked.`);
  }
};

const imagesOf = ({ compose }: App) =>
  (compose?.services ?? []).flatMap(({ name, image }) =>
    image ? [{ service: name, image }] : [],
  );
