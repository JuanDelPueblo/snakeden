import { planApp } from "../config/plan.ts";
import type { AppPlan, ReadApp } from "./apps/types.ts";

/** Reads and checks the files of an app with the same checks that run in the config repo. */
export const readApp: ReadApp = (input): AppPlan => {
  try {
    return planApp(input);
  } catch (error) {
    // The engine counts on an answer, and one strange file must not hide the other apps.
    console.error(`Couldn't check the files of ${input.app}:`, error);
    return {
      about: { name: input.app, links: [], updates: "ask", jobs: [] },
      problems: ["The files of this app can't be checked."],
      ...{ needs: [], ports: [], addresses: [], secretOwners: {} },
    };
  }
};
