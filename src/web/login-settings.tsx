import {
  EllipsisVerticalIcon,
  KeyRoundIcon,
  PencilIcon,
  Trash2Icon,
} from "lucide-react";
import {
  type SubmitEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { browserName } from "@/core/browser-name.ts";
import { Problem } from "@/core/drivers.ts";
import type { Passkey } from "@/core/passkeys.ts";
import { load, send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { RenameDialog } from "@/web/components/rename-dialog.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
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
import { Label } from "@/web/components/ui/label.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { denImageOf } from "@/core/den-image.ts";
import { TextLink } from "@/web/components/text-link.tsx";
import { appSettingsPath } from "@/web/paths.ts";
import { useDen, useLive } from "@/web/live.ts";
import { useCloseOnBack } from "@/web/navigation.ts";
import { addPasskey, hasPasskeys } from "@/web/passkeys.ts";

const longestName = 40;

/** What opens SnakeDen: the passkeys, and always the password. */
export function LoginSettings() {
  const connected = useLive("connected");
  const dens = useDen("dens");
  const app = useDen("apps")?.find(
    (one) =>
      dens?.role === "main" &&
      one.machineId === dens.ownMachine &&
      denImageOf(one),
  );
  const [passkeys, setPasskeys] = useState<Passkey[]>();
  const [problem, setProblem] = useState<string>();
  const [adding, setAdding] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);

  const reload = useCallback(async () => {
    try {
      const { passkeys } = await load<{ passkeys: Passkey[] }>("/api/passkeys");
      setPasskeys(passkeys);
      setProblem(undefined);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
    }
  }, []);
  useEffect(() => {
    if (connected) void reload();
  }, [connected, reload]);

  return (
    <SectionCard id="login" title="Login" padded={false}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 pt-1 pb-4">
        <div className="min-w-0 grow basis-60">
          <h3 ref={heading} tabIndex={-1} className="font-medium outline-none">
            Passkeys
          </h3>
          <p className="text-muted-foreground">
            {hasPasskeys()
              ? "Log in with your fingerprint, your face or the screen lock."
              : "This browser doesn't support passkeys."}
          </p>
        </div>
        {hasPasskeys() && (
          <Button
            ref={addButton}
            variant="outline"
            onClick={() => setAdding(true)}
          >
            <KeyRoundIcon />
            Add passkey
          </Button>
        )}
      </div>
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
      {!passkeys && !problem && <ListSkeleton rows={1} />}
      {passkeys && passkeys.length > 0 && (
        <div className="border-t border-border/70">
          <List label="Passkeys">
            {passkeys.map((passkey) => (
              <PasskeyRow
                key={passkey.id}
                passkey={passkey}
                onChange={reload}
                findNext={() => addButton.current ?? heading.current}
              />
            ))}
          </List>
        </div>
      )}
      <div className="border-t border-border/70 px-4 py-3">
        <h3 className="font-medium">Password</h3>
        <p className="text-muted-foreground">
          To change your password, replace <code>DEN_PASSWORD</code> under
          Secrets in{" "}
          {app?.settingsInGit ? (
            <TextLink href={appSettingsPath(app.id)}>
              SnakeDen app settings
            </TextLink>
          ) : (
            "the SnakeDen app configuration"
          )}
          .
        </p>
      </div>
      <AddDialog open={adding} onOpenChange={setAdding} onAdd={reload} />
    </SectionCard>
  );
}

function AddDialog({
  open,
  onOpenChange,
  onAdd,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdd: () => Promise<void>;
}) {
  /** Until the dialog closes, however that happens. */
  const waiting = useRef<AbortController>(undefined);
  const change = (open: boolean) => {
    if (!open) waiting.current?.abort();
    onOpenChange(open);
  };
  useCloseOnBack(open, () => change(false));
  useEffect(() => () => waiting.current?.abort(), []);
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent showCloseButton={false} className="flex flex-col">
        {/* A form of its own, so that nobody finds the password in it the next time. */}
        <AddForm
          begin={() => (waiting.current = new AbortController()).signal}
          onClose={() => change(false)}
          onAdd={onAdd}
        />
      </DialogContent>
    </Dialog>
  );
}

