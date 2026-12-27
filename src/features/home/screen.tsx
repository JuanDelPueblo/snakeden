import { BoxesIcon, PencilIcon, PlusIcon } from "lucide-react";
import {
  type RefObject,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link } from "wouter";
import { Greeting } from "./greeting.tsx";
import { arrange, visible } from "./layout.ts";
import { MachineList } from "./machine-list.tsx";
import { ProblemSummary } from "./problem-summary.tsx";
import { TileGroups, TileSkeleton } from "./tile-groups.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { NoneLoaded } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";
import { useIsHome } from "@/web/dens.ts";
import { useDen } from "@/web/live.ts";
import { installPath } from "@/web/paths.ts";
import { useProblems } from "@/web/problems.ts";
import { groupTiles, tilesOf } from "@/web/tiles.ts";

export default function HomeScreen() {
  const apps = useDen("apps");
  const bookmarks = useDen("bookmarks");
  const problems = useProblems();
  const isHome = useIsHome();
  const saved = useDen("profile")?.home?.sections;
  const groups = useMemo(() => {
    if (!apps) return;
    const defaults = groupTiles(apps, bookmarks ?? []);
    if (!saved) return defaults;
    return arrange(defaults, saved)
      .map((group) => ({ name: group.name, tiles: visible(group) }))
      .filter(({ tiles }) => tiles.length);
  }, [apps, bookmarks, saved]);
  const hidden = apps?.filter((app) => tilesOf(app).length === 0) ?? [];
  const hasProblems = problems.length > 0;
  const container = useRef<HTMLDivElement>(null);
  const isWide = useIsWide(container);
  const tileContent = (
    <>
      {!groups && <TileSkeleton />}
      {groups && groups.length === 0 && hidden.length === 0 ? (
        <NoneLoaded what="apps">
          <Card>
            <EmptyState
              icon={<BoxesIcon />}
              title="No apps yet"
              action={
                // Only the main den can install one.
                !isHome && (
                  <Link href={installPath()} className={buttonVariants()}>
                    <PlusIcon />
                    Install app
                  </Link>
                )
              }
            />
          </Card>
        </NoneLoaded>
      ) : (
        groups && <TileGroups groups={groups} hidden={hidden} />
      )}
    </>
  );

  return (
    <div ref={container} className="@container">
      <PageHeader
        title="Home"
        headline={<Greeting />}
        corner={
          !isHome &&
          groups && (
            <Link
              href="/home/edit"
              className={buttonVariants({
                variant: "outline",
                size: "sm",
              })}
            >
              <PencilIcon aria-hidden />
              Edit Home
            </Link>
          )
        }
      />
      {/* On wide screens, showing or resolving a problem should never move a tile.
          Place ProblemSummary before TileGroups when stacked so tab order matches visual order. */}
      <div className="grid items-start gap-6 @4xl:grid-cols-[minmax(0,1fr)_22.5rem] @4xl:gap-8">
        {!isWide && hasProblems && (
          <div key="problems" className="min-w-0">
            <ProblemSummary problems={problems} />
          </div>
        )}
        <div
          key="tiles"
          className="@container min-w-0 @4xl:col-start-1 @4xl:row-start-1"
        >
          {tileContent}
        </div>
        <div
          key="rail"
          className="flex min-w-0 flex-col gap-6 @4xl:sticky @4xl:top-[calc(var(--demo-bar,0rem)+4.5rem)] @4xl:col-start-2 @4xl:row-start-1 @4xl:self-start"
        >
          {isWide && hasProblems && (
            <div key="problems" className="min-w-0">
              <ProblemSummary problems={problems} />
            </div>
          )}
          <MachineList />
        </div>
      </div>
    </div>
  );
}

/** Matches Tailwind's `@4xl` container breakpoint (56rem) so ProblemSummary moves without duplicating it in the DOM. */
function useIsWide(ref: RefObject<HTMLDivElement | null>) {
  const [isWide, setWide] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const check = (width: number) => {
      const rootPx =
        parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      setWide(width >= 56 * rootPx);
    };
    check(element.clientWidth);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) check(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return isWide;
}
