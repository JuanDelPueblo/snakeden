import { type SubmitEvent, useState } from "react";
import { useParams } from "wouter";
import type { Vm } from "@/core/types.ts";
import { gigabytes } from "@/config/disk-size.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { FormProblem, SwitchField } from "@/web/components/form.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { vmPath } from "@/web/paths.ts";
import { useChangeForm } from "@/web/use-change-form.ts";
import { useLoaded } from "@/web/use-loaded.ts";
import { diskField, Sizes } from "./sizes.tsx";
import type { VmSettings } from "./vm-options.ts";

export default function VmSettingsScreen() {
  const { machine, name } = useParams<{ machine: string; name: string }>();
  const id = `${machine}/${name}`;
  const vms = useDen("vms");
  const vm = vms?.find((one) => one.id === id);
  if (vms && !vm) {
    return (
      <NotFoundScreen
        title="VM not found"
        back={{ href: "/vms", label: "Go to VMs" }}
      />
    );
  }
  return (
    <>
      <PageHeader
        title={vm ? `${vm.name} settings` : "Settings"}
        back={{ href: vmPath(id), label: vm?.name ?? "VM" }}
      />
      <div className="max-w-2xl">
        {vm ? <Settings key={id} vm={vm} /> : <CardSkeleton cards={1} />}
      </div>
    </>
  );
}

function Settings({ vm }: { vm: Vm }) {
  const { value, problem, again } = useLoaded<VmSettings>(
    `/api/vms/settings?${new URLSearchParams({ id: vm.id })}`,
  );
  if (problem) {
    return (
      <ProblemNote
        title="Couldn't load the settings"
        action={
          <Button size="sm" variant="outline" onClick={again}>
            Try again
          </Button>
        }
      >
        {problem}
      </ProblemNote>
    );
  }
  return value ? <Form vm={vm} now={value} /> : <CardSkeleton cards={1} />;
}

function Form({ vm: { id, name, state }, now }: { vm: Vm; now: VmSettings }) {
  const [cpus, setCpus] = useState(String(now.cpus));
  const [memory, setMemory] = useState(String(now.memory));
  const nowSize = now.diskBytes && gigabytes(now.diskBytes);
  const [size, setSize] = useState(String(nowSize ?? ""));
  const [autostart, setAutostart] = useState(now.autostart);
  const [hasIso, setHasIso] = useState(now.iso !== undefined);
  // What machine.toml doesn't say, it can't change here either.
  const canGrow = now.canGrow && nowSize !== undefined;
  const isOtherSize = canGrow && Number(size) !== nowSize;
  const needsRestart =
    Number(cpus) !== now.cpus ||
    Number(memory) !== now.memory ||
    isOtherSize ||
    hasIso !== (now.iso !== undefined);
  const isTouched = needsRestart || autostart !== now.autostart;
  const { submit, problem, operation, isBusy } = useChangeForm(
    isTouched,
    vmPath(id),
  );

  const save = () =>
    submit("/api/vms/settings", {
      ...{ id, autostart, cpus: Number(cpus), memory: Number(memory) },
      // The number on the page can be a rounded one.
      ...(isOtherSize && { size: Number(size) }),
      ...(now.iso && !hasIso && { withoutIso: true }),
    });
  function ask(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    // A disk with 34.4 GB may stay as it is, although nobody could write that number.
    const wrong = [...event.currentTarget.elements].find(
      (one): one is HTMLInputElement =>
        one instanceof HTMLInputElement &&
        !one.validity.valid &&
        (one.name !== diskField || isOtherSize),
    );
    if (wrong) return void wrong.reportValidity();
    if (!needsRestart || state !== "running") return void save();
    confirm({
      title: `Restart ${name} to change it?`,
      action: "Restart VM",
      run: save,
    });
  }

  return (
    <form noValidate onSubmit={ask} className="flex flex-col gap-4">
      <Card className="flex flex-col gap-5 p-4">
        <Sizes
          {...{ cpus, memory, setCpus, setMemory, setSize }}
          {...(canGrow && { size })}
          // The next whole number, which the arrows of the field also go to.
          minSize={Math.ceil(nowSize ?? 1)}
        />
        {canGrow && (
          <p className="-mt-3 text-muted-foreground">
            A disk can grow, but not get smaller.
          </p>
        )}
        <SwitchField
          label="Start with the machine"
          checked={autostart}
          onChange={setAutostart}
        />
        {now.iso && (
          <SwitchField
            label="Keep the ISO file in it"
            hint={now.iso.split("/").at(-1)}
            checked={hasIso}
            onChange={setHasIso}
          />
        )}
      </Card>
      <FormProblem problem={problem} />
      {operation && (
        <Card className="p-4">
          <OperationProgress operation={operation} />
        </Card>
      )}
      <Button
        type="submit"
        className="self-start max-sm:w-full"
        disabled={isBusy || !isTouched}
        focusableWhenDisabled
      >
        {isBusy && <Spinner />}
        Save settings
      </Button>
    </form>
  );
}
