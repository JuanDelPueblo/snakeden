import { useState } from "react";
import type { Machine } from "@/core/types.ts";
import { Command } from "@/web/components/command.tsx";
import { Field, Select } from "@/web/components/form.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { useDen } from "@/web/live.ts";
import { isTailscale, nfsMount } from "./nfs-mount.ts";
import { shareKind } from "./words.ts";

/** How a Linux computer opens a folder that is shared over NFS. */
export function MountCard({
  machine: { name },
  address,
  path,
  clients,
}: {
  machine: Machine;
  address: string | undefined;
  path: string;
  clients: string[];
}) {
  const [kind, setKind] = useState<"desktop" | "server">("desktop");
  const others = (useDen("shares") ?? [])
    .filter((share) => shareKind(share) === "NFS")
    .map((share) => share.path);
  const mount = nfsMount({ address: address ?? "ADDRESS", path, others });
  const notes = [
    !address && `Write the address of ${name} in place of ADDRESS.`,
    clients.some(isTailscale) &&
      `Over Tailscale, use the Tailscale address of ${name}.`,
  ].filter(Boolean);
  return (
    <SectionCard title="Open the folder on Linux">
      <div className="flex flex-col gap-6">
        <p>
          Install <code>nfs-common</code> on Debian and Ubuntu, or{" "}
          <code>nfs-utils</code> on Fedora. {notes.join(" ")}
        </p>
        <Command command={mount.once}>Open the folder until a restart:</Command>
        <Field label="Open the folder after every start">
          {(props) => (
            <Select
              {...props}
              value={kind}
              onChange={(value) =>
                setKind(value === "server" ? "server" : "desktop")
              }
            >
              <option value="desktop">On a desktop or laptop</option>
              <option value="server">On a server</option>
            </Select>
          )}
        </Field>
        <Command
          command={mount[kind]}
          name="Line"
          note={
            kind === "desktop"
              ? `While ${name} is away, programs wait for several minutes and then get an error. A file that is being saved can be incomplete then.`
              : `While ${name} is away, programs wait.`
          }
        >
          Add this line to /etc/fstab:
        </Command>
        <Command command={mount.afterwards}>Then use the line:</Command>
      </div>
    </SectionCard>
  );
}
