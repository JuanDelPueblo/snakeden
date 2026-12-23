import { DiscIcon, MonitorIcon } from "lucide-react";
import { type SubmitEvent, useState } from "react";
import { useSearchParams } from "wouter";
import {
  Field,
  FormProblem,
  OptionCard,
  Select,
  SwitchField,
} from "@/web/components/form.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { Textarea } from "@/web/components/ui/textarea.tsx";
import { formatBytes } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { useChangeForm } from "@/web/use-change-form.ts";
import { useLoaded } from "@/web/use-loaded.ts";
import { Sizes } from "./sizes.tsx";
import type { VmOptions } from "./vm-options.ts";

const back = { href: "/vms", label: "VMs" };

export default function AddVmScreen() {
  const [search, setSearch] = useSearchParams();
  const all = useDen("machines");
  const machines = all?.filter(({ canChange }) => canChange) ?? [];
  const id = search.get("machine") ?? machines[0]?.id;
  const machine = machines.find((one) => one.id === id);
  if (all && !machine) {
    return (
      <NotFoundScreen
        title="No machine for VMs"
        back={{ href: "/vms", label: "Go to VMs" }}
      />
    );
  }
  return (
    <>
      <PageHeader
        title={
          machine && machines.length === 1
            ? `Add a VM to ${machine.name}`
            : "Add a VM"
        }
        back={back}
      />
      <div className="flex max-w-2xl flex-col gap-4">
        {machine && machines.length > 1 && (
          <Card className="p-4">
            <Field label="Machine">
              {(props) => (
                <Select
                  {...props}
                  value={machine.id}
                  onChange={(machine) =>
                    setSearch({ machine }, { replace: true })
                  }
                >
                  {machines.map(({ id, name }) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </Card>
        )}
        {machine && <Options key={machine.id} machineId={machine.id} />}
      </div>
    </>
  );
}

function Options({ machineId }: { machineId: string }) {
  const { value, problem, again } = useLoaded<VmOptions>(
    `/api/vms/options?${new URLSearchParams({ machine: machineId })}`,
  );
  if (problem) {
    return (
      <ProblemNote
        title="Couldn't load this page"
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
  if (!value) return <CardSkeleton cards={2} />;
  if (value.problem) return <ProblemNote>{value.problem}</ProblemNote>;
  return <NewVm machineId={machineId} options={value} />;
}

type Kind = "image" | "iso";

function NewVm({
  machineId,
  options: { images, isos, pools },
}: {
  machineId: string;
  options: VmOptions;
}) {
  const [kind, setKind] = useState<Kind>("image");
  const [image, setImage] = useState(images[0]?.id ?? "");
  const [iso, setIso] = useState(isos[0]?.path ?? "");
  const [name, setName] = useState("");
  const [login, setLogin] = useState("");
  const [key, setKey] = useState("");
  const [cpus, setCpus] = useState("2");
  const [memory, setMemory] = useState("4");
  const [size, setSize] = useState("32");
  const [pool, setPool] = useState(pools[0]?.name ?? "");
  const [autostart, setAutostart] = useState(true);
  const { submit, problem, operation, isBusy } = useChangeForm(
    name !== "" || login !== "" || key !== "",
    back.href,
  );
  // A key has a space in it, and a user name doesn't.
  const isUserName = /^[\w-]+$/.test(key.trim());
  const free = pools.find((one) => one.name === pool)?.freeBytes ?? 0;

  function save(event: SubmitEvent) {
    event.preventDefault();
    void submit("/api/vms/add", {
      ...{ machine: machineId, name: name.trim(), pool, autostart },
      ...{ cpus: Number(cpus), memory: Number(memory), size: Number(size) },
      ...(kind === "iso"
        ? { iso }
        : {
            ...{ image, login: login.trim() },
            ...(isUserName ? { github: key.trim() } : { keys: key }),
          }),
    });
  }

  return (
    <form onSubmit={save} className="flex flex-col gap-4">
      <SectionCard title="What should it start with?">
        <div
          role="radiogroup"
          aria-label="What should it start with?"
          className="grid gap-2 @lg:grid-cols-2"
        >
          <OptionCard
            {...{ group: "kind", value: "image", chosen: kind }}
            {...{ icon: MonitorIcon, title: "A ready system" }}
            detail="Runs after a few minutes"
            onChoose={setKind}
          />
          <OptionCard
            {...{ group: "kind", value: "iso", chosen: kind }}
            {...{ icon: DiscIcon, title: "An ISO file" }}
            detail={
              isos.length > 0 ? "You install it yourself" : "No pool has one"
            }
            disabled={isos.length === 0}
            onChoose={setKind}
          />
        </div>
      </SectionCard>

      <Card className="flex flex-col gap-5 p-4">
        {kind === "image" ? (
          <Field label="System">
            {(props) => (
              <Select {...props} value={image} onChange={setImage}>
                {images.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        ) : (
          <Field
            label="ISO file"
            hint="Its installer has to work as text. SnakeDen can't show one that needs a picture."
          >
            {(props) => (
              <Select {...props} value={iso} onChange={setIso}>
                {isos.map(({ path, bytes }) => (
                  <option key={path} value={path}>
                    {path.replace(/^\/mnt\//, "")}, {formatBytes(bytes)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
        <Field label="Name" hint="Small letters, digits and dashes">
          {(props) => (
            <Input
              {...props}
              value={name}
              required
              pattern="[a-z0-9]+(-[a-z0-9]+)*"
              maxLength={40}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={({ target }) => setName(target.value)}
            />
          )}
        </Field>
        {kind === "image" && (
          <>
            <Field label="Your user name on it">
              {(props) => (
                <Input
                  {...props}
                  value={login}
                  required
                  pattern="[a-z_][a-z0-9_\-]*"
                  maxLength={32}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={({ target }) => setLogin(target.value)}
                />
              )}
            </Field>
            <Field
              label="SSH key"
              hint="Paste your public key, or write your user name on GitHub."
            >
              {(props) => (
                <Textarea
                  {...props}
                  value={key}
                  required
                  rows={3}
                  spellCheck={false}
                  autoComplete="off"
                  autoCapitalize="none"
                  className="max-h-40 font-mono text-[0.8125rem]! [overflow-wrap:anywhere]"
                  onChange={({ target }) => setKey(target.value)}
                />
              )}
            </Field>
          </>
        )}
      </Card>

      <Card className="flex flex-col gap-5 p-4">
        <Sizes
          {...{ cpus, memory, size, setCpus, setMemory, setSize }}
          minSize={
            kind === "image"
              ? (images.find(({ id }) => id === image)?.minSize ?? 1)
              : 1
          }
        />
        <Field label="Pool" hint={`${formatBytes(free)} free`}>
          {(props) => (
            <Select {...props} value={pool} onChange={setPool}>
              {pools.map(({ name }) => (
                <option key={name}>{name}</option>
              ))}
            </Select>
          )}
        </Field>
        <SwitchField
          label="Start with the machine"
          checked={autostart}
          onChange={setAutostart}
        />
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
        disabled={isBusy || pool === ""}
        focusableWhenDisabled
      >
        {isBusy && <Spinner />}
        Add VM
      </Button>
    </form>
  );
}
