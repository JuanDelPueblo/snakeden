import { cn } from "cn";
import { HouseWifiIcon } from "lucide-react";
import type { HomeDenState, Machine } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { useResult } from "@/web/components/recent-changes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { Switch } from "@/web/components/ui/switch.tsx";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { appPath } from "@/web/paths.ts";

/**
 * A second den on this machine, for the time when the main one is away. A page of the home den doesn't
 * show it, and neither does the machine that the main den runs on.
 */
export function HomeDenCard({ machine }: { machine: Machine }) {
  const dens = useDen("dens");
  const appId = `${machine.id}/home-den`;
  const running = useRunningOperation(appId);
  const result = useResult(appId);
  if (dens?.role !== "main") return null;
  const { home, ownMachine } = dens;
  const isElsewhere = home && home.machineId !== machine.id;
  if (isElsewhere || ownMachine === machine.id) return null;
  if (!home && !running && !machine.capabilities.includes("apps")) return null;
  const operation = running ?? result;
  const isBusy = running !== undefined;

  return (
    <SectionCard title="Home den">
      <div className="flex flex-col gap-4">
        {home && !isBusy ? (
          <Existing home={home} machine={machine} />
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
            <p className="min-w-0 grow basis-60 text-muted-foreground">
              Runs here next to the main den, and works at home when the main
              den or the internet is down.
            </p>
            {!home && <AddButton machine={machine} disabled={isBusy} />}
          </div>
        )}
        {operation && (
          <div className="border-t pt-4">
            <OperationProgress operation={operation} />
          </div>
        )}
      </div>
    </SectionCard>
  );
}

function AddButton({
  machine: { id, name, online },
  disabled = false,
}: {
  machine: Machine;
  disabled?: boolean;
}) {
  return (
    <Button
      variant="outline"
      disabled={disabled || online === false}
      focusableWhenDisabled
      onClick={() =>
        confirm({
          title: `Add a home den on ${name}?`,
          description:
            "It becomes an app on this machine. All machines but the one with the main den will also listen to it, and the same password opens it.",
          action: "Add home den",
          run: () => send("/api/home-den/add", { machine: id }),
        })
      }
    >
      <HouseWifiIcon />
      Add home den
    </Button>
  );
}

function Existing({ home, machine }: { home: HomeDenState; machine: Machine }) {
  const { url, connected, isFound, addAgain } = home;
  const { host } = new URL(url);
  const machines = useDen("machines") ?? [];
  const use = useAction("/api/home-den/machines");
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 grow basis-60">
          <p className="font-medium [overflow-wrap:anywhere]">{host}</p>
          <p className="text-muted-foreground">
            {connected ? "Connected to this den" : "Not connected to this den"}.
            It's the app{" "}
            <TextLink href={appPath(home.appId)}>Home den</TextLink>.
          </p>
        </div>
        <a href={url} className={cn(buttonVariants({ variant: "outline" }))}>
          Open home den
        </a>
      </div>
      {addAgain && (
        <ProblemNote
          title={
            addAgain === "unanswered"
              ? "It hasn't answered yet"
              : "It has to be added again"
          }
        >
          <span className="mb-3 block">
            {addAgain === "unanswered"
              ? "If it stays that way, add it again. That goes on where it stopped."
              : "The password or the session key of this den has changed, so the home den is closed. Adding it again gives it the new one."}
          </span>
          <AddButton machine={machine} />
        </ProblemNote>
      )}
      {isFound === false && (
        <ProblemNote title={`Nobody finds ${host} yet`}>
          <span className="block">
            Where you manage your domain, add an A record for this name with the
            Tailscale address of {machine.name}.
          </span>
          <span className="block">
            In your router or Pi-hole, add the same name with the address that{" "}
            {machine.name} has at home.
          </span>
        </ProblemNote>
      )}
      <fieldset className="border-t pt-4">
        <legend className="sr-only">
          Machines that listen to the home den
        </legend>
        <p aria-hidden className="mb-2 font-medium">
          Machines that listen to it
        </p>
        <ul className="flex flex-col">
          {machines.map(({ id, name }) => (
            <li
              key={id}
              className="flex min-h-9 items-center justify-between gap-4 pointer-coarse:min-h-11"
            >
              <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
              <Switch
                aria-label={name}
                checked={home.machines.includes(id)}
                disabled={use.pending}
                onCheckedChange={(checked) => use.run({ id, use: checked })}
              />
            </li>
          ))}
        </ul>
      </fieldset>
      <Button
        variant="ghost"
        size="sm"
        className="-ml-[11px] self-start"
        onClick={() =>
          confirm({
            title: "Remove the home den?",
            description:
              "The machines stop listening to it, and its app and its files in Git go away. If somebody else had access to it, also change the password and the session key of this den.",
            action: "Remove home den",
            destructive: true,
            run: () => send("/api/home-den/remove"),
          })
        }
      >
        Remove home den
      </Button>
    </>
  );
}
