import { FolderPlusIcon, XIcon } from "lucide-react";
import { type SubmitEvent, useId, useRef, useState } from "react";
import { Link, useSearchParams } from "wouter";
import { describeSchedule } from "@/config/schedule-words.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { Field, Select } from "@/web/components/form.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { formatSchedule } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { useLeaveQuestion } from "@/web/navigation.ts";
import { addBackupPath, backupsPath } from "@/web/paths.ts";
import { ChangePanel, type StartChange } from "./change-panel.tsx";
import { parseFolder, listedDepth } from "./folder-path.ts";
import type { SelectionOptions, SelectionRequest } from "./selection.ts";

export default function SelectionScreen() {
  const [query] = useSearchParams();
  const machine = query.get("machine") ?? "";
  const server = useDen("machines")?.find((one) => one.id === machine);
  return (
    <>
      <PageHeader
        title="Choose folders and VMs"
        description={server?.name}
        back={{ href: backupsPath, label: "Backups" }}
      />
      <ChangePanel<SelectionOptions>
        key={machine}
        path="/api/backups/selection"
        query={{ machine }}
        target={`${machine}/settings/selection`}
        kind="backup"
      >
        {(options, start) => (
          <Selection machine={machine} options={options} start={start} />
        )}
      </ChangePanel>
    </>
  );
}

type Folder = SelectionRequest["folders"][number];
const poolOf = (path: string) => path.split("/")[0]!;

