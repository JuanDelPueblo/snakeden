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
import { List } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  Dialog,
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
import type { NotificationSource, PushDevice } from "./shared.ts";
import {
  forgetSubscription,
  readOwnId,
  turnOn,
  unblockHelp,
  useAbility,
} from "./this-device.ts";

const devicesPath = "/api/notifications/devices";
const sourcesPath = "/api/notifications/sources";

export function NotificationSettings() {
  const { connected } = useLive();
  const [devices, setDevices] = useState<PushDevice[]>();
  const [sources, setSources] = useState<NotificationSource[]>();
  const [ownId, setOwnId] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const own = devices?.find(({ id }) => id === ownId);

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

  return (
    <>
      <SectionCard title="Notifications on this device">
        {problem ? (
          <ProblemNote
            action={
              <Button variant="outline" size="sm" onClick={reload}>
                Try again
              </Button>
            }
          >
            {problem}
          </ProblemNote>
        ) : (
          <ThisDevice
            isKnown={devices !== undefined}
            own={own}
            onChange={reload}
          />
        )}
      </SectionCard>
      {devices && devices.length > 0 && (
        <SectionCard title="Devices with notifications" padded={false}>
          <List>
            {devices.map((device) => (
              <DeviceRow
                key={device.id}
                device={device}
                isOwn={device === own}
                onChange={reload}
              />
            ))}
          </List>
        </SectionCard>
      )}
      <SectionCard
        title="What to notify about"
        description="The rest only shows up in Activity."
        padded={false}
      >
        {!sources && <ListSkeleton rows={3} />}
        <List>
          {sources?.map((source) => (
            <SourceRow key={source.id} source={source} onChange={setSources} />
          ))}
        </List>
      </SectionCard>
    </>
  );
}

function ThisDevice({
  isKnown,
  own,
  onChange,
}: {
  isKnown: boolean;
  own?: PushDevice;
  onChange: () => Promise<void>;
}) {
  const ability = useAbility();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();

  async function start() {
    setPending(true);
    setProblem(undefined);
    try {
      const device = await turnOn();
      if (device) {
        toast.add({
          type: "success",
          title: "Notifications are on",
          description: `This device is called ${device.name}.`,
        });
      } else if (Notification.permission !== "denied") {
        setProblem("The browser didn't get an answer. Try again.");
      }
      await onChange();
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setPending(false);
    }
  }

  async function stop() {
    if (!own) return;
    setPending(true);
    setProblem(undefined);
    try {
      await removeDevice(own, true);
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
          {own
            ? own.push
              ? "On, also when SnakeDen is closed."
              : "Paused. Turn them back on in the list below."
            : "Get alerts and messages here, also when SnakeDen is closed."}
        </p>
        {own ? (
          <Button variant="outline" disabled={pending} onClick={stop}>
            {pending && <Spinner />}
            Turn off notifications
          </Button>
        ) : (
          <Button disabled={pending || !isKnown} onClick={start}>
            {pending ? <Spinner /> : <BellIcon />}
            Turn on notifications
          </Button>
        )}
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
  onChange,
}: {
  device: PushDevice;
  isOwn: boolean;
  onChange: () => Promise<void>;
}) {
  const { id, name, push, addedAt, problem } = device;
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

  return (
    <li className="flex min-h-14 items-center gap-3 px-4 py-2.5">
      <Icon
        aria-hidden
        className="mt-0.5 size-4 shrink-0 self-start text-muted-foreground"
      />
      <div className="min-w-0 grow">
        <h3 className="font-medium [overflow-wrap:anywhere]">{name}</h3>
        <p className="text-muted-foreground">
          {isOwn && "This device. "}
          {!push && "Paused. "}
          Added <RelativeTime at={addedAt} />
        </p>
        {problem && (
          <p className="mt-1 border-l-2 border-warning pl-3">{problem}</p>
        )}
      </div>
      <Switch
        aria-label={`Notifications on ${name}`}
        checked={push}
        disabled={pending}
        onCheckedChange={(push) =>
          change(() => send(`${devicesPath}/change`, { id, push }))
        }
      />
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              disabled={pending}
              aria-label={`Actions for ${name}`}
              className="-mr-2"
            />
          }
        >
          {pending ? <Spinner /> : <EllipsisVerticalIcon />}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            onClick={() =>
              change(async () => {
                await send(`${devicesPath}/test`, { id });
                toast.add({
                  type: "success",
                  title: `Test sent to ${name}`,
                  description: "It can take up to 30 seconds to show up.",
                });
              })
            }
          >
            <SendIcon />
            Send test
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setRenaming(true)}>
            <PencilIcon />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem
            variant="destructive"
            onClick={() =>
              confirm({
                title: `Remove ${name}?`,
                action: "Remove device",
                destructive: true,
                async run() {
                  await removeDevice(device, isOwn);
                  await onChange();
                },
              })
            }
          >
            <Trash2Icon />
            Remove
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <RenameDialog
        device={device}
        open={renaming}
        onOpenChange={setRenaming}
        onChange={onChange}
      />
    </li>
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
      <DialogContent>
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
            className="pointer-coarse:h-10"
          />
          {problem && (
            <p role="alert" className="text-destructive">
              {problem}
            </p>
          )}
          <DialogFooter>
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
      <label className="flex min-h-12 cursor-pointer items-center gap-4 px-4 py-2 transition-colors hover:bg-muted/60">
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