function AddForm({
  begin,
  onClose,
  onAdd,
}: {
  begin: () => AbortSignal;
  onClose: () => void;
  onAdd: () => Promise<void>;
}) {
  const id = useId();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<{
    text: string;
    of?: "password" | "name";
  }>();
  const password = useRef<HTMLInputElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const errorText = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (problem) errorText.current?.scrollIntoView({ block: "nearest" });
  }, [problem]);

  async function add(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get("name")).trim();
    if (!name) {
      setProblem({ text: "Give the passkey a name.", of: "name" });
      nameField.current?.focus();
      return;
    }
    const signal = begin();
    setPending(true);
    setProblem(undefined);
    try {
      await addPasskey(name, String(fields.get("password")), signal);
      toast.add({ type: "success", title: "Passkey added" });
      await onAdd();
      onClose();
    } catch (error) {
      // Nobody waits for it anymore.
      if (signal.aborted) return;
      if (!(error instanceof Problem)) throw error;
      const isPassword = error.status === 403;
      setProblem({
        text: error.message,
        of: isPassword ? "password" : undefined,
      });
      if (isPassword) password.current?.select();
    } finally {
      setPending(false);
    }
  }

  const what = problem && (
    <p
      ref={errorText}
      id={`${id}-problem`}
      role="alert"
      className="text-destructive"
    >
      {problem.text}
    </p>
  );
  return (
    <form onSubmit={add} className="flex min-h-0 flex-col gap-4">
      <DialogHeader>
        <DialogTitle>Add passkey</DialogTitle>
      </DialogHeader>
      <div className="-mx-4 grid min-h-16 gap-4 overflow-y-auto overscroll-contain px-4 py-1">
        <DialogDescription>
          Enter your password first. Your device then asks you to confirm.
        </DialogDescription>
        {/* Password managers look up the password by this name. */}
        <input
          hidden
          readOnly
          autoComplete="username"
          name="username"
          value="snakeden"
        />
        <div className="grid gap-1.5">
          <Label htmlFor={`${id}-password`}>Password</Label>
          <Input
            ref={password}
            id={`${id}-password`}
            name="password"
            type="password"
            autoComplete="current-password"
            required
            aria-invalid={problem?.of === "password"}
            aria-describedby={problem && `${id}-problem`}
          />
          {problem?.of === "password" && what}
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`${id}-name`}>Name of the passkey</Label>
          <Input
            ref={nameField}
            id={`${id}-name`}
            name="name"
            defaultValue={browserName(navigator.userAgent)}
            maxLength={longestName}
            required
            aria-invalid={problem?.of === "name"}
            aria-describedby={problem && `${id}-problem`}
          />
        </div>
        {problem?.of !== "password" && what}
      </div>
      <DialogFooter className="shrink-0 flex-row justify-end">
        <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
        <Button type="submit" disabled={pending} focusableWhenDisabled>
          {pending && <Spinner />}
          Add passkey
        </Button>
      </DialogFooter>
    </form>
  );
}

function PasskeyRow({
  passkey: { id, name, addedAt, usedAt, otherHost, isOwn },
  onChange,
  findNext,
}: {
  passkey: Passkey;
  onChange: () => Promise<void>;
  /** What gets the focus when this row is gone. */
  findNext: () => HTMLElement | null;
}) {
  const [renaming, setRenaming] = useState(false);

  function remove() {
    let isGone = false;
    confirm({
      title: `Remove the passkey "${name}"?`,
      description: `Also logs out every browser that has logged in with it${isOwn ? ", and this one too" : ""}. If somebody else may have the device, change your password as well, because the device may know it.`,
      action: "Remove passkey",
      destructive: true,
      async run() {
        await send("/api/passkeys/remove", { id });
        isGone = true;
        await onChange();
      },
      focusAfter: () => (isGone ? findNext() : undefined),
    });
  }

  return (
    <>
      <ListRow
        icon={
          <KeyRoundIcon
            aria-hidden
            className="size-5 shrink-0 text-muted-foreground"
          />
        }
        title={name}
        detail={
          <>
            Added <RelativeTime at={addedAt} />,{" "}
            {usedAt ? (
              <>
                last used <RelativeTime at={usedAt} />
              </>
            ) : (
              "not used yet"
            )}
            {otherHost && (
              <span className="block">Only works at {otherHost}</span>
            )}
          </>
        }
        actions={
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`More for the passkey ${name}`}
                  className="-mr-2 text-muted-foreground"
                />
              }
            >
              <EllipsisVerticalIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-44">
              <DropdownMenuItem onClick={() => setRenaming(true)}>
                <PencilIcon />
                Rename passkey
              </DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onClick={remove}>
                <Trash2Icon />
                Remove passkey
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      />
      <RenameDialog
        title="Rename passkey"
        name={name}
        maxLength={longestName}
        open={renaming}
        onOpenChange={setRenaming}
        save={async (name) => {
          await send("/api/passkeys/rename", { id, name });
          await onChange();
        }}
      />
    </>
  );
}