function Selection({
  options,
  machine,
  start,
}: {
  options: SelectionOptions;
  machine: string;
  start: StartChange;
}) {
  const { targets, selected, pools, revision, vmDisks } = options;
  const [folders, setFolders] = useState(selected.folders);
  const added = useRef<string | undefined>(undefined);
  function focusDestination(input: HTMLInputElement | null, folder: Folder) {
    if (!input || folder.path !== added.current) return;
    added.current = undefined;
    input.focus({ preventScroll: true });
    input.closest("fieldset")?.scrollIntoView({ block: "nearest" });
  }
  const [vms, setVms] = useState<SelectionRequest["vms"]>(() =>
    selected.vms.map(({ name, to }) => ({ name, pool: poolOf(to) })),
  );
  const [path, setPath] = useState("");
  const typed = path.trim();
  const itemNames = useDen("vms");
  const destinations = useDen("backups")?.find(
    (one) => one.machineId === machine,
  )?.targets;
  const away = new Set(
    destinations
      ?.filter((one) => one.disk?.isThere === false)
      .map((one) => one.name),
  );
  const required = new Set<string>();
  const label = (name: string) =>
    itemNames?.find((one) => one.id === `${machine}/${name}`)?.name ?? name;
  const changes: string[] = [];
  const removed: string[] = [];
  let stoppedDisk = false;
  for (const folder of selected.folders) {
    const now = folders.find((one) => one.path === folder.path);
    for (const place of folder.to)
      if (!now?.to.includes(place))
        removed.push(`Stop copying ${folder.path} to ${place}`);
  }
  for (const folder of folders) {
    const before = selected.folders.find((one) => one.path === folder.path);
    for (const place of folder.to) {
      if (before?.to.includes(place)) continue;
      changes.push(`Copy ${folder.path} to ${place}`);
      if (away.has(place)) required.add(place);
    }
  }
  for (const { name } of vmDisks) {
    const previous = selected.vms.find((one) => one.name === name);
    const old = previous && poolOf(previous.to);
    const next = vms.find((one) => one.name === name)?.pool;
    if (old === next) continue;
    if (old) {
      stoppedDisk = true;
      removed.push(`Stop copying ${label(name)} to ${old}`);
    }
    if (next) changes.push(`Copy ${label(name)} to ${next}`);
  }
  const changed = removed.length + changes.length > 0;
  const missing = folders.find((folder) => !folder.to.length);
  useLeaveQuestion(changed || !!typed || !!missing, backupsPath, (leave) =>
    confirm({
      title: "Discard backup changes?",
      action: "Discard changes",
      destructive: true,
      run: async () => leave(),
    }),
  );

  function save() {
    confirm({
      title: "Save backup selection?",
      action: "Save selection",
      description: [
        ...[...required].map(
          (name) => `Plug in ${name} to start copying to it.`,
        ),
        removed.length
          ? "Existing copies won't be deleted."
          : !required.size
            ? "Changes apply to the next backup."
            : "",
        stoppedDisk
          ? "To see earlier VM copies, select the same pool again. If you used custom settings, restore them from Git history instead."
          : "",
      ]
        .join(" ")
        .trim(),
      details: (
        <div>
          <p className="mb-2 font-medium">
            {removed.length + changes.length === 1
              ? "1 change"
              : `${removed.length + changes.length} changes`}
          </p>
          <ul className="list-disc space-y-2 pl-5 [overflow-wrap:anywhere]">
            {[...removed, ...changes].map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </div>
      ),
      run: () => start({ machine, revision, folders, vms }),
    });
  }
  const setFolder = (folder: Folder, next?: Folder) =>
    setFolders((all) =>
      all.flatMap((one) => (one === folder ? (next ? [next] : []) : [one])),
    );
  return (
    <>
      <SectionCard
        title="Folders"
        description="Choose where to back up each folder."
      >
        {!targets.length ? (
          <p className="pb-1">
            Add a place for file backups first.{" "}
            <TextLink href={addBackupPath(machine)}>Add place</TextLink>
          </p>
        ) : (
          <div className="divide-y divide-border/70">
            {folders.map((folder) => (
              <fieldset key={folder.path} className="min-w-0 py-3 first:pt-1">
                <legend className="sr-only">{folder.path}</legend>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium [overflow-wrap:anywhere]">
                    {folder.path}
                  </span>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Remove ${folder.path} from backups`}
                    onClick={() => setFolder(folder)}
                  >
                    <XIcon />
                  </Button>
                </div>
                <div className="flex flex-wrap gap-x-5">
                  {targets.map((target) => (
                    <label
                      className="flex min-h-11 cursor-pointer items-center gap-2 [overflow-wrap:anywhere]"
                      key={target}
                    >
                      <input
                        type="checkbox"
                        ref={(input) => focusDestination(input, folder)}
                        className="size-4 shrink-0 accent-primary"
                        checked={folder.to.includes(target)}
                        onChange={(e) =>
                          setFolder(folder, {
                            ...folder,
                            to: e.target.checked
                              ? [...folder.to, target]
                              : folder.to.filter((one) => one !== target),
                          })
                        }
                      />
                      <span>
                        {target}
                        {away.has(target) && (
                          <span className="text-muted-foreground">
                            {" "}
                            (not plugged in)
                          </span>
                        )}
                      </span>
                    </label>
                  ))}
                </div>
                {!folder.to.length && (
                  <p className="text-destructive">
                    Choose a destination or remove the folder.
                  </p>
                )}
              </fieldset>
            ))}
            <AddFolder
              options={options}
              path={path}
              onType={setPath}
              folders={folders}
              onAdd={(folder) => {
                added.current = folder.path;
                setFolders((all) => [...all, folder]);
                setPath("");
              }}
            />
          </div>
        )}
      </SectionCard>
      <SectionCard
        title="VM disks"
        description="Copy each disk to a different pool on this machine."
      >
        {vmDisks.length === 0 && (
          <p className="text-muted-foreground">
            No VMs configured on this machine.
          </p>
        )}
        <div className="divide-y divide-border/70">
          {vmDisks.map(({ name, disk }) => {
            const current = selected.vms.find((one) => one.name === name);
            const chosen = vms.find((one) => one.name === name)?.pool ?? "";
            const places = pools.filter((pool) => pool !== poolOf(disk));
            const missingPool =
              current && !places.includes(poolOf(current.to))
                ? poolOf(current.to)
                : undefined;
            const unavailable = disk.startsWith("/")
              ? "Only ZFS volumes can be copied to another pool."
              : !places.length && !current
                ? "Open a second pool to back up this disk."
                : undefined;
            const schedule = formatSchedule(
              describeSchedule(current?.schedule ?? "0 4 * * *"),
            );
            const keep = current?.keep ?? 7;
            return (
              <div className="py-3 first:pt-1 last:pb-0" key={name}>
                <Field
                  label={label(name)}
                  hint={
                    <>
                      <span className="block [overflow-wrap:anywhere]">
                        {disk}
                      </span>
                      {unavailable ||
                        (chosen &&
                          `${schedule}, machine time. Keep ${keep} ${keep === 1 ? "copy" : "copies"}.`)}
                    </>
                  }
                >
                  {(field) => (
                    <Select
                      {...field}
                      disabled={!!unavailable}
                      value={chosen}
                      onChange={(pool) =>
                        setVms((all) => [
                          ...all.filter((one) => one.name !== name),
                          ...(pool ? [{ name, pool }] : []),
                        ])
                      }
                    >
                      <option value="">Don't back up</option>
                      {places.map((pool) => (
                        <option key={pool} value={pool}>
                          Back up to {pool}
                        </option>
                      ))}
                      {missingPool && (
                        <option value={missingPool}>
                          Back up to {missingPool} (unavailable)
                        </option>
                      )}
                    </Select>
                  )}
                </Field>
              </div>
            );
          })}
        </div>
      </SectionCard>
      {(typed || missing) && (
        <p className="text-muted-foreground [overflow-wrap:anywhere]">
          {typed
            ? "Add the folder or clear the path before saving."
            : `Choose a destination for ${missing!.path} or remove it before saving.`}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Link
          href={backupsPath}
          className={buttonVariants({ variant: "outline" })}
        >
          Back to backups
        </Link>
        <Button onClick={save} disabled={!changed || !!missing || !!typed}>
          Save selection
        </Button>
      </div>
    </>
  );
}

function AddFolder({
  options,
  folders,
  path,
  onType,
  onAdd,
}: {
  options: SelectionOptions;
  folders: Folder[];
  path: string;
  onType: (text: string) => void;
  onAdd: (item: Folder) => void;
}) {
  const list = useId();
  const typed = path.trim();
  const existing = new Set(folders.map((one) => one.path));
  const duplicate = existing.has(typed);
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string>();
  function check() {
    const parsed = parseFolder(typed);
    if (!parsed)
      return "Enter a full folder path below /mnt, such as /mnt/tank/photos.";
    if (options.selected.folders.some((one) => one.path === typed)) return;
    if (!options.pools.includes(parsed.pool))
      return "Choose a folder on an available pool.";
    if (
      !options.isCut &&
      parsed.depth <= listedDepth &&
      !options.folders.includes(typed)
    )
      return "Folder unavailable. Check the path or choose a listed folder.";
  }
  function submit(e: SubmitEvent) {
    e.preventDefault();
    if (!typed || duplicate) return;
    const issue = check();
    setProblem(issue);
    if (issue) {
      input.current?.focus();
      return;
    }
    onAdd({
      path: typed,
      to: options.targets.length === 1 ? [...options.targets] : [],
    });
  }
  return (
    <form
      onSubmit={submit}
      className="flex flex-wrap items-start gap-2 pt-3 first:pt-1"
    >
      <div className="min-w-0 grow basis-56">
        <Field
          label="Folder on this machine"
          hint={
            options.isCut
              ? "Some folders aren't listed. Enter the full path to add one."
              : "Choose a folder or enter its full path."
          }
          problem={duplicate ? "Folder already selected." : problem}
        >
          {(field) => (
            <Input
              {...field}
              ref={input}
              list={list}
              value={path}
              onChange={(e) => {
                setProblem(undefined);
                onType(e.target.value);
              }}
              placeholder="/mnt/tank/documents"
              autoCapitalize="none"
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </Field>
        <datalist id={list}>
          {options.folders
            .filter((item) => !existing.has(item))
            .map((item) => (
              <option key={item} value={item} />
            ))}
        </datalist>
      </div>
      <Button
        type="submit"
        className="sm:mt-6"
        variant="outline"
        disabled={!typed || duplicate}
      >
        <FolderPlusIcon />
        Add folder
      </Button>
    </form>
  );
}
