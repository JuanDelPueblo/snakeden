import { useState } from "react";
import { useSearchParams } from "wouter";
import { confirm } from "@/web/components/confirm.tsx";
import { Fact, Facts } from "@/web/components/facts.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatRecoveryTime } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { backupSelectionPath, backupsPath, vmPath } from "@/web/paths.ts";
import { ChangePanel, type StartChange } from "./change-panel.tsx";
import type { VmRecovery } from "./vm-copy-api.ts";

export default function VmCopyScreen() {
  const [query] = useSearchParams();
  const id = query.get("id") ?? "";
  const vm = useDen("vms")?.find((one) => one.id === id);
  const name = vm?.name ?? id.split("/")[1];
  const back =
    query.get("from") === "vm" && name
      ? { href: vmPath(id), label: name }
      : { href: backupsPath, label: "Backups" };
  return (
    <>
      <PageHeader
        title={name ? `Disk copies of ${name}` : "VM disk copies"}
        back={back}
      />
      <ChangePanel<VmRecovery>
        key={id}
        path="/api/backups/vm-copies"
        query={{ id }}
        target={id}
        kind="vm"
      >
        {(plan, start) => <Disks id={id} plan={plan} start={start} />}
      </ChangePanel>
    </>
  );
}

function Disks({
  id,
  plan,
  start,
}: {
  id: string;
  plan: VmRecovery;
  start: StartChange;
}) {
  const [machine, slug] = id.split("/");
  const { revision, name, disk, to, next, previous, hasDisk, copies, problem } =
    plan;
  const [selected, setSelected] = useState(copies[0]?.guid);
  const copy = copies.find((one) => one.guid === selected);
  const selection = (
    <TextLink href={backupSelectionPath(machine!)}>
      Choose folders and VMs
    </TextLink>
  );

  function restore() {
    if (!next || !copy) return;
    confirm({
      title: `Restore ${name} to a new disk?`,
      action: "Restore to new disk",
      description: hasDisk
        ? "A running VM will restart. You can switch back to the current disk."
        : "The current disk is missing. You won't be able to switch back until it's available again.",
      details: (
        <>
          <Facts>
            <Fact name="Copy from">{formatRecoveryTime(copy.at)}</Fact>
            <Fact name="Current disk">{disk}</Fact>
            <Fact name="New disk">{next.disk}</Fact>
            <Fact name="Future copies">
              {next.to}/{slug}
            </Fact>
          </Facts>
          {previous && (
            <p>
              To return to {previous.disk} after this restore, you'll need to
              edit the settings in Git. The disk won't be deleted.
            </p>
          )}
        </>
      ),
      run: () =>
        start({
          id,
          action: "restore",
          revision,
          disk: next.disk,
          to: next.to,
          snapshot: copy.name,
          guid: copy.guid,
        }),
    });
  }

  function switchBack() {
    if (!previous?.available) return;
    confirm({
      title: `Switch ${name} back to the previous disk?`,
      action: "Switch back",
      description:
        "SnakeDen will restart the VM if it's running. Changes on the current disk won't transfer to the previous disk. Both disks will be kept.",
      details: (
        <Facts>
          <Fact name="Current disk">{disk}</Fact>
          <Fact name="Switch back to">{previous.disk}</Fact>
        </Facts>
      ),
      run: () =>
        start({ id, action: "rollback", revision, disk: previous.disk }),
    });
  }

  return (
    <>
      <SectionCard title="Current disk">
        <Facts>
          <Fact name="Machine">{plan.machine}</Fact>
          <Fact name="Disk">{disk}</Fact>
          {to && (
            <Fact name="Copies in">
              {to}/{slug}
            </Fact>
          )}
        </Facts>
        {!hasDisk && (
          <ProblemNote className="mt-3">
            Current disk missing. Check its pool before starting the VM.
          </ProblemNote>
        )}
      </SectionCard>
      {previous && (
        <SectionCard
          title="Previous disk"
          description={
            <span className="[overflow-wrap:anywhere]">{previous.disk}</span>
          }
        >
          {previous.available ? (
            <Button className="mt-1" variant="outline" onClick={switchBack}>
              Switch back
            </Button>
          ) : (
            <ProblemNote>
              Previous disk missing. Check its pool before switching back.
            </ProblemNote>
          )}
        </SectionCard>
      )}
      <SectionCard title="Saved copies">
        {problem ? (
          <ProblemNote>{problem}</ProblemNote>
        ) : !to ? (
          <p>
            Disk backups are off. To restore an earlier copy, select the same
            backup pool again. {selection}
          </p>
        ) : !next || !copies.length ? (
          <p>
            No copies of the current disk yet. Check again after the next
            scheduled backup. {selection}
          </p>
        ) : (
          <>
            <fieldset className="min-w-0">
              <legend className="pb-2 text-muted-foreground">
                Choose a copy to restore to a new disk.
              </legend>
              <div className="divide-y divide-border/70">
                {copies.map((one, index) => (
                  <label
                    key={one.guid}
                    className="flex min-h-12 cursor-pointer items-center gap-3 py-2"
                  >
                    <input
                      type="radio"
                      name="copy"
                      className="size-4 shrink-0 accent-primary"
                      checked={selected === one.guid}
                      onChange={() => setSelected(one.guid)}
                    />
                    <span className="flex grow flex-wrap justify-between gap-x-3 gap-y-1">
                      <span className="font-medium">
                        {formatRecoveryTime(one.at)}
                      </span>
                      <span className="text-muted-foreground">
                        {index === 0 && "Latest, "}
                        <RelativeTime at={one.at} />
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="mt-3 flex flex-wrap items-end justify-between gap-3 border-t pt-4">
              <Facts>
                <Fact name="New disk">{next.disk}</Fact>
              </Facts>
              <Button onClick={restore} disabled={!copy}>
                Restore to new disk
              </Button>
            </div>
          </>
        )}
      </SectionCard>
    </>
  );
}
