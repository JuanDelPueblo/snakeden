import { asker } from "../../core/asker.ts";
import { contentId } from "../../core/content-id.ts";
import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import { MachineSettings, orProblem } from "../../core/machine-settings.ts";
import { changeBackupSelection } from "../../config/change-backup.ts";
import {
  buildSelection,
  readSelectionRequest,
  selectionOptions,
} from "./selection.ts";

const timeoutMs = 10 * 60_000;

export function requireMainOwner({ state }: Den): void {
  if (asker.getStore() !== undefined) {
    throw new Problem(
      "Open Backups in a browser to change these settings.",
      403,
    );
  }
  const { dens } = state.read();
  if (dens.role !== "main") {
    throw new Problem(
      `The home den can't do that. Use the main den at ${dens.main.url}.`,
      409,
    );
  }
}

export function selectionApi(den: Den): Api {
  const { state, operations } = den;
  return {
    "/api/backups/selection": {
      async GET(request) {
        requireMainOwner(den);
        const { searchParams } = new URL(request.url);
        const settings = new MachineSettings(
          state,
          searchParams.get("machine") ?? "",
        );
        const [text, places] = await Promise.all([
          settings.read(),
          settings.driver.findPlaces(settings.id),
        ]);
        return Response.json(selectionOptions(text, places));
      },

      async POST(request) {
        requireMainOwner(den);
        const body = await readBody(request);
        const machineId = textField(body, "machine");
        const revision = textField(body, "revision");
        const wanted = readSelectionRequest(body);
        const settings = new MachineSettings(state, machineId);
        const text = await settings.read();
        const stale = `The settings for ${settings.name} changed in Git. Reload the page and review your choices.`;
        if (contentId(text) !== revision) {
          throw new Problem(stale, 409);
        }
        const places = await settings.driver.findPlaces(settings.id);
        const desired = buildSelection(text, places, wanted);
        const edit = (current: string) =>
          contentId(current) === revision
            ? changeBackupSelection(current, desired)
            : { mistake: stale };
        orProblem(edit(text));
        const title = `Change what ${settings.name} backs up`;
        return Response.json(
          operations.start(
            {
              title,
              action: "change-backup-selection",
              target: {
                kind: "backup",
                id: `${settings.id}/settings/selection`,
                name: settings.name,
              },
              timeoutMs,
            },
            (progress) => settings.change(edit, title, progress),
          ),
        );
      },
    },
  };
}
