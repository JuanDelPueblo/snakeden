import { BoxesIcon, FileCodeIcon } from "lucide-react";
import { useDeferredValue } from "react";
import { useSearchParams } from "wouter";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SearchField } from "@/web/components/search-field.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";
import { match } from "@/web/match.ts";
import { installPath } from "@/web/paths.ts";
import { canInstall, useCatalog } from "./load.ts";
import { NotReady } from "./not-ready.tsx";
import type { CatalogEntry } from "./shared.ts";

export default function CatalogScreen() {
  const machines = useDen("machines");
  const isPossible = !machines || machines.some(canInstall);
  return (
    <>
      <PageHeader title="Install app" back={{ href: "/apps", label: "Apps" }} />
      {isPossible ? (
        <Catalog />
      ) : (
        <Card>
          <EmptyState
            icon={<BoxesIcon />}
            title="No machine can install apps yet"
          >
            <NotReady />
          </EmptyState>
        </Card>
      )}
    </>
  );
}

function Catalog() {
  const { templates, problem, reload } = useCatalog();
  // The search is part of the address, so that it is still there after a look at one app.
  const [params, setParams] = useSearchParams();
  const search = params.get("q") ?? "";
  const wanted = useDeferredValue(search.trim());
  // A name that was chosen before, for the app whose data was kept.
  const others = new URLSearchParams(params);
  others.delete("q");
  const pathOf = (id: string) => installPath(id, others.toString());

  const shown = (templates ?? []).filter(
    ({ name, description, group }) =>
      wanted === "" || match(wanted, [name, description, group]) > 0,
  );
  const groups = Map.groupBy(
    shown.toSorted((a, b) => a.name.localeCompare(b.name, "en")),
    ({ group }) => group,
  );

  return (
    <div className="flex flex-col gap-4">
      {templates && (
        <div className="flex">
          <SearchField
            label="Search apps"
            value={search}
            onChange={(value) =>
              setParams(
                (before) => {
                  const next = new URLSearchParams(before);
                  if (value) next.set("q", value);
                  else next.delete("q");
                  return next;
                },
                { replace: true },
              )
            }
            className="sm:max-w-72"
          />
        </div>
      )}
      {!templates && problem && (
        <ProblemNote
          title="Couldn't load the apps"
          action={
            <Button size="sm" variant="outline" onClick={reload}>
              Try again
            </Button>
          }
        >
          {problem}
        </ProblemNote>
      )}
      {!templates && !problem && (
        <Card>
          <ListSkeleton rows={6} />
        </Card>
      )}
      {[...groups]
        .toSorted(([a], [b]) => a.localeCompare(b, "en"))
        .map(([group, entries]) => (
          <Group key={group} title={group} entries={entries} pathOf={pathOf} />
        ))}
      {templates && shown.length === 0 && (
        <Card>
          <EmptyState icon={<BoxesIcon />} title="No apps match" />
        </Card>
      )}
      <Card>
        <List label="Another app">
          <ListRow
            href={pathOf("own")}
            icon={
              <span
                aria-hidden
                className="grid size-9 shrink-0 place-items-center rounded-lg bg-secondary text-muted-foreground"
              >
                <FileCodeIcon className="size-5" />
              </span>
            }
            title="Use your own Compose file"
          />
        </List>
      </Card>
    </div>
  );
}

function Group({
  title,
  entries,
  pathOf,
}: {
  title: string;
  entries: CatalogEntry[];
  pathOf: (id: string) => string;
}) {
  return (
    <SectionCard title={title} padded={false}>
      <List>
        {entries.map(({ id, name, icon, description }) => (
          <ListRow
            key={id}
            href={pathOf(id)}
            icon={<AppIcon name={name} src={icon} />}
            title={name}
            detail={description}
          />
        ))}
      </List>
    </SectionCard>
  );
}
