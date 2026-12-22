import { ProblemList } from "@/web/components/problem-list.tsx";
import { useProblems } from "@/web/problems.ts";

/** What is wrong now, the same as on Home. Nothing while there is nothing to say. */
export function AttentionList() {
  const problems = useProblems();
  if (problems.length === 0) return null;
  // A problem without a page of its own leads here, which is where the person already is.
  return <ProblemList problems={problems} here="/activity" />;
}
