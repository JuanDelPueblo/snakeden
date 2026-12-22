import { cn } from "cn";
import {
  ArrowRightIcon,
  KeyRoundIcon,
  LockIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import {
  type ComponentProps,
  type ReactNode,
  useId,
  useLayoutEffect,
  useRef,
} from "react";
import type { App } from "@/core/types.ts";
import { joinNames, serviceLabel } from "@/web/apps.ts";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { type Kind, kinds, type Part, type Row } from "./compose-form.ts";
import { type Draft, rowKey, rowProblems, withRows } from "./draft.ts";

const words: Record<Kind, { title: string; one: string }> = {
  settings: { title: "Settings", one: "setting" },
  folders: { title: "Folders", one: "folder" },
  addresses: { title: "Addresses", one: "address" },
};

/** The rows of one file, with a card for each part of the app. */
export function SettingsForm({
  app,
  isOnlyFile,
  machine,
  draft,
  onChange,
  onShowText,
}: {
  app: App;
  isOnlyFile: boolean;
  /** Its name. */
  machine: string;
  draft: Draft;
  onChange: (draft: Draft) => void;
  onShowText: () => void;
}) {
  if (draft.edit.by !== "form") return null;
  const { form, rows } = draft.edit;
  const problems = rowProblems(draft);
  const isAlone = isOnlyFile && form.parts.length === 1;
  const nameOf = ({ name }: Part) => serviceLabel(app, name);
  const isShut = ({ sections }: Part) =>
    kinds.every((kind) => sections[kind].isClosed);
  const shut = form.parts.filter(isShut);
  return (
    <>
      {form.parts
        .filter((part) => !isShut(part))
        .map((part) => (
          <PartForm
            key={part.name}
            part={part}
            // Its only part has the same name as the app, or a stranger one.
            app={isAlone ? app.name : nameOf(part)}
            isAlone={isAlone}
            machine={machine}
            rows={rows[part.name]!}
            problems={problems}
            onChange={(kind, next) =>
              onChange(withRows(draft, part.name, kind, next))
            }
            onShowText={onShowText}
          />
        ))}
      {shut.length > 0 && (
        <SectionCard title={joinNames(shut.map(nameOf))}>
          <OnlyInFile onShowText={onShowText}>These settings</OnlyInFile>
        </SectionCard>
      )}
    </>
  );
}

/** Names what the form can't change, and leads to where that works. */
function OnlyInFile({
  children,
  onShowText,
}: {
  children: ReactNode;
  onShowText: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
      <p className="min-w-0 text-muted-foreground">
        {children} can only be changed in the whole file.
      </p>
      <Button variant="outline" size="sm" onClick={onShowText}>
        Show whole file
      </Button>
    </div>
  );
}

function PartForm({
  part,
  app,
  isAlone,
  machine,
  rows,
  problems,
  onChange,
  onShowText,
}: {
  part: Part;
  app: string;
  /** The app has no other part, so each kind of row gets a card of its own. */
  isAlone: boolean;
  machine: string;
  rows: Record<Kind, Row[]>;
  problems: Map<string, string>;
  onChange: (kind: Kind, rows: Row[]) => void;
  onShowText: () => void;
}) {
  const form = useRef<HTMLDivElement>(null);
  /** What takes the focus next, because the button that was pressed goes away. The first that exists. */
  const focusNext = useRef<string[]>([]);
  // Not a plain effect: one of an earlier render could still be waiting, and would find the old rows.
  useLayoutEffect(() => {
    for (const selector of focusNext.current.splice(0)) {
      const next = form.current?.querySelector<HTMLElement>(selector);
      if (next) return next.focus();
    }
  });

  const shown = kinds.filter(
    (kind) => !part.sections[kind].isClosed && rows[kind].length > 0,
  );
  const empty = kinds.filter(
    (kind) => !part.sections[kind].isClosed && rows[kind].length === 0,
  );
  const closed = kinds.filter((kind) => part.sections[kind].isClosed);
  const addButton = (kind: Kind) => (
    <Button
      key={kind}
      data-add={kind}
      variant="outline"
      size="sm"
      onClick={() => {
        const id = `new-${crypto.randomUUID()}`;
        focusNext.current = [`[data-row="${id}"] input`];
        onChange(kind, [...rows[kind], { id, left: "", right: "" }]);
      }}
    >
      <PlusIcon />
      Add {words[kind].one}
    </Button>
  );

  const Group = isAlone ? CardGroup : RowGroup;
  const groups = (
    <>
      {shown.map((kind) => (
        <Group key={kind} title={words[kind].title}>
          {kind !== "settings" && <Sides app={app} machine={machine} />}
          <ul
            className={cn(
              "flex flex-col @lg:gap-2",
              // On a phone, a row of two sides has two fields below each other.
              kind === "settings" ? "gap-3" : "gap-5",
            )}
          >
            {rows[kind].map((row, i) => (
              <RowFields
                key={row.id}
                kind={kind}
                row={row}
                sides={[`On ${machine}`, `In ${app}`]}
                problem={problems.get(rowKey(part.name, kind, row))}
                onChange={(next) =>
                  onChange(
                    kind,
                    rows[kind].map((one) => (one === row ? next : one)),
                  )
                }
                onRemove={() => {
                  const rest = rows[kind].filter((one) => one !== row);
                  const near = rest[Math.min(i, rest.length - 1)];
                  focusNext.current = [
                    `[data-row="${near?.id}"] button`,
                    `[data-add="${kind}"]`,
                  ];
                  onChange(kind, rest);
                }}
              />
            ))}
          </ul>
          <div>{addButton(kind)}</div>
        </Group>
      ))}
      {empty.length > 0 && (
        <div className="flex flex-wrap gap-2">{empty.map(addButton)}</div>
      )}
      {part.hasOtherFiles && (
        <p className="text-muted-foreground">
          {app} also reads settings from another file, which can't be changed
          here.
        </p>
      )}
      {closed.length > 0 && (
        <OnlyInFile onShowText={onShowText}>
          The {joinNames(closed.map((kind) => words[kind].title.toLowerCase()))}{" "}
          of {app}
        </OnlyInFile>
      )}
    </>
  );
  return isAlone ? (
    <div ref={form} className="flex flex-col gap-4">
      {groups}
    </div>
  ) : (
    <SectionCard title={app}>
      <div ref={form} className="flex flex-col gap-6">
        {groups}
      </div>
    </SectionCard>
  );
}

type Group = { title: string; children: ReactNode };

const CardGroup = ({ title, children }: Group) => (
  <SectionCard title={title}>
    <div className="flex flex-col gap-3">{children}</div>
  </SectionCard>
);

function RowGroup({ title, children }: Group) {
  const heading = useId();
  return (
    <div role="group" aria-labelledby={heading} className="flex flex-col gap-3">
      <h3 id={heading} className="font-medium">
        {title}
      </h3>
      {children}
    </div>
  );
}

const pair =
  "grid min-w-0 grow gap-x-2 gap-y-1.5 @lg:grid-cols-[minmax(0,1fr)_1rem_minmax(0,1fr)] @lg:items-center";

/** What the two columns are, where there is room for columns. */
function Sides({ app, machine }: { app: string; machine: string }) {
  return (
    <div
      aria-hidden
      className="-mb-1 hidden gap-2 text-muted-foreground @lg:flex"
    >
      <div className={pair}>
        <span>On {machine}</span>
        <span />
        <span>In {app}</span>
      </div>
      <span className="w-8 shrink-0 pointer-coarse:w-11" />
    </div>
  );
}

function RowFields({
  kind,
  row,
  sides,
  problem,
  onChange,
  onRemove,
}: {
  kind: Kind;
  row: Row;
  sides: [machine: string, app: string];
  problem?: string;
  onChange: (row: Row) => void;
  onRemove: () => void;
}) {
  const id = useId();
  const isNew = row.id.includes("new-");
  const name = (kind === "folders" ? row.right : row.left) || "new entry";
  const describedBy = problem ? `${id}-problem` : undefined;
  const field = (
    side: "left" | "right",
    props: ComponentProps<typeof Input>,
  ) => (
    <Field
      id={`${id}-${side}`}
      value={row[side]}
      aria-invalid={problem !== undefined || undefined}
      aria-describedby={describedBy}
      onChange={(event) => onChange({ ...row, [side]: event.target.value })}
      {...props}
    />
  );
  // Removing a place that the machine keeps by itself would lose what is in it.
  const canRemove = !row.isFixed;

  return (
    <li data-row={row.id} className="flex flex-col gap-1.5">
      <div className="flex items-end gap-2 @lg:items-center">
        {kind === "settings" ? (
          <div className="grid min-w-0 grow gap-x-4 gap-y-1.5 @lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] @lg:items-center">
            {isNew ? (
              field("left", { "aria-label": "Name", placeholder: "Name" })
            ) : (
              <label
                htmlFor={`${id}-right`}
                className="min-w-0 [overflow-wrap:anywhere]"
              >
                {row.left}
              </label>
            )}
            {row.keptAs !== undefined ? (
              <Closed icon={<KeyRoundIcon />}>
                Stored outside Git
                {row.keptAs !== row.left && ` as ${row.keptAs}`}
              </Closed>
            ) : row.isFixed ? (
              <Closed icon={<LockIcon />}>{row.right}</Closed>
            ) : (
              field(
                "right",
                isNew ? { "aria-label": "Value", placeholder: "Value" } : {},
              )
            )}
          </div>
        ) : row.isFixed ? (
          <div className={pair}>
            {[
              row.left ||
                (kind === "folders" ? "No fixed folder" : "No fixed address"),
              row.right,
            ].map((text, i) => (
              <div key={sides[i]} className="contents">
                {i === 1 && <Arrow />}
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="text-[0.8125rem] text-muted-foreground @lg:sr-only">
                    {sides[i]}
                  </span>
                  <Closed icon={i === 0 && <LockIcon />}>{text}</Closed>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className={pair}>
            {(["left", "right"] as const).map((side, i) => (
              <div key={side} className="contents">
                {i === 1 && <Arrow />}
                <div className="flex min-w-0 flex-col gap-1">
                  <label
                    htmlFor={`${id}-${side}`}
                    className="text-[0.8125rem] text-muted-foreground @lg:sr-only"
                  >
                    {sides[i]}
                  </label>
                  {field(side, {
                    placeholder:
                      kind === "folders"
                        ? i === 0
                          ? "/mnt/photos"
                          : "/photos"
                        : i === 0
                          ? "8080"
                          : "80",
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
        {canRemove ? (
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Remove ${name}`}
            className="shrink-0 text-muted-foreground"
            onClick={onRemove}
          >
            <XIcon />
          </Button>
        ) : (
          <span className="w-8 shrink-0 pointer-coarse:w-11" />
        )}
      </div>
      {row.isFixed && (
        <p className="text-[0.8125rem] text-muted-foreground">
          Can only be changed in the whole file
        </p>
      )}
      {row.isReadOnly && (
        <p className="text-[0.8125rem] text-muted-foreground">
          The app can read this but not change it
        </p>
      )}
      {problem && (
        <p id={describedBy} role="alert" className="text-destructive">
          {problem}
        </p>
      )}
    </li>
  );
}

const Arrow = () => (
  <ArrowRightIcon
    aria-hidden
    className="hidden size-4 text-muted-foreground @lg:block"
  />
);

/** Nothing may correct what stands here, and nothing should remember it. */
const Field = (props: ComponentProps<typeof Input>) => (
  <Input
    autoComplete="off"
    autoCapitalize="none"
    autoCorrect="off"
    spellCheck={false}
    data-1p-ignore
    {...props}
  />
);

/** A value that isn't for editing here. */
function Closed({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex min-h-8 min-w-0 items-center gap-2 rounded-lg bg-muted px-2.5 py-1 text-muted-foreground pointer-coarse:min-h-11 [&_svg]:size-4 [&_svg]:shrink-0">
      {icon}
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </div>
  );
}
