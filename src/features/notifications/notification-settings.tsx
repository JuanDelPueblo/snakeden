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
import { useEffect, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import { load, send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { RenameDialog } from "@/web/components/rename-dialog.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu.tsx";
import { Switch } from "@/web/components/ui/switch.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { formatDate } from "@/web/format.ts";
import { useDen, useLive } from "@/web/live.ts";
import { usePlace } from "@/web/navigation.ts";
import type {
  NotificationSource,
  PushDevice,
  TopicSettings as Topics,
} from "./shared.ts";
import {
  type Ability,
  forgetSubscription,
  readLastId,
  readOwnId,
  turnOn,
  unblockHelp,
  useAbility,
} from "./this-device.ts";
import { TopicSettings, topicsPath } from "./topic-settings.tsx";

const devicesPath = "/api/notifications/devices";
const sourcesPath = "/api/notifications/sources";
const topicPrefix = "topic:";

export function NotificationSettings() {
  const connected = useLive("connected");
  const [devices, setDevices] = useState<PushDevice[]>();
  const [sources, setSources] = useState<NotificationSource[]>();
  const [topics, setTopics] = useState<Topics>();
  const [ownId, setOwnId] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const ability = useAbility();
  const own = devices?.find(
    ({ id, ended }) => id === ownId || (ended && id === readLastId()),
  );
  const canTurnOnInRow = own?.ended && ability === "possible";

  async function reload() {
    try {
      const [devices, sources, topics, ownId] = await Promise.all([
        load<PushDevice[]>(devicesPath),
        load<NotificationSource[]>(sourcesPath),
        load<Topics>(topicsPath),
        readOwnId(),
      ]);
      setDevices(devices);
      setSources(sources);
      setTopics(topics);
      setOwnId(ownId);
      setProblem(undefined);
    } catch (error) {
      setProblem(messageOf(error));
    }
  }

  // The state of a topic changes with these, also when nobody touches anything here.
  const news = JSON.stringify([
    useDen("connections")?.map(({ id, state, problem }) => [
      id,
      state,
      problem,
    ]),
    useDen("alerts")?.length,
    useDen("notifications")?.revision,
  ]);
  useEffect(() => {
    if (connected) void reload();
  }, [connected, news]);

  // The browser looks for the place in the address before it is on the page.
  usePlace(topics !== undefined, { focusOnEntry: true });

  async function setPush(id: string, push: boolean) {
    setSources(await send<NotificationSource[]>(sourcesPath, { id, push }));
  }

  // The one in the person's hand comes first.
  const sorted = devices?.toSorted(
    (a, b) => Number(b === own) - Number(a === own),
  );
  return (
    <>
      <SectionCard title="Notifications" id="notifications" padded={false}>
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
                  lastEnabled={
                    device.push &&
                    !device.ended &&
                    sorted.every(
                      (other) => other === device || !other.push || other.ended,
                    )
                  }
                  sameName={sorted.some(
                    (other) =>
                      other.id !== device.id && other.name === device.name,
                  )}
                  canTurnOn={device === own && canTurnOnInRow}
                  onChange={reload}
                />
              ))}
            </List>
          </div>
        )}
      </SectionCard>
      <SectionCard
        title="Notify about"
        description="Applies to all enabled devices. Other messages only appear in Activity."
        padded={false}
      >
        {sorted && !sorted.some(({ push, ended }) => push && !ended) && (
          <div className="px-4 py-2" role="status">
            <ProblemNote
              level="warning"
              title="No devices are receiving notifications"
            >
              Enable notifications on a device to receive alerts.
            </ProblemNote>
          </div>
        )}
        {!sources && !problem && <ListSkeleton rows={4} />}
        <List>
          {sources
            ?.filter(({ id }) => !id.startsWith(topicPrefix))
            .map((source) => (
              <SourceRow key={source.id} source={source} setPush={setPush} />
            ))}
        </List>
      </SectionCard>
      <TopicSettings
        settings={topics}
        isOn={(topic) =>
          sources?.find(({ id }) => id === topicPrefix + topic)?.push ?? true
        }
        setPush={(topic, push) => setPush(topicPrefix + topic, push)}
        onChange={(next) => {
          setTopics(next);
          // Each topic is also a source.
          void reload();
        }}
      />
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
  sameName,
  lastEnabled,
  canTurnOn = false,
  onChange,
}: {
  device: PushDevice;
  isOwn: boolean;
  sameName: boolean;
  lastEnabled: boolean;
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

  const which = isOwn ? "This device" : `Added ${formatDate(addedAt)}`;
  const status = ended ? "Ended" : push ? "On" : "Off";
  const label = sameName ? `${name}, ${which}, ${status}` : name;
  const remove = () =>
    confirm({
      title: `Remove ${name}?`,
      description: [
        isOwn ? "Current device." : `Added ${formatDate(addedAt)}.`,
        lastEnabled
          ? "No devices will receive notifications until you enable another one."
          : ended
            ? "Notifications have ended."
            : push
              ? "Notifications will stop on this device."
              : "Notifications are off.",
      ].join(" "),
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
            {(!ended || (sameName && !isOwn)) && (
              <>
                {isOwn ? "This device, added " : "Added "}
                {sameName && !isOwn ? (
                  formatDate(addedAt)
                ) : (
                  <RelativeTime at={addedAt} />
                )}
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
                  : `Remove ${label}`
              }
              onClick={canTurnOn ? () => change(turnOnHere) : remove}
            >
              {canTurnOn ? "Turn on" : "Remove"}
            </Button>
          ) : (
            <>
              <Switch
                aria-label={`Notifications on ${label}`}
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
                      aria-label={`More for ${label}`}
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
                          description: "Can take up to 30 seconds to show up.",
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
        title="Rename device"
        name={name}
        maxLength={60}
        open={renaming}
        onOpenChange={setRenaming}
        save={async (name) => {
          await send(`${devicesPath}/change`, { id, name });
          await onChange();
        }}
      />
    </>
  );
}

function SourceRow({
  source: { id, name, push },
  setPush,
}: {
  source: NotificationSource;
  setPush: (id: string, push: boolean) => Promise<void>;
}) {
  /** What the person chose, until the den has answered. */
  const [chosen, setChosen] = useState<boolean>();

  async function choose(next: boolean) {
    setChosen(next);
    try {
      await setPush(id, next);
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
