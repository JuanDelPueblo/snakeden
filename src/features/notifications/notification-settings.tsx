import { cn } from "cn";
import {
  BellIcon,
  EllipsisVerticalIcon,
  LaptopIcon,
  PencilIcon,
  SendIcon,
  SmartphoneIcon,
  Trash2Icon,
} from "lucide-react";
import { type SubmitEvent, useEffect, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import { load, send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/web/components/ui/dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { Switch } from "@/web/components/ui/switch.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { useLive } from "@/web/live.ts";
import { useCloseOnBack } from "@/web/navigation.ts";
import type { NotificationSource, PushDevice } from "./shared.ts";
import {
  type Ability,
  forgetSubscription,
  readLastId,
  readOwnId,
  turnOn,
  unblockHelp,
  useAbility,
} from "./this-device.ts";

const devicesPath = "/api/notifications/devices";
const sourcesPath = "/api/notifications/sources";

export function NotificationSettings() {
  const connected = useLive("connected");
  const [devices, setDevices] = useState<PushDevice[]>();
  const [sources, setSources] = useState<NotificationSource[]>();
  const [ownId, setOwnId] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const ability = useAbility();
  const own = devices?.find(
    ({ id, ended }) => id === ownId || (ended && id === readLastId()),
  );
  const canTurnOnInRow = own?.ended && ability === "possible";

  async function reload() {
    try {
      const [devices, sources, ownId] = await Promise.all([
        load<PushDevice[]>(devicesPath),
        load<NotificationSource[]>(sourcesPath),
        readOwnId(),
      ]);
      setDevices(devices);
      setSources(sources);
      setOwnId(ownId);
      setProblem(undefined);
    } catch (error) {
      setProblem(messageOf(error));
    }
  }

  useEffect(() => {
    if (connected) void reload();
  }, [connected]);

  // The one in the person's hand comes first.
  const sorted = devices?.toSorted(
    (a, b) => Number(b === own) - Number(a === own),
  );
  return (
    <>
      <SectionCard title="Notifications" padded={false}>
        {problem && (
          <div className="px-4 pb-4">
            <ProblemNote
              action={
                <Button variant="outline" size="sm" onClick={reload}>
                  Try again
                </Button>
              }
            >
              {problem}
            </ProblemNote>
          </div>
        )}
        {!sorted && !problem && <ListSkeleton rows={1} />}
        {sorted && (!own || own.ended) && !canTurnOnInRow && (
          <div className="px-4 pb-4">
            <TurnOn ability={ability} onChange={reload} />
          </div>
        )}
        {sorted && sorted.length > 0 && (
          <div className={cn(!own && "border-t border-border/70")}>
            <List label="Devices with notifications">
              {sorted.map((device) => (
                <DeviceRow
                  key={device.id}
                  device={device}
                  isOwn={device === own}
                  canTurnOn={device === own && canTurnOnInRow}
                  onChange={reload}
                />
              ))}
            </List>
          </div>
        )}
      </SectionCard>
      <SectionCard
        title="What to notify about"
        description="The rest only shows up in Activity."
        padded={false}
      >
        {!sources && <ListSkeleton rows={4} />}
        <List>
          {sources?.map((source) => (
            <SourceRow key={source.id} source={source} onChange={setSources} />
          ))}
        </List>
      </SectionCard>
    </>
  );
}

/** Asks the browser, and says how that went. Throws a `Problem` when it didn't work. */
async function turnOnHere() {
  const device = await turnOn();
  if (device) {
    toast.add({
      type: "success",
      title: "Notifications are on",
      description: `This device is called ${device.name}.`,
    });
  } else if (Notification.permission !== "denied") {
    throw new Problem("The browser didn't get an answer. Try again.", 0);
  }
}

/** For a browser that isn't in the list. The switch in the list does the rest. */
function TurnOn({
  ability,
  onChange,
}: {
  ability: Ability;
  onChange: () => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();

  async function start() {
    setPending(true);
    setProblem(undefined);
    try {
      await turnOnHere();
      await onChange();
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setPending(false);
    }
  }

  if (ability === "insecure") {
    return (
      <p className="text-muted-foreground">
        Notifications need an encrypted connection. Open SnakeDen at an address
        that starts with https.
      </p>
    );
  }
  if (ability === "unsupported") {
    return (
      <p className="text-muted-foreground">
        This browser doesn't support notifications. Use Chrome, Edge or Firefox.
      </p>
    );
  }
  if (ability === "blocked") {
    return (
      <ProblemNote title="This browser blocks notifications">
        {unblockHelp()}
      </ProblemNote>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p className="min-w-0 grow basis-60 text-muted-foreground">
          Get alerts and messages on this device, also when SnakeDen is closed.
        </p>
        <Button disabled={pending} onClick={start}>
          {pending ? <Spinner /> : <BellIcon />}
          Turn on notifications
        </Button>
      </div>
      {problem && (
        <div role="alert">
          <ProblemNote>{problem}</ProblemNote>
        </div>
      )}
    </div>
  );
}

async function removeDevice({ id }: PushDevice, isOwn: boolean) {
  await send(`${devicesPath}/remove`, { id });
  if (isOwn) await forgetSubscription();
}

function DeviceRow({
  device,
  isOwn,
  canTurnOn = false,
  onChange,
}: {
  device: PushDevice;
  isOwn: boolean;
  /** Set for this browser when its notifications have ended and only need a tap. */
  canTurnOn?: boolean;
  onChange: () => Promise<void>;
}) {
  const { id, name, push, addedAt, ended } = device;
  const problem = ended
    ? `${isOwn ? "This device no" : "No"} longer gets notifications.`
    : device.problem;
  const [renaming, setRenaming] = useState(false);
  const [pending, setPending] = useState(false);
  const Icon = /Android|iPhone|iPad|phone|tablet/i.test(name)
    ? SmartphoneIcon
    : LaptopIcon;

  /** Does something and says when it didn't work. */
  async function change(work: () => Promise<unknown>) {
    setPending(true);
    try {
      await work();
    } catch (error) {
      toast.add({ type: "error", title: messageOf(error) });
    }
    await onChange();
    setPending(false);
  }

  const remove = () =>
    confirm({
      title: `Remove ${name}?`,
      action: "Remove device",
      destructive: true,
      async run() {
        await removeDevice(device, isOwn);
        await onChange();
      },
    });

  return (
    <>
      <ListRow
        icon={
          <Icon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
        }
        title={name}
        detail={
          <>
            {!ended && (
              <>
                {isOwn ? "This device, added " : "Added "}
                <RelativeTime at={addedAt} />
              </>
            )}
            {problem && (
              <span className="mt-0.5 flex items-start gap-1.5 text-foreground">
                <LevelIcon level="warning" className="mt-0.5" />
                {problem}
              </span>
            )}
          </>
        }
        actions={
          ended ? (
            <Button
              variant="outline"
              disabled={pending}
              aria-label={
                canTurnOn
                  ? "Turn on notifications on this device"
                  : `Remove ${name}`
              }
              onClick={canTurnOn ? () => change(turnOnHere) : remove}
            >
              {canTurnOn ? "Turn on" : "Remove"}
            </Button>
          ) : (
            <>
              <Switch
                aria-label={`Notifications on ${name}`}
                checked={push}
                disabled={pending}
                onCheckedChange={(push) =>
                  change(() => send(`${devicesPath}/change`, { id, push }))
                }
                className="mr-2"
              />
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon"
                      disabled={pending}
                      aria-label={`More for ${name}`}
                      className="-mr-2 text-muted-foreground"
                    />
                  }
                >
                  {pending ? <Spinner /> : <EllipsisVerticalIcon />}
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-auto min-w-44">
                  <DropdownMenuItem
                    onClick={() =>
                      change(async () => {
                        await send(`${devicesPath}/test`, { id });
                        toast.add({
                          type: "success",
                          title: `Test sent to ${name}`,
                          description:
                            "It can take up to 30 seconds to show up.",
                        });
                      })
                    }
                  >
                    <SendIcon />
                    Send test
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setRenaming(true)}>
                    <PencilIcon />
                    Rename device
                  </DropdownMenuItem>
                  <DropdownMenuItem variant="destructive" onClick={remove}>
                    <Trash2Icon />
                    Remove device
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          )
        }
      />
      <RenameDialog
        device={device}
        open={renaming}
        onOpenChange={setRenaming}
        onChange={onChange}
      />
    </>
  );
}

function RenameDialog({
  device: { id, name },
  open,
  onOpenChange,
  onChange,
}: {
  device: PushDevice;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: () => Promise<void>;
}) {
  useCloseOnBack(open, () => onOpenChange(false));
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();

  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = new FormData(event.currentTarget).get("name");
    setPending(true);
    setProblem(undefined);
    try {
      await send(`${devicesPath}/change`, { id, name });
      await onChange();
      onOpenChange(false);
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false}>
        <form onSubmit={save} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Rename device</DialogTitle>
          </DialogHeader>
          <Input
            name="name"
            aria-label="Name"
            aria-invalid={problem !== undefined}
            defaultValue={name}
            maxLength={60}
            required
          />
          {problem && (
            <p role="alert" className="text-destructive">
              {problem}
            </p>
          )}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              Cancel
            </DialogClose>
            <Button type="submit" disabled={pending}>
              {pending && <Spinner />}
              Save name
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SourceRow({
  source: { id, name, push },
  onChange,
}: {
  source: NotificationSource;
  onChange: (sources: NotificationSource[]) => void;
}) {
  /** What the person chose, until the den has answered. */
  const [chosen, setChosen] = useState<boolean>();

  async function choose(next: boolean) {
    setChosen(next);
    try {
      onChange(
        await send<NotificationSource[]>(sourcesPath, { id, push: next }),
      );
    } catch (error) {
      toast.add({ type: "error", title: messageOf(error) });
    }
    setChosen(undefined);
  }

  return (
    <li>
      <label className="flex min-h-14 cursor-pointer items-center gap-4 px-4 py-2.5 transition-colors hover:bg-muted/60">
        <span className="min-w-0 grow [overflow-wrap:anywhere]">
          <span className="block font-medium">{name}</span>
          {id.startsWith("topic:") && (
            <span className="block text-muted-foreground">
              Messages from ntfy
            </span>
          )}
        </span>
        <Switch
          checked={chosen ?? push}
          disabled={chosen !== undefined}
          onCheckedChange={choose}
        />
      </label>
    </li>
  );
}

function messageOf(error: unknown): string {
  if (error instanceof Problem) return error.message;
  throw error;
}
