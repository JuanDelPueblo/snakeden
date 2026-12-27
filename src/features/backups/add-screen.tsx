import { CloudIcon, CopyIcon, HardDriveIcon, UsbIcon } from "lucide-react";
import { type SubmitEvent, useEffect, useState } from "react";
import { useSearchParams } from "wouter";
import { Problem } from "@/core/drivers.ts";
import type { MachineBackups, Operation } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { Field, OptionCard, Select } from "@/web/components/form.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { Textarea } from "@/web/components/ui/textarea.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { formatBytes } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { leaveTo, useLeaveQuestion } from "@/web/navigation.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { backupsPath, backupTargetPath } from "@/web/paths.ts";
import { type Kept, missingIn, newPassword, noteOf } from "./words.ts";

/** No other format that is offered has such a short one. */
const isExfat = (uuid: string) => /^[\dA-F]{4}-[\dA-F]{4}$/i.test(uuid);

type Kind = "cloud" | "folder" | "disk";

/** Sets up a place for backups. The first one also gets the password that opens all of them. */
export default function AddBackupScreen() {
  const [search] = useSearchParams();
  const id = search.get("machine") ?? "";
  const all = useDen("backups");
  const machine = useDen("machines")?.find((one) => one.id === id);
  const own = all?.find(({ machineId }) => machineId === id);
  if (all && !own) {
    return (
      <NotFoundScreen
        title="Machine not found"
        back={{ href: backupsPath, label: "Go to Backups" }}
      />
    );
  }
  const isFirst = own?.targets.length === 0;
  return (
    <>
      <PageHeader
        title={
          machine
            ? isFirst
              ? `Set up backups of ${machine.name}`
              : `Add a place for ${machine.name}`
            : "Set up backups"
        }
        back={{ href: backupsPath, label: "Backups" }}
      />
      <div className="max-w-2xl">
        {own && machine ? (
          <SetUp key={id} own={own} machine={machine.name} />
        ) : (
          <CardSkeleton cards={1} />
        )}
      </div>
    </>
  );
}

