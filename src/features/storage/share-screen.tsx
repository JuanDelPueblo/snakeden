import { LaptopIcon, PlusIcon, ServerIcon, Trash2Icon } from "lucide-react";
import { type SubmitEvent, useId, useState } from "react";
import { useSearchParams } from "wouter";
import type { NewShare } from "@/config/change-machine.ts";
import type { Machine } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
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
import { useDen } from "@/web/live.ts";
import { leaveTo } from "@/web/navigation.ts";
import {
  changeSharePath,
  machinePath,
  storagePath,
  shareAnchor,
} from "@/web/paths.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { useChangeForm } from "@/web/use-change-form.ts";
import { useLoaded } from "@/web/use-loaded.ts";
import type { ShareOptions } from "./share-options.ts";
import { MountCard } from "./mount-card.tsx";
import { shareName } from "./words.ts";

const sharesPath = (id: string) => machinePath(id, "storage");

/** Adds a share, or changes the one in the address. */
export default function ShareScreen() {
  const [search] = useSearchParams();
  const id = search.get("share") ?? undefined;
  const shares = useDen("shares");
  const machines = useDen("machines");
  const share = shares?.find((one) => one.id === id);
  const machine = machines?.find(
    (one) => one.id === (share?.machineId ?? search.get("machine")),
  );
  const isKnown = machines && (id === undefined || shares);
  if (isKnown && (!machine?.canChange || (id && !share))) {
    return (
      <NotFoundScreen
        title="Share not found"
        back={{ href: "/storage", label: "Go to Storage" }}
      />
    );
  }
  return (
    <>
      <PageHeader
        title={share ? `${shareName(share)} settings` : "Share a folder"}
        back={{
          href: machine ? sharesPath(machine.id) : "/storage",
          label: "Storage",
        }}
      />
      <div className="max-w-2xl">
        {machine && isKnown ? (
          <Options key={id ?? machine.id} machine={machine} id={id} />
        ) : (
          <CardSkeleton cards={2} />
        )}
      </div>
    </>
  );
}

