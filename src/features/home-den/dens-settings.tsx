import { HouseIcon, PlusIcon, ServerIcon } from "lucide-react";
import { useState } from "react";
import { Link } from "wouter";
import type { ListedConnection } from "@/core/connection-list.ts";
import { ConnectionState } from "@/features/connections/parts.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/web/components/ui/dialog.tsx";
import { useDen } from "@/web/live.ts";
import { useCloseOnBack } from "@/web/navigation.ts";
import { connectionPath, machinePath } from "@/web/paths.ts";

const setupPath = (id: string) => `${machinePath(id, "system")}#home-den`;

/** Only the other den has a connection to test. */
export function DensSettings({ other }: { other?: ListedConnection }) {
  const dens = useDen("dens");
  if (!dens) return null;
  const main = dens.role === "main";
  const peer = main ? dens.home : dens.main;
  const current = (
    <ListRow
      icon={
        <HouseIcon
          aria-hidden
          className="size-5 shrink-0 text-muted-foreground"
        />
      }
      title={main ? "Main den" : "Home den"}
      detail={location.host}
      trailing={
        <span className="text-sm font-medium text-primary">This den</span>
      }
    />
  );
  const remote = other && peer && (
    <ListRow
      href={connectionPath(other.id)}
      icon={
        <HouseIcon
          aria-hidden
          className="size-5 shrink-0 text-muted-foreground"
        />
      }
      title={other.name}
      detail={new URL(peer.url).host}
      trailing={<ConnectionState connection={other} />}
    />
  );
  return (
    <SectionCard
      title="Dens"
      padded={false}
      action={
        main &&
        (dens.home ? (
          <Link
            href={setupPath(dens.home.machineId)}
            className={buttonVariants({ size: "sm", variant: "outline" })}
          >
            Manage home den
          </Link>
        ) : (
          <ChooseMachine ownMachine={dens.ownMachine} />
        ))
      }
    >
      <List>
        {main ? current : remote}
        {main ? remote : current}
      </List>
    </SectionCard>
  );
}

function ChooseMachine({ ownMachine }: { ownMachine?: string }) {
  const [open, setOpen] = useState(false);
  useCloseOnBack(open, () => setOpen(false));
  const options = useDen("machines")?.filter(
    ({ online, id, capabilities }) =>
      online && id !== ownMachine && capabilities.includes("apps"),
  );
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger render={<Button size="sm" variant="outline" />}>
        <PlusIcon /> Add home den
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add home den</DialogTitle>
          <DialogDescription>
            {options?.length
              ? "Choose a machine, then confirm setup on its System tab."
              : "Bring another machine that can run apps online to add a home den."}
          </DialogDescription>
        </DialogHeader>
        <List>
          {options?.map(({ id, name }) => (
            <ListRow
              key={id}
              icon={
                <ServerIcon
                  aria-hidden
                  className="size-5 shrink-0 text-muted-foreground"
                />
              }
              title={name}
              href={setupPath(id)}
            />
          ))}
        </List>
      </DialogContent>
    </Dialog>
  );
}
