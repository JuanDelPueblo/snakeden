import { Skeleton } from "@/web/components/ui/skeleton.tsx";

/** Most answers are there before anyone would have seen that something was missing. */
const late = "animate-in fill-mode-both delay-300 fade-in-0";

/** Stands in for a `List` until its content is known. */
export function ListSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div role="status" className={`divide-y divide-border/70 ${late}`}>
      <span className="sr-only">Loading</span>
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          className="flex min-h-14 items-center gap-3 px-0 in-data-[surface=panel]:px-4"
        >
          <Skeleton className="size-9 rounded-lg" />
          <div className="grow space-y-2">
            <Skeleton className="h-3.5 w-1/3" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Stands in for a group of cards until their content is known. */
export function CardSkeleton({
  cards = 2,
  variant = "plain",
}: {
  cards?: number;
  variant?: "plain" | "panel";
}) {
  return (
    <div role="status" className={`grid gap-4 md:grid-cols-2 ${late}`}>
      <span className="sr-only">Loading</span>
      {Array.from({ length: cards }, (_, index) => (
        <div
          key={index}
          className={
            variant === "panel"
              ? "space-y-3 rounded-2xl border bg-card p-4"
              : "space-y-3 border-b border-border/60 pt-1 pb-4"
          }
        >
          <Skeleton className="h-6 w-1/3" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-2/3" />
        </div>
      ))}
    </div>
  );
}
