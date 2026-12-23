import { Problem } from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import type { Operation } from "../../core/types.ts";
import { homeApp } from "./files.ts";
import {
  addHome,
  checkMachine,
  removeHome,
  type SetUpOptions,
} from "./set-up.ts";

const timeoutMs = 20 * 60_000;

/** Adding, using and removing a home den, in the main den. */
export function homeDenApi(options: SetUpOptions): Api {
  const { den, main } = options;
  const target = (machineId: string) => ({
    ...{ kind: "app" as const, id: `${machineId}/${homeApp}` },
    name: "Home den",
  });
  /** Two on different machines would each write themselves down as the one. */
  function requireIdle(): void {
    const other = den.state
      .read()
      .operations.find(
        ({ status, target }) =>
          status === "running" && target.id.endsWith(`/${homeApp}`),
      );
    if (!other) return;
    throw new Problem(
      `"${other.title}" is still running. Try again when it's done.`,
      409,
    );
  }
  return {
    ...main.api(),
    "/api/home-den/add": {
      async POST(request) {
        const machine = textField(await readBody(request), "machine");
        requireIdle();
        checkMachine(options, machine);
        const operation: Operation = den.operations.start(
          {
            ...{ title: "Add home den", action: "add", timeoutMs },
            target: target(machine),
          },
          (progress) => addHome(options, machine, progress),
        );
        return Response.json(operation);
      },
    },
    "/api/home-den/remove": {
      POST() {
        const { machineId } = main.require();
        requireIdle();
        return Response.json(
          den.operations.start(
            {
              ...{ title: "Remove home den", action: "remove", timeoutMs },
              target: target(machineId),
            },
            (progress) => removeHome(options, progress),
          ),
        );
      },
    },
    "/api/home-den/machines": {
      async POST(request) {
        const body = await readBody(request);
        const id = textField(body, "id");
        if (typeof body.use !== "boolean") {
          throw new Problem("The request isn't valid. Reload the page.", 400);
        }
        const saved = main.require();
        const without = saved.without.filter((one) => one !== id);
        main.save({
          ...saved,
          without: body.use ? without : [...without, id],
        });
        return new Response(null, { status: 204 });
      },
    },
  };
}
