import { cn } from "cn";
import { BoxesIcon, PencilIcon, PlusIcon } from "lucide-react";
import { useMemo } from "react";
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

  return (
    <div className="@container">
      <PageHeader
        title="Home"
        headline={<Greeting />}
        corner={
          !isHome &&
          !!groups?.length && (
            <Link
              href="/home/edit"
              className={buttonVariants({
                variant: "ghost",
                className: "-mr-2 text-muted-foreground",
              })}
            >
              <PencilIcon aria-hidden />
              Edit Home
            </Link>
          )
        }
      />
      {/* On wide screens, showing or resolving a problem should never move a tile. */}
      <div className="grid gap-6 @4xl:grid-cols-[minmax(0,1fr)_22.5rem] @4xl:grid-rows-[auto_1fr]">
        {hasProblems && (
          <div className="min-w-0 @4xl:col-start-2">
            <ProblemSummary problems={problems} />
          </div>
        )}
        <div className="@container min-w-0 @4xl:col-start-1 @4xl:row-span-2 @4xl:row-start-1">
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
        </div>
        <div
          className={cn(
            "min-w-0 @4xl:col-start-2",
            !hasProblems && "@4xl:row-span-2 @4xl:row-start-1",
          )}
        >
          <MachineList />
        </div>
      </div>
    </div>
  );
}