function SetUp({ own, machine }: { own: MachineBackups; machine: string }) {
  const { machineId, pools, disks, hasPassword } = own;
  const [kind, setKind] = useState<Kind>();
  const [name, setName] = useState("");
  const [time, setTime] = useState("03:00");
  const [rclone, setRclone] = useState("");
  const [folder, setFolder] = useState(`backups/${machineId}`);
  const [pool, setPool] = useState(pools.at(-1) ?? "");
  const [path, setPath] = useState(`backups/${machineId}`);
  const [uuid, setUuid] = useState(disks[0]?.uuid ?? "");
  const [days, setDays] = useState("30");
  const [password] = useState(newPassword);
  // Somebody else can have set it up while this page is open. Then the one of now would be wrong.
  const needsPassword = !hasPassword;
  const [repeated, setRepeated] = useState("");
  const [problem, setProblem] = useState<string>();
  const [pending, setPending] = useState(false);
  const [operationId, setOperationId] = useState<string>();
  const operation = useDen("operations")?.find(({ id }) => id === operationId);
  const isDone = operation?.status === "succeeded";
  const isRunning = operationId !== undefined && !hasEnded(operation);
  /** With both, a new disk can be filled even when this machine and its key are gone. */
  const kept: Kept = {
    ...(needsPassword && { password }),
    // Something else gets refused with a reason, so nobody has to save it before.
    ...(kind === "cloud" && /^\s*\[.+\]/m.test(rclone) && { signIn: rclone }),
  };
  const missing = missingIn(repeated, kept);
  const usualName = { cloud: "Google Drive", folder: pool, disk: "USB disk" };
  const shownName = name.trim() || (kind ? usualName[kind] : "");

  useLeaveQuestion(
    (rclone !== "" || repeated !== "") && !isDone && !isRunning,
    backupsPath,
    (leave) =>
      confirm({
        title: "Leave without setting this up?",
        action: "Leave page",
        run: async () => leave(),
      }),
  );
  useEffect(() => {
    if (isDone && operation) leaveTo(backupTargetPath(operation.target.id));
  }, [isDone, operation]);

  const ready =
    kind !== undefined &&
    shownName !== "" &&
    missing === undefined &&
    (kind === "cloud"
      ? rclone.trim() !== ""
      : kind === "folder"
        ? pool !== "" && path.trim() !== ""
        : uuid !== "");

  function choose(next: Kind) {
    setKind(next);
    // Neither says anything about the other kind.
    setProblem(undefined);
    if (!isRunning) setOperationId(undefined);
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!ready || pending || isRunning) return;
    setPending(true);
    setProblem(undefined);
    const [hour, minute] = time.split(":").map(Number);
    try {
      const { id } = await send<Operation>("/api/backups/targets", {
        ...{ machine: machineId, name: shownName, kind },
        ...(kind !== "disk" && { schedule: `${minute} ${hour} * * *` }),
        ...(kind === "cloud" && { rclone, path: folder }),
        ...(kind === "folder" && {
          path: `/mnt/${pool}/${path.replace(/^\/+|\/+$/g, "")}`,
        }),
        ...(kind === "disk" && { uuid, everyDays: Number(days) }),
        ...(needsPassword && { password }),
      });
      setOperationId(id);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <SectionCard title="Where should copies go?">
        <div
          role="radiogroup"
          aria-label="Where should copies go?"
          className="grid gap-2 @lg:grid-cols-3"
        >
          <OptionCard
            group="kind"
            {...{ icon: CloudIcon, title: "Google Drive", value: "cloud" }}
            detail="Use rclone in a terminal to sign in"
            chosen={kind}
            onChoose={choose}
          />
          <OptionCard
            group="kind"
            {...{ icon: HardDriveIcon, title: "Another pool", value: "folder" }}
            detail={
              pools.length > 0 ? "In this machine" : "This machine has none"
            }
            disabled={pools.length === 0}
            chosen={kind}
            onChoose={choose}
          />
          <OptionCard
            group="kind"
            {...{ icon: UsbIcon, title: "USB disk", value: "disk" }}
            detail="You plug it in from time to time"
            chosen={kind}
            onChoose={choose}
          />
        </div>
      </SectionCard>

      {kind && (
        <div className="flex flex-col gap-5 border-t pt-4">
          {kind === "cloud" && (
            <>
              <Field
                label="Sign-in from rclone"
                hint={
                  <>
                    On a computer with a browser, run <Code>rclone config</Code>{" "}
                    and sign in to your storage provider. Paste only its section
                    from <Code>rclone config show</Code>, including the name in
                    brackets.
                  </>
                }
              >
                {(props) => (
                  <Textarea
                    {...props}
                    value={rclone}
                    spellCheck={false}
                    autoComplete="off"
                    rows={5}
                    className="max-h-60 font-mono text-[0.8125rem]!"
                    placeholder={"[drive]\ntype = drive\ntoken = …"}
                    onChange={({ target }) => setRclone(target.value)}
                  />
                )}
              </Field>
              <Field label="Folder">
                {(props) => (
                  <Input
                    {...props}
                    value={folder}
                    required
                    onChange={({ target }) => setFolder(target.value)}
                  />
                )}
              </Field>
            </>
          )}
          {kind === "folder" && (
            <>
              {pools.length > 1 && (
                <Field
                  label="Pool"
                  hint="Take one that doesn't have the data itself."
                >
                  {(props) => (
                    <Select {...props} value={pool} onChange={setPool}>
                      {pools.map((one) => (
                        <option key={one}>{one}</option>
                      ))}
                    </Select>
                  )}
                </Field>
              )}
              <Field label={`Folder in ${pool}`}>
                {(props) => (
                  <Input
                    {...props}
                    value={path}
                    required
                    onChange={({ target }) => setPath(target.value)}
                  />
                )}
              </Field>
            </>
          )}
          {kind === "disk" &&
            (disks.length === 0 ? (
              <ProblemNote level="info" title={`Plug the disk into ${machine}`}>
                The disk appears here in a moment. Disks with exFAT, ext4 or XFS
                work as they are, and other files on them stay. A disk with NTFS
                needs a partition with one of these first.
              </ProblemNote>
            ) : (
              <>
                <Field
                  label="Disk"
                  hint={
                    isExfat(uuid) &&
                    "exFAT can lose files when the disk is unplugged too early. Keep a copy of your own files somewhere else."
                  }
                >
                  {(props) => (
                    <Select {...props} value={uuid} onChange={setUuid}>
                      {!disks.some((one) => one.uuid === uuid) && (
                        <option value="">Choose a disk</option>
                      )}
                      {disks.map(({ uuid, name, sizeBytes }) => (
                        <option key={uuid} value={uuid}>
                          {name}, {formatBytes(sizeBytes)}
                        </option>
                      ))}
                    </Select>
                  )}
                </Field>
                <Field label="Remind me to plug it in after this many days">
                  {(props) => (
                    <Input
                      {...props}
                      type="number"
                      min={1}
                      max={365}
                      required
                      value={days}
                      className="w-28"
                      onChange={({ target }) => setDays(target.value)}
                    />
                  )}
                </Field>
              </>
            ))}
          {kind !== "disk" && (
            <Field label="Every day at" hint={`By the clock of ${machine}`}>
              {(props) => (
                <Input
                  {...props}
                  type="time"
                  required
                  value={time}
                  className="w-36"
                  onChange={({ target }) => setTime(target.value)}
                />
              )}
            </Field>
          )}
          <Field label="Name">
            {(props) => (
              <Input
                {...props}
                value={name}
                maxLength={40}
                autoComplete="off"
                placeholder={usualName[kind]}
                onChange={({ target }) => setName(target.value)}
              />
            )}
          </Field>
        </div>
      )}

      {kind && (kept.password || kept.signIn) && (
        <Keep
          machine={machine}
          kept={kept}
          repeated={repeated}
          missing={missing}
          onRepeat={setRepeated}
        />
      )}

      {problem && (
        <div role="alert">
          <ProblemNote>{problem}</ProblemNote>
        </div>
      )}
      {operation && (
        <div className="border-t pt-4">
          <OperationProgress operation={operation} />
        </div>
      )}
      {kind && (
        <Button
          type="submit"
          className="self-start max-sm:w-full"
          disabled={!ready || pending || isRunning}
          focusableWhenDisabled
        >
          {(pending || isRunning) && <Spinner />}
          Start backups
        </Button>
      )}
    </form>
  );
}

