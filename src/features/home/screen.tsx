import { cn } from "cn";
import { BoxesIcon, PlusIcon } from "lucide-react";
import { useMemo } from "react";
import { Link } from "wouter";
import { Greeting } from "./greeting.tsx";
import { MachineList } from "./machine-list.tsx";
import { TileGroups, TileSkeleton } from "./tile-groups.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { NoneLoaded } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { ProblemList } from "@/web/components/problem-list.tsx";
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
  const groups = useMemo(
    () => apps && groupTiles(apps, bookmarks ?? []),
    [apps, bookmarks],
  );
  const hidden = apps?.filter((app) => tilesOf(app).length === 0) ?? [];
  const hasProblems = problems.length > 0;

  return (
    <div className="@container">
      <PageHeader title="Home" headline={<Greeting problems={problems} />} />
      {/* On a wide screen, problems come and go beside the tiles, so that they move no tile around. */}
      <div className="grid gap-6 @4xl:grid-cols-[minmax(0,1fr)_22.5rem] @4xl:grid-rows-[auto_1fr]">
        {hasProblems && (
          <div className="min-w-0 @4xl:col-start-2">
            <ProblemList problems={problems} withHeading={false} />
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
