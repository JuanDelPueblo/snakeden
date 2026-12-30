import { cn } from "cn";
import {
  GripVerticalIcon,
  LinkIcon,
  PencilIcon,
  PlusIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Redirect } from "wouter";
import { maxLinks } from "@/core/home-links.ts";
import type { App, Bookmark, HomeLayout } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { confirm } from "@/web/components/confirm.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { useDen } from "@/web/live.ts";
import { leaveTo, useLeaveQuestion } from "@/web/navigation.ts";
import { groupTiles } from "@/web/tiles.ts";
import {
  arrange,
  linksOf,
  move,
  type Place,
  type Section,
  toLayout,
  visible,
} from "./layout.ts";
import { LinkDialog } from "./link-dialog.tsx";
import { PositionDialog } from "./position-dialog.tsx";
import { useLayoutDrag } from "./use-layout-drag.ts";

export default function EditHomeScreen() {
  const profile = useDen("profile");
  const apps = useDen("apps");
  const bookmarks = useDen("bookmarks");
  const dens = useDen("dens");
  if (dens?.role === "home") return <Redirect href="/" replace />;
  if (!profile || !apps || !bookmarks || !dens) return <ListSkeleton />;
  return <Editor apps={apps} bookmarks={bookmarks} saved={profile.home} />;
}

