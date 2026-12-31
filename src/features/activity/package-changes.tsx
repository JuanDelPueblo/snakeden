import type { Operation } from "@/core/types.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";

type Packages = NonNullable<Operation["packages"]>;

export const countPackages = (count: number) =>
  count === 1 ? "1 package" : `${count} packages`;

function versionsOf({ from, to }: Packages["changed"][number]): string {
  if (from && to) return `${from} to ${to}`;
  return to ? `${to}, new` : `${from}, removed`;
}

/** The packages that an update has changed, with the versions before and after. */
export function PackageChanges({
  packages: { changed, count },
}: {
  packages: Packages;
}) {
  return (
    <div>
      <ShowMore items={changed} limit={8} what="packages">
        {(shown) => (
          <List label="Packages">
            {shown.map((one, index) => (
              <ListRow
                key={`${index}-${one.name}`}
                title={one.name}
                detail={versionsOf(one)}
              />
            ))}
          </List>
        )}
      </ShowMore>
      {count > changed.length && (
        <p className="py-3 text-muted-foreground">
          {count - changed.length} more
        </p>
      )}
    </div>
  );
}
