import {
  type Access,
  accessHints,
  accessLabels,
  type Reach,
} from "@/config/access.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { SelectField } from "./install/fields.tsx";

type Chosen = Exclude<Access, "by-hand">;

/** One choice for the whole app, with what it means below it. */
export function AccessField({
  value,
  login,
  clients,
  reach,
  mistake,
  onChange,
}: {
  /** Empty while nobody has chosen. */
  value: Chosen | "";
  /** The app that can ask for a login. Without one, nobody can choose that. */
  login?: string;
  /** What wouldn't work behind a login. */
  clients?: string;
  reach?: Reach;
  mistake?: string;
  onChange: (value: Chosen) => void;
}) {
  const all: Chosen[] = ["everyone", "login", "tailscale"];
  const hints = accessHints({ login, reach });
  const { everyone } = hints;
  return (
    <div className="flex flex-col gap-3">
      <SelectField
        label="Who can open it"
        hint={
          value
            ? hints[value]
            : `With "Everyone", ${everyone.charAt(0).toLowerCase()}${everyone.slice(1)}`
        }
        value={value}
        mistake={mistake}
        onChange={(next) => next && onChange(next as Chosen)}
        options={[
          ...(value ? [] : [{ value: "", label: "Choose" }]),
          ...all
            .filter((one) => one !== "login" || login || value === "login")
            .map((one) => ({ value: one, label: accessLabels[one] })),
        ]}
      />
      {value !== "tailscale" && reach === "tailscale" && (
        <ProblemNote level="info">
          Traefik on this machine lets in only your Tailscale network, so nobody
          else gets there. Its app.toml says how to change that.
        </ProblemNote>
      )}
      {value === "login" && clients && <ProblemNote>{clients}</ProblemNote>}
    </div>
  );
}
