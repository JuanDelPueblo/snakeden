import { type Access, accessHints, accessLabels } from "@/config/access.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { SelectField } from "./install/fields.tsx";

type Chosen = Exclude<Access, "by-hand">;

/** One choice for the whole app, with what it means below it. */
export function AccessField({
  value,
  login,
  clients,
  isClosed,
  mistake,
  onChange,
}: {
  value: Chosen;
  /** The app that can ask for a login. Without one, nobody can choose that. */
  login?: string;
  /** What wouldn't work behind a login. */
  clients?: string;
  /** Traefik lets in only Tailscale anyway. */
  isClosed?: boolean;
  mistake?: string;
  onChange: (value: Chosen) => void;
}) {
  const all: Chosen[] = ["everyone", "login", "tailscale"];
  return (
    <div className="flex flex-col gap-3">
      <SelectField
        label="Who can open it"
        hint={accessHints(login)[value]}
        value={value}
        mistake={mistake}
        onChange={(next) => onChange(next as Chosen)}
        options={all
          .filter((one) => one !== "login" || login || value === "login")
          .map((one) => ({ value: one, label: accessLabels[one] }))}
      />
      {value !== "tailscale" && isClosed && (
        <ProblemNote level="info">
          Traefik on this machine lets in only your Tailscale network, so nobody
          else gets there. Its app.toml says how to change that.
        </ProblemNote>
      )}
      {value === "login" && clients && <ProblemNote>{clients}</ProblemNote>}
    </div>
  );
}
