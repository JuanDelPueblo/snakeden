import {
  EllipsisVerticalIcon,
  MessageSquareIcon,
  PlugIcon,
  PlusIcon,
  SendIcon,
  Trash2Icon,
} from "lucide-react";
import { type SubmitEvent, useRef, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import { send } from "@/web/api.ts";
import { Command } from "@/web/components/command.tsx";
import { confirm } from "@/web/components/confirm.tsx";
import { Fact, Facts } from "@/web/components/facts.tsx";
import { Field, FormProblem } from "@/web/components/form.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { useConnections } from "@/features/connections/list-card.tsx";
import { ConnectionState } from "@/features/connections/parts.tsx";
import { connectionPath } from "@/web/paths.ts";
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
import { TextButton, TextLink } from "@/web/components/text-link.tsx";
import { Switch } from "@/web/components/ui/switch.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { useCloseOnBack } from "@/web/navigation.ts";
import type { Topic, TopicSettings as Settings } from "./shared.ts";

export const topicsPath = "/api/notifications/topics";

/** The topics in ntfy whose messages arrive here, and how other apps send to them. */
export function TopicSettings({
  settings,
  isOn,
  setPush,
  onChange,
}: {
  settings: Settings | undefined;
  /** Whether messages on a topic reach the devices. */
  isOn: (topic: string) => boolean;
  setPush: (topic: string, push: boolean) => Promise<void>;
  onChange: (settings: Settings) => void;
}) {
  const [adding, setAdding] = useState(false);
  /** The topic whose way in is on screen, and why. */
  const [shown, setShown] = useState<{ topic: string; isReadOnly?: true }>();
  const add = (
    <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
      <PlusIcon />
      Add topic
    </Button>
  );
  const isEmpty = settings?.topics.length === 0;
  const ntfy = useConnections()?.find((connection) => connection.id === "ntfy");

  return (
    <>
      {ntfy && (
        <SectionCard title="Connection" id="ntfy">
          <div
            role="group"
            aria-label="ntfy connection"
            className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 text-sm"
          >
            <span className="font-medium">ntfy connection</span>
            <ConnectionState connection={ntfy} />
            <TextLink className="ml-auto" href={connectionPath(ntfy.id)}>
              Details<span className="sr-only"> for the ntfy connection</span>
            </TextLink>
          </div>
        </SectionCard>
      )}
      <SectionCard
        title="Topics"
        id="topics"
        padded={false}
        action={settings?.isSetUp && !isEmpty && add}
      >
        {!settings && <ListSkeleton rows={3} />}
        {settings && !settings.isSetUp && (
          <p className="pt-3 pb-4 text-muted-foreground">
            To get messages from other apps, set{" "}
            <code className="font-mono text-[0.8125rem]">NTFY_URL</code> and{" "}
            <code className="font-mono text-[0.8125rem]">NTFY_TOKEN</code> for
            SnakeDen.
          </p>
        )}
        {settings?.problem && (
          <div className="pt-3 pb-4">
            <ProblemNote>{settings.problem}</ProblemNote>
          </div>
        )}
        {settings?.isSetUp && isEmpty && (
          <EmptyState title="No topics yet" action={add} />
        )}
        {settings && !isEmpty && (
          <List>
            {settings.topics.map((topic) => (
              <TopicRow
                key={topic.name}
                topic={topic}
                push={isOn(topic.name)}
                setPush={(push) => setPush(topic.name, push)}
                onChange={onChange}
                onConnect={(isReadOnly) =>
                  setShown({
                    topic: topic.name,
                    ...(isReadOnly && { isReadOnly }),
                  })
                }
              />
            ))}
          </List>
        )}
        <AddDialog open={adding} onOpenChange={setAdding} onChange={onChange} />
        <ConnectDialog
          shown={shown}
          address={settings?.address ?? ""}
          onClose={() => setShown(undefined)}
        />
      </SectionCard>
    </>
  );
}

function TopicRow({
  topic: { name, lastAt, problem },
  push,
  setPush,
  onChange,
  onConnect,
}: {
  topic: Topic;
  push: boolean;
  setPush: (push: boolean) => Promise<void>;
  onChange: (settings: Settings) => void;
  onConnect: (isReadOnly?: true) => void;
}) {
  const [pending, setPending] = useState(false);

  /** Does something and says when it didn't work. */
  async function change(work: () => Promise<unknown>) {
    setPending(true);
    try {
      await work();
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      toast.add({ type: "error", title: error.message });
    } finally {
      setPending(false);
    }
  }

  const test = () =>
    change(async () => {
      const { isSent } = await send<{ isSent: boolean }>(`${topicsPath}/test`, {
        name,
      });
      if (!isSent) return onConnect(true);
      toast.add({
        type: "success",
        title: `Test message sent to ${name}`,
        description: "Look for it in Activity.",
      });
    });

  const remove = () =>
    confirm({
      title: `Remove "${name}" from SnakeDen?`,
      action: "Remove topic",
      destructive: true,
      run: async () =>
        onChange(await send<Settings>(`${topicsPath}/remove`, { name })),
    });

  return (
    <ListRow
      icon={
        <MessageSquareIcon
          aria-hidden
          className="size-5 shrink-0 text-muted-foreground"
        />
      }
      title={name}
      detail={
        problem ? (
          <span className="mt-0.5 flex items-start gap-1.5 text-foreground">
            <LevelIcon level="warning" className="mt-0.5" />
            {problem}
          </span>
        ) : lastAt ? (
          <>
            Last message <RelativeTime at={lastAt} />
          </>
        ) : (
          <>
            No messages yet.{" "}
            <span id={`connect-${name}`}>
              <TextButton onClick={() => onConnect()}>
                Connect an app
              </TextButton>
            </span>
          </>
        )
      }
      actions={
        <>
          <Switch
            aria-label={`Notifications for ${name}`}
            checked={push}
            disabled={pending}
            onCheckedChange={(next) => change(() => setPush(next))}
            className="mr-2"
          />
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={pending}
                  // Or the keyboard would lose its place while something goes on.
                  focusableWhenDisabled
                  aria-label={`More for ${name}`}
                  className="-mr-2 text-muted-foreground"
                />
              }
            >
              {pending ? <Spinner /> : <EllipsisVerticalIcon />}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-44">
              <DropdownMenuItem onClick={() => onConnect()}>
                <PlugIcon />
                Connect an app
              </DropdownMenuItem>
              {!problem && (
                <DropdownMenuItem onClick={test}>
                  <SendIcon />
                  Send test message
                </DropdownMenuItem>
              )}
              <DropdownMenuItem variant="destructive" onClick={remove}>
                <Trash2Icon />
                Remove topic
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      }
    />
  );
}

