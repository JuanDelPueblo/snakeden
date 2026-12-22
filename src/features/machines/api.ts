import type { Den } from "../../core/den.ts";
import type { Api } from "../../core/http.ts";
import type { MachineCare } from "../../core/machine-care.ts";

export function machinesApi(_care: MachineCare): (den: Den) => Api {
  return () => ({});
}
