import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import type { HomeDenState } from "../../core/types.ts";
import type { Wait } from "./index.ts";

const homeApp = "home-den";
const machineId = "home-server";
/** The one that the pretend main den runs on. */
const mainMachine = "cloud-server";

/** A pretend home den, which nobody can open. */
export function sampleHomeDen(den: Den, url: URL, wait: Wait): Api {
  const { state, operations } = den;
  const homeUrl = new URL(url);
  homeUrl.hostname = `home.${url.hostname}`;
  let home: HomeDenState | undefined;
  const show = () =>
    state.setDens({
      ...{ role: "main", ownMachine: mainMachine },
      ...(home && { home }),
    });
  const homeOn = (id: string): HomeDenState => ({
    ...{ url: homeUrl.origin, appId: `${id}/${homeApp}`, machineId: id },
    connected: true,
    isFound: true,
    machines: state
      .read()
      .machines.map((machine) => machine.id)
      .filter((one) => one !== mainMachine),
  });
  home = homeOn(machineId);
  show();
  const change = (title: string, action: string, id: string) => ({
    ...{ title, action, timeoutMs: 60_000 },
    target: { kind: "app" as const, id: `${id}/${homeApp}`, name: "Home den" },
  });

  return {
    "/api/home-den/add": {
      async POST(request) {
        const id = textField(await readBody(request), "machine");
        if (home) throw new Problem("There is a home den already.", 409);
        return Response.json(
          operations.start(
            change("Add home den", "add", id),
            async (progress) => {
              for (const step of [
                "Saving its files in Git",
                "Encrypting its key",
                "Downloading images",
                "Starting the app",
                "Waiting until it answers",
              ]) {
                progress.step(step);
                await wait(700);
              }
              home = homeOn(id);
              show();
            },
          ),
        );
      },
    },
    "/api/home-den/remove": {
      POST() {
        const id = home?.machineId ?? machineId;
        return Response.json(
          operations.start(
            change("Remove home den", "remove", id),
            async (progress) => {
              progress.step("Telling the machines");
              await wait(800);
              progress.step("Taking it out of Git");
              await wait(800);
              home = undefined;
              show();
            },
          ),
        );
      },
    },
    "/api/home-den/machines": {
      async POST(request) {
        const { id, use } = await readBody(request);
        if (!home) throw new Problem("There is no home den anymore.", 404);
        const others = home.machines.filter((one) => one !== id);
        home = { ...home, machines: use ? [...others, String(id)] : others };
        show();
        return new Response(null, { status: 204 });
      },
    },
  };
}
