import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { type Api, readBody, textField } from "../../core/http.ts";
import type { VmAction } from "../../core/types.ts";

const verbs: Record<VmAction, string> = {
  start: "Start",
  stop: "Stop",
  restart: "Restart",
};
// A guest that installs updates while it shuts down can take many minutes.
const timeoutMs = 20 * 60_000;

export function vmsApi({ state, operations }: Den): Api {
  return {
    "/api/vms/action": {
      async POST(request) {
        const body = await readBody(request);
        const found = state.find("vms", textField(body, "id"));
        if (!found) {
          throw new Problem(
            "This virtual machine doesn't exist anymore. Go back to machines.",
            404,
          );
        }
        const { entry: vm, driver } = found;
        const action = vm.actions.find((one) => one === body.action);
        if (!action) {
          throw new Problem(
            `${vm.name} can't do that right now. Check its state and try again.`,
            409,
          );
        }
        const operation = operations.start(
          {
            title: `${verbs[action]} ${vm.name}`,
            action,
            target: { kind: "vm", id: vm.id, name: vm.name },
            timeoutMs,
          },
          (progress) => driver.changeVm(vm.id, action, progress),
        );
        return Response.json(operation);
      },
    },
  };
}
