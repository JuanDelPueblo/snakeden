import { PageHeader } from "@/web/components/page-header.tsx";
import { AttentionList, NewsList } from "./attention-list.tsx";
import { OperationList } from "./operation-list.tsx";

export default function ActivityScreen() {
  return (
    <>
      <PageHeader title="Activity" />
      <div className="flex flex-col gap-4">
        <AttentionList />
        <NewsList />
        <OperationList />
      </div>
    </>
  );
}