function Options({ machine, id }: { machine: Machine; id?: string }) {
  const { value, problem, again } = useLoaded<ShareOptions>(
    `/api/shares/options?${new URLSearchParams(id ? { share: id } : { machine: machine.id })}`,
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
  return value ? (
    <Form machine={machine} id={id} options={value} />
  ) : (
    <CardSkeleton cards={2} />
  );
}

type Person = {
  name: string;
  isIn: boolean;
  canWrite: boolean;
  hasPassword: boolean;
  /** Undefined while nobody changes it. */
  password?: string;
};

function Form({
  machine,
  id,
  options: { folders, isCut, address, people: known, share },
}: {
  machine: Machine;
  id?: string;
  options: ShareOptions;
}) {
  const now = share as Partial<Extract<NewShare, { kind: "smb" }>> &
    Partial<Omit<Extract<NewShare, { kind: "nfs" }>, "kind">>;
  const [kind, setKind] = useState<NewShare["kind"]>(share?.kind ?? "smb");
  const [name, setName] = useState(now?.name ?? "");
  const [path, setPath] = useState(share?.path ?? "");
  const [clients, setClients] = useState(now?.clients?.join(", ") ?? "");
  const [user, setUser] = useState(now?.user ?? known[0]?.name ?? "");
  const [isWritable, setIsWritable] = useState(now?.isWritable ?? true);
  // Whoever comes to those who can only read shouldn't get more than they have.
  const canWriteFirst = !now?.users?.some((one) => !now.writers?.includes(one));
  const [people, setPeople] = useState<Person[]>(() =>
    known.map((one) => ({
      ...one,
      isIn: now?.users?.includes(one.name) ?? false,
      canWrite: now?.users?.includes(one.name)
        ? now.writers!.includes(one.name)
        : canWriteFirst,
    })),
  );
  const [isTouched, setIsTouched] = useState(false);
  const back = sharesPath(machine.id);
  const [next, setNext] = useState(
    id ? storagePath(machine.id, shareAnchor(id)) : back,
  );
  const trimmed = path.trim().replace(/\/+$/, "");
  const { submit, problem, operation, isBusy } = useChangeForm(
    isTouched,
    back,
    next,
  );
  const list = useId();
  const isNew =
    /^\/mnt\/[^/]+\/./.test(trimmed) &&
    trimmed !== share?.path &&
    !isCut &&
    !folders.includes(trimmed);
  const isOpen = people.some(({ isIn }) => isIn);

  function save(event: SubmitEvent) {
    event.preventDefault();
    if (kind === "nfs" && !share) {
      // The page of a new one says how to open the folder. Somebody can write on in the form meanwhile.
      const id = ["export", trimmed, ...clientsIn(clients)].join(" ");
      setNext(changeSharePath(`${machine.id}/${id}`));
    }
    void submit("/api/shares/save", {
      ...{ machine: machine.id, id, kind, path: trimmed },
      ...(kind === "smb"
        ? {
            name: name.trim(),
            users: people.flatMap(({ isIn, name }) => (isIn ? [name] : [])),
            writers: people.flatMap(({ isIn, canWrite, name }) =>
              isIn && canWrite ? [name] : [],
            ),
            passwords: people.flatMap(({ isIn, name, password }) =>
              isIn && password ? [{ name, password }] : [],
            ),
          }
        : { clients: clientsIn(clients), user: user.trim(), isWritable }),
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <form
        onSubmit={save}
        onChange={() => setIsTouched(true)}
        className="flex flex-col gap-4"
      >
        {!share && (
          <SectionCard title="Protocol">
            <div
              role="radiogroup"
              aria-label="Protocol"
              className="grid gap-2 @lg:grid-cols-2"
            >
              <OptionCard
                {...{ group: "kind", value: "smb", chosen: kind }}
                {...{ icon: LaptopIcon, title: "SMB" }}
                detail="For Windows, Mac, Linux and phones, with a name and password"
                onChoose={setKind}
              />
              <OptionCard
                {...{ group: "kind", value: "nfs", chosen: kind }}
                {...{ icon: ServerIcon, title: "NFS" }}
                detail="For Linux computers and servers, by address, without a password"
                onChoose={setKind}
              />
            </div>
          </SectionCard>
        )}

        <Card className="flex flex-col gap-5 p-4">
          {kind === "smb" && (
            <Field label="Name">
              {(props) => (
                <Input
                  {...props}
                  value={name}
                  required
                  maxLength={60}
                  autoComplete="off"
                  onChange={({ target }) => setName(target.value)}
                />
              )}
            </Field>
          )}
          <Field
            label="Folder"
            hint={
              isNew
                ? "The machine makes this new folder."
                : "Choose one, or write a new one, such as /mnt/tank/photos."
            }
          >
            {(props) => (
              <>
                <Input
                  {...props}
                  list={list}
                  value={path}
                  required
                  pattern="/mnt/[^\/]+/.+"
                  title="A folder on a pool, such as /mnt/tank/photos"
                  maxLength={300}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={({ target }) => setPath(target.value)}
                />
                <datalist id={list}>
                  {folders
                    .filter((one) => one.split("/").length > 3)
                    .map((one) => (
                      <option key={one} value={one} />
                    ))}
                </datalist>
              </>
            )}
          </Field>
          {kind === "nfs" && (
            <>
              <Field
                label="Addresses"
                hint="Such as 192.0.2.20, 192.0.2.21, or 192.0.2.0/24 for a whole network. Tailscale addresses work too. Anyone with one of these addresses can open the folder."
              >
                {(props) => (
                  <Input
                    {...props}
                    value={clients}
                    required
                    autoComplete="off"
                    spellCheck={false}
                    onChange={({ target }) => setClients(target.value)}
                  />
                )}
              </Field>
              <Field
                label="Files belong to"
                hint="Everything saved over NFS belongs to this user."
              >
                {(props) => (
                  <Input
                    {...props}
                    value={user}
                    required
                    pattern="[a-z_][a-z0-9_\-]*"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={({ target }) => setUser(target.value)}
                  />
                )}
              </Field>
              <SwitchField
                label="Allow changes"
                checked={isWritable}
                onChange={(next) => {
                  setIsWritable(next);
                  setIsTouched(true);
                }}
              />
            </>
          )}
        </Card>

        {kind === "smb" && (
          <People
            people={people}
            canWriteFirst={canWriteFirst}
            onChange={setPeople}
          />
        )}

        <FormProblem problem={problem} />
        {operation && (
          <Card className="p-4">
            <OperationProgress operation={operation} />
          </Card>
        )}
        <div className="flex flex-wrap justify-between gap-3">
          <Button
            type="submit"
            className="max-sm:grow"
            disabled={isBusy || (kind === "smb" && !isOpen)}
            focusableWhenDisabled
          >
            {isBusy && <Spinner />}
            {share ? "Save share" : "Share folder"}
          </Button>
          {share && id && (
            <Button
              type="button"
              variant="outline"
              className="max-sm:grow"
              disabled={isBusy}
              focusableWhenDisabled
              onClick={() =>
                confirm({
                  title: `Remove the share ${now?.name ?? share.path}?`,
                  description: "Its files stay.",
                  action: "Remove share",
                  destructive: true,
                  async run() {
                    await send("/api/shares/remove", { id });
                    setIsTouched(false);
                    setTimeout(() => leaveTo(back));
                  },
                })
              }
            >
              <Trash2Icon />
              Remove share
            </Button>
          )}
        </div>
      </form>
      {share?.kind === "nfs" && (
        <MountCard
          {...{ machine, address, path: share.path, clients: share.clients }}
        />
      )}
    </div>
  );
}

const clientsIn = (text: string) => [
  ...new Set(text.split(/[\s,]+/).filter(Boolean)),
];

function People({
  people,
  canWriteFirst,
  onChange,
}: {
  people: Person[];
  canWriteFirst: boolean;
  onChange: (people: Person[]) => void;
}) {
  const [name, setName] = useState("");
  const wanted = name.trim();
  const isGood =
    /^[a-z_][a-z0-9_-]{0,31}$/.test(wanted) &&
    !people.some((one) => one.name === wanted);
  const change = (person: Person, more: Partial<Person>) =>
    onChange(
      people.map((one) => (one === person ? { ...person, ...more } : one)),
    );
  function add() {
    if (!isGood) return;
    const person = { name: wanted, isIn: true, canWrite: canWriteFirst };
    onChange([...people, { ...person, hasPassword: false, password: "" }]);
    setName("");
  }

  return (
    <SectionCard title="Who can open it?">
      <div className="flex flex-col gap-4">
        {people.length > 0 && (
          <ul className="flex flex-col gap-3">
            {people.map((person) => (
              <PersonRow
                key={person.name}
                person={person}
                onChange={(more) => change(person, more)}
              />
            ))}
          </ul>
        )}
        <Field
          label="Another person"
          hint="A user name in small letters, such as sam"
        >
          {(props) => (
            <div className="flex gap-2">
              <Input
                {...props}
                value={name}
                maxLength={32}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={({ target }) => setName(target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter") return;
                  // Not the whole form.
                  event.preventDefault();
                  add();
                }}
              />
              <Button
                type="button"
                variant="outline"
                disabled={!isGood}
                focusableWhenDisabled
                onClick={add}
              >
                <PlusIcon />
                Add person
              </Button>
            </div>
          )}
        </Field>
      </div>
    </SectionCard>
  );
}

function PersonRow({
  person: { name, isIn, canWrite, hasPassword, password },
  onChange,
}: {
  person: Person;
  onChange: (more: Partial<Person>) => void;
}) {
  const isAsked = isIn && (!hasPassword || password !== undefined);
  return (
    <li className="flex flex-col gap-2">
      <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1 pointer-coarse:min-h-11">
        <label className="flex min-w-0 grow cursor-pointer items-center gap-2.5 self-stretch">
          <input
            type="checkbox"
            checked={isIn}
            className="size-4 shrink-0 accent-primary"
            onChange={({ target }) => onChange({ isIn: target.checked })}
          />
          <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
        </label>
        {isIn && (
          <Select
            aria-label={`Rights of ${name}`}
            value={canWrite ? "write" : "read"}
            onChange={(value) => onChange({ canWrite: value === "write" })}
          >
            <option value="write">Can change files</option>
            <option value="read">Can only read</option>
          </Select>
        )}
        {isIn && hasPassword && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            // Below the name on a phone.
            className="max-sm:ml-4 sm:w-32"
            aria-label={
              password === undefined
                ? `Change password of ${name}`
                : `Keep password of ${name}`
            }
            onClick={() =>
              onChange({ password: password === undefined ? "" : undefined })
            }
          >
            {password === undefined ? "Change password" : "Keep password"}
          </Button>
        )}
      </div>
      {isAsked && (
        <div className="pl-6.5">
          <Field
            label={`${hasPassword ? "New password" : "Password"} for ${name}`}
          >
            {(props) => (
              <Input
                {...props}
                type="password"
                value={password ?? ""}
                required
                maxLength={127}
                autoComplete="new-password"
                onChange={({ target }) => onChange({ password: target.value })}
              />
            )}
          </Field>
        </div>
      )}
    </li>
  );
}