const hasEnded = (operation: Operation | undefined) =>
  operation !== undefined && operation.status !== "running";

/** Without these, nobody can get at the backups, so they have to be somewhere else than on the machine. */
function Keep({
  machine,
  kept,
  repeated,
  missing,
  onRepeat,
}: {
  machine: string;
  kept: Kept;
  repeated: string;
  missing: keyof Kept | undefined;
  onRepeat: (text: string) => void;
}) {
  const { password, signIn } = kept;
  const what = !signIn ? "password" : password ? "both" : "sign-in";
  async function copy() {
    try {
      await navigator.clipboard.writeText(noteOf(machine, kept));
      const title = {
        password: "Password copied",
        both: "Password and sign-in copied",
        "sign-in": "Sign-in copied",
      }[what];
      toast.add({ type: "success", title });
    } catch {
      toast.add({
        type: "error",
        title: "Couldn't copy it. Select the text and copy it yourself.",
      });
    }
  }
  const problem =
    repeated.trim() === "" || !missing
      ? undefined
      : missing === "password"
        ? "Password doesn't match. Paste the full saved text."
        : what === "both"
          ? "Sign-in missing. Paste the password and sign-in together."
          : "Sign-in doesn't match. Paste the saved sign-in.";
  return (
    <SectionCard
      title={
        what === "both"
          ? "Save the password and the sign-in"
          : `Save this ${what}`
      }
    >
      <div className="flex flex-col gap-4">
        <p>
          {
            {
              password:
                "Save the password in your password manager. SnakeDen shows it once. You'll need it to restore these backups.",
              both: "Save both together in your password manager. You'll need the sign-in to reach the backups and the password to open them.",
              "sign-in":
                "You'll need this sign-in and your existing backup password for recovery. Store them together in your password manager.",
            }[what]
          }
        </p>
        <div className="flex flex-wrap items-center gap-3">
          {password && (
            <code className="min-w-0 rounded-lg bg-muted px-3 py-2 font-mono [overflow-wrap:anywhere] select-all">
              {password}
            </code>
          )}
          <Button type="button" variant="outline" onClick={copy}>
            <CopyIcon />
            Copy {what}
          </Button>
        </div>
        <Field
          label={
            {
              password: "Paste the saved password",
              both: "Paste the password and sign-in together",
              "sign-in": "Paste the saved sign-in",
            }[what]
          }
          problem={problem}
        >
          {(props) =>
            signIn ? (
              // A single line would lose the line breaks of the sign-in.
              <Textarea
                {...props}
                value={repeated}
                autoComplete="off"
                spellCheck={false}
                rows={4}
                className="max-h-60 font-mono text-[0.8125rem]!"
                onChange={({ target }) => onRepeat(target.value)}
              />
            ) : (
              <Input
                {...props}
                value={repeated}
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
                onChange={({ target }) => onRepeat(target.value)}
              />
            )
          }
        </Field>
      </div>
    </SectionCard>
  );
}

const Code = ({ children }: { children: string }) => (
  <code className="font-mono text-[0.8125rem] text-foreground">{children}</code>
);