function AddDialog({
  open,
  onOpenChange,
  onChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (settings: Settings) => void;
}) {
  useCloseOnBack(open, () => onOpenChange(false));
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();
  const added = useRef<string>(undefined);

  function change(open: boolean) {
    setProblem(undefined);
    onOpenChange(open);
  }

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name")).trim();
    setPending(true);
    setProblem(undefined);
    try {
      onChange(await send<Settings>(topicsPath, { name }));
      added.current = name;
      change(false);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent
        showCloseButton={false}
        finalFocus={() => {
          const name = added.current;
          added.current = undefined;
          if (!name) return true;
          const target = document
            .getElementById(`connect-${name}`)
            ?.querySelector("button");
          target?.scrollIntoView({ block: "center" });
          return target ?? true;
        }}
      >
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Add topic</DialogTitle>
          </DialogHeader>
          <Field
            label="Name in ntfy"
            hint="Letters, numbers, - and _. ntfy makes a new topic with its first message."
          >
            {(props) => (
              <Input
                {...props}
                name="name"
                maxLength={64}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
              />
            )}
          </Field>
          <FormProblem problem={problem} />
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              Cancel
            </DialogClose>
            <Button type="submit" disabled={pending}>
              {pending && <Spinner />}
              Add topic
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Everything that an app such as Radarr wants to know before it can send messages. */
function ConnectDialog({
  shown,
  address,
  onClose,
}: {
  shown: { topic: string; isReadOnly?: true } | undefined;
  address: string;
  onClose: () => void;
}) {
  useCloseOnBack(shown !== undefined, onClose);
  // The dialog keeps its text while it fades out.
  const [last, setLast] = useState(shown);
  if (shown && shown !== last) setLast(shown);
  const { topic = "", isReadOnly } = last ?? {};
  return (
    <Dialog open={shown !== undefined} onOpenChange={onClose}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Send messages to {topic}</DialogTitle>
        </DialogHeader>
        {isReadOnly && (
          <ProblemNote level="info">
            SnakeDen's own token can only read. Send the test from an app, or
            with the last command here.
          </ProblemNote>
        )}
        <Command command="ntfy token add --label=APP USER">
          Make a token on the server with ntfy, for a user who may write to{" "}
          {topic}:
        </Command>
        <div className="flex flex-col gap-3">
          <p>
            Enter the token in the app as "Access Token", with these two. In
            Radarr, Sonarr and Lidarr, open Settings, Connect, ntfy.sh. In
            Prowlarr, open Settings, Notifications, ntfy.sh.
          </p>
          <Facts>
            <Fact name="Server URL">{address}</Fact>
            <Fact name="Topics">{topic}</Fact>
          </Facts>
          {isLocal(address) && (
            <p className="text-muted-foreground">
              Apps on other machines need the web address of ntfy instead.
            </p>
          )}
        </div>
        <Command
          command={`curl -H "Authorization: Bearer TOKEN" -d "Hello" ${address}/${topic}`}
        >
          Try the token in a terminal:
        </Command>
      </DialogContent>
    </Dialog>
  );
}

/** Whether only apps next to the den know this name. */
function isLocal(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const { hostname } = new URL(address);
  return !hostname.includes(".") || hostname.startsWith("127.");
}