function Editor({
  apps,
  bookmarks,
  saved,
}: {
  apps: App[];
  bookmarks: Bookmark[];
  saved?: HomeLayout;
}) {
  // Live updates must not move a tile under the pointer or replace unsaved edits.
  const start = () => ({
    revision: saved?.revision ?? 0,
    sections: arrange(groupTiles(apps, bookmarks), saved?.sections),
  });
  const [base, setBase] = useState(start);
  const [draft, setDraft] = useState(base.sections);
  const [editing, setEditing] = useState<Place | "add-link">();
  const [announcement, setAnnouncement] = useState("");
  const save = useAction<HomeLayout>("/api/profile/home");
  const root = useRef<HTMLDivElement>(null);
  const focusAfterMove = useRef<Place | undefined>(undefined);
  const links = linksOf(draft);
  const linksChanged =
    JSON.stringify(links) !== JSON.stringify(linksOf(base.sections));
  const dirty =
    linksChanged ||
    JSON.stringify(toLayout(base.sections)) !== JSON.stringify(toLayout(draft));
  const editingLink =
    editing === "add-link" ||
    (editing?.tile !== undefined &&
      visible(draft[editing.section]!)[editing.tile]?.linkId);
  const changedElsewhere = (saved?.revision ?? 0) !== base.revision;
  const latest = () => {
    const next = start();
    setBase(next);
    setDraft(next.sections);
  };
  useLeaveQuestion(dirty && !save.pending, "/", (leave) =>
    confirm({
      title: "Discard Home changes?",
      destructive: true,
      action: "Discard changes",
      run: async () => leave(),
    }),
  );
  function change(next: Section[], focus: Place) {
    focusAfterMove.current = focus;
    setEditing(undefined);
    setDraft(next);
    const group = next[focus.section]!;
    const item =
      focus.tile === undefined ? undefined : visible(group)[focus.tile];
    setAnnouncement(
      item
        ? `${item.name}, position ${focus.tile! + 1} in ${group.name}`
        : `${group.name}, section ${focus.section + 1} of ${next.length}`,
    );
  }
  useLayoutEffect(() => {
    const focus = focusAfterMove.current;
    if (!focus) return;
    focusAfterMove.current = undefined;
    // Let the dialog return focus first. Waiting for the next frame can steal
    // the next keystroke from a control the user has already moved to.
    queueMicrotask(() => {
      const section = root.current?.querySelector(
        `[data-home-section="${focus.section}"]`,
      );
      const button = section?.querySelector<HTMLButtonElement>(
        focus.tile === undefined
          ? "h2 button"
          : `[data-home-tile="${focus.tile}"] button`,
      );
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: "nearest" });
    });
  });
  const { drag, handle } = useLayoutDrag((from, to) => {
    if (to.tile !== undefined && from.section === to.section) {
      to = {
        ...to,
        tile: Math.min(to.tile, visible(draft[to.section]!).length - 1),
      };
    }
    change(move(draft, from, to), to);
  });
  const dragging = drag && draft[drag.from.section];
  const tile =
    drag &&
    drag.from.tile !== undefined &&
    dragging &&
    visible(dragging)[drag.from.tile];
  function reset() {
    confirm({
      title: "Reset Home on all devices?",
      description:
        "Apps return to their original sections. Saved links move to Links. Custom sections and unsaved changes will be removed.",
      destructive: true,
      action: "Reset layout",
      run: async () => {
        await send("/api/profile/home", {
          revision: base.revision,
          sections: null,
        });
        toast.add({ type: "success", title: "Home layout reset" });
        leaveTo("/");
      },
    });
  }

  async function saveLayout() {
    const reply = await save.run({
      revision: base.revision,
      sections: toLayout(draft),
      ...(linksChanged && { links }),
    });
    if (!reply || !root.current) return;
    setBase({ revision: reply.revision, sections: draft });
    toast.add({ type: "success", title: "Home layout saved" });
    leaveTo("/");
  }
  return (
    <div className="max-w-3xl">
      <PageHeader
        title="Edit Home"
        description="Drag items to move them or select one to make changes. Saving updates Home on all devices."
      />
      <div className="sticky top-[calc(var(--top-chrome)+var(--connection-note)+3.5rem+env(safe-area-inset-top))] short-landscape:top-[calc(var(--top-chrome)+var(--connection-note)+2.75rem+env(safe-area-inset-top))] z-20 mb-3 flex flex-wrap items-center justify-between gap-x-1 gap-y-2 border-b border-border/60 bg-background py-2 short-landscape:py-1.5">
        <div className="flex items-center gap-1.5 max-[30rem]:w-full max-[30rem]:[&>button]:flex-1">
          <Button
            size="sm"
            variant="outline"
            onClick={() => setEditing("add-link")}
            disabled={save.pending || links.length >= maxLinks}
          >
            <LinkIcon />
            Add link
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setEditing({ section: draft.length })}
            disabled={save.pending || draft.length >= 100}
          >
            <PlusIcon />
            Add section
          </Button>
        </div>
        <div className="ml-auto flex items-center gap-1.5 max-[30rem]:w-full max-[30rem]:[&>button]:flex-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => leaveTo("/")}
            disabled={save.pending}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={saveLayout}
            disabled={!dirty || save.pending || changedElsewhere}
          >
            Save layout
          </Button>
        </div>
        {changedElsewhere && !save.pending && (
          <div role="alert" className="mt-2 w-full">
            <ProblemNote
              action={
                <Button
                  variant="outline"
                  onClick={() => {
                    if (!dirty) return latest();
                    confirm({
                      title: "Discard your changes and reload Home?",
                      action: "Reload layout",
                      destructive: true,
                      run: async () => latest(),
                    });
                  }}
                >
                  Reload layout
                </Button>
              }
            >
              Home changed on another device. Reload the layout to edit the
              latest version.
            </ProblemNote>
          </div>
        )}
      </div>
      <span className="sr-only" role="status">
        {announcement}
      </span>
      <div
        ref={root}
        className="@container max-[30rem]:[&_button]:scroll-mt-24"
        inert={save.pending}
        onFocusCapture={(event) => {
          // Tab can land behind a sticky bar even when the browser considers the button visible.
          const button = event.target;
          if (button.matches(":focus-visible"))
            button.scrollIntoView({ block: "nearest" });
        }}
      >
        {draft.map((group, i) => {
          const tiles = visible(group);
          const selected = drag && drag.from.section === i;
          const over = drag?.to?.section === i;
          const sectionDrag = drag && drag.from.tile === undefined;
          const place = { section: i };
          const mark = over && sectionDrag && !selected;
          return (
            <section
              key={group.name}
              data-home-section={i}
              aria-labelledby={`category-${i}`}
              className={cn(
                "relative min-w-0 pb-6",
                mark &&
                  "before:absolute before:inset-x-0 before:h-1 before:rounded-full before:bg-primary",
                mark &&
                  (drag.from.section < i ? "before:bottom-2" : "before:top-0"),
                selected && sectionDrag && "opacity-40",
              )}
            >
              <h2 id={`category-${i}`}>
                <button
                  type="button"
                  aria-label={`Edit ${group.name} section`}
                  className="group flex min-h-11 w-full scroll-mt-9 items-center gap-2 rounded-lg py-1 text-left text-xl font-semibold tracking-tight outline-none select-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
                  {...handle(place, () => setEditing(place))}
                >
                  <span className="grid size-11 shrink-0 cursor-grab touch-none place-items-center text-muted-foreground active:cursor-grabbing">
                    <GripVerticalIcon aria-hidden className="size-5" />
                  </span>
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {group.name}
                  </span>
                  <PencilIcon
                    aria-hidden
                    className="size-4 shrink-0 text-muted-foreground group-hover:text-primary"
                  />
                </button>
              </h2>
              <ul
                className={cn(
                  "grid min-h-20 grid-cols-3 gap-2 rounded-xl border p-2 @md:grid-cols-4 @min-[40rem]:grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))]",
                  over && !sectionDrag
                    ? "border-dashed border-primary bg-primary/5"
                    : !tiles.length
                      ? "border-dashed border-input"
                      : drag !== undefined
                        ? "border-dashed border-primary/60"
                        : "border-border/60 bg-card/30",
                )}
              >
                {!tiles.length && (
                  <li className="col-span-full grid place-items-center text-center text-muted-foreground">
                    Move an app or link here.
                  </li>
                )}
                {tiles.map((item, index) => {
                  const from = { section: i, tile: index };
                  const target = over && drag.to?.tile;
                  const before =
                    target === index && !(selected && drag.from.tile! < index);
                  const after =
                    (target === index && selected && drag.from.tile! < index) ||
                    (target === tiles.length && index === tiles.length - 1);
                  return (
                    <li
                      data-home-tile={index}
                      key={item.id}
                      className={cn(
                        "relative flex min-w-0",
                        (before || after) &&
                          "before:absolute before:inset-y-1 before:w-1 before:rounded-full before:bg-primary",
                        before && "before:-left-1.5",
                        after && "before:-right-1.5",
                      )}
                    >
                      <button
                        type="button"
                        aria-label={
                          item.linkId
                            ? `Edit ${item.name} link`
                            : `Move ${item.name}`
                        }
                        className={cn(
                          "flex w-full min-w-0 scroll-mt-9 flex-col items-center gap-2 rounded-xl p-1.5 text-center text-xs font-medium outline-none select-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring @min-[40rem]:text-sm",
                          selected && drag.from.tile === index && "opacity-35",
                        )}
                        {...handle(from, () => setEditing(from))}
                      >
                        <span className="cursor-grab touch-none active:cursor-grabbing [&_img]:pointer-events-none">
                          <AppIcon name={item.name} src={item.icon} framed />
                        </span>
                        <span className="max-w-full [overflow-wrap:anywhere]">
                          {item.name}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
        {(saved?.sections || dirty) && (
          <Button
            className="scroll-mt-9"
            variant="outline"
            onClick={reset}
            disabled={changedElsewhere}
          >
            <RotateCcwIcon />
            Reset layout
          </Button>
        )}
      </div>
      {editing &&
        (editingLink ? (
          <LinkDialog
            sections={draft}
            from={editing === "add-link" ? undefined : editing}
            change={change}
            close={() => setEditing(undefined)}
          />
        ) : (
          <PositionDialog
            sections={draft}
            from={editing}
            change={change}
            close={() => setEditing(undefined)}
          />
        ))}
      {drag &&
        dragging &&
        createPortal(
          <div
            aria-hidden
            className="pointer-events-none fixed z-50 flex max-w-52 -translate-x-1/2 -translate-y-full items-center gap-2 rounded-xl border bg-popover p-2 text-sm font-semibold shadow-lg"
            style={{ left: drag.x, top: drag.y - 8 }}
          >
            {tile ? (
              <AppIcon name={tile.name} src={tile.icon} />
            ) : (
              <GripVerticalIcon className="size-5" />
            )}
            <span className="truncate">{tile ? tile.name : dragging.name}</span>
          </div>,
          document.body,
        )}
    </div>
  );
}
