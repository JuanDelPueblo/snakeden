import { CircleCheckIcon } from "lucide-react";
import { ProblemList } from "@/web/components/problem-list.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";
import { useProblems } from "@/web/problems.ts";

/** What is wrong now, the same as on Home. */
export function AttentionList() {
  const problems = useProblems();
  const alerts = useDen("alerts");
  // A problem without a page of its own leads here, which is where the person already is.
  if (problems.length > 0) {
    return <ProblemList problems={problems} here="/activity" />;
  }
  return (
    <Card>
      {alerts ? (
        <p className="flex min-h-14 items-center gap-2.5 px-4 font-medium">
          <CircleCheckIcon aria-hidden className="size-4 text-primary" />
          All is well
        </p>
      ) : (
        <ListSkeleton rows={1} />
      )}
    </Card>
  );
}
