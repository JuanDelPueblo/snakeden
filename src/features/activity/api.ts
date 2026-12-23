import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import type { Api } from "../../core/http.ts";
import type { TargetKind } from "../../core/types.ts";

const kinds: TargetKind[] = [
  "app",
  "vm",
  "automation",
  "config",
  "machine",
  "backup",
];

export function activityApi({ operations }: Den): Api {
  return {
    "/api/operations": {
      GET(request) {
        const query = new URL(request.url).searchParams;
        const kind = query.get("kind");
        const targetKind = kinds.find((one) => one === kind);
        if (kind && !targetKind) {
          throw new Problem("The request isn't valid. Reload the page.", 400);
        }
        return Response.json(
          operations.page({
            before: query.get("before") ?? undefined,
            targetId: query.get("target") ?? undefined,
            targetKind,
            failed: query.has("failed"),
          }),
        );
      },
    },
  };
}
