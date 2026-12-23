/** Every shared component with an example, at /dev/components while developing. */
import {
  EllipsisVerticalIcon,
  PartyPopperIcon,
  PlusIcon,
  RotateCwIcon,
  SquareIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { Problem } from "@/core/drivers.ts";
import type { Operation, RunState } from "@/core/types.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { confirm } from "@/web/components/confirm.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton, ListSkeleton } from "@/web/components/skeletons.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { UsageBar, UsageHead } from "@/web/components/usage-bar.tsx";
import { UsageChart } from "@/web/components/usage-chart.tsx";

const states: RunState[] = [
  "running",
  "starting",
  "stopped",
  "partial",
  "unhealthy",
  "unknown",
];
const longName =
  "photo-library-with-a-remarkably-long-name-that-someone-chose-on-a-friday";
const TB = 1e12;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const operation: Operation = {
  id: "1",
  action: "restart",
  title: "Restart Jellyfin",
  target: { kind: "app", id: "home-server/jellyfin", name: "Jellyfin" },
  status: "running",
  steps: [
    { title: "Stopping", status: "succeeded" },
    { title: "Starting", status: "running" },
    { title: "Waiting until it's healthy", status: "waiting" },
  ],
  startedAt: ago(9000),
};

export default function DevComponentsScreen() {
  return (
    <>
      <PageHeader
        title="Components"
        description="PageHeader with an icon, a description, actions and a way back"
        icon={<AppIcon name="Components" size="lg" />}
        back={{ href: "/", label: "Home" }}
        actions={
          <>
            <Button variant="outline">Second action</Button>
            <Button>
              <PlusIcon />
              Main action
            </Button>
          </>
        }
      />
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <SectionCard title="StateBadge">
          <Row>
            {states.map((state) => (
              <StateBadge key={state} state={state} />
            ))}
          </Row>
        </SectionCard>

        <SectionCard title="Button">
          <Row>
            <Button>Default</Button>
            <Button variant="outline">Outline</Button>
            <Button variant="secondary">Secondary</Button>
            <Button variant="ghost">Ghost</Button>
            <Button variant="destructive">Destructive</Button>
            <Button disabled>Disabled</Button>
            <Button size="sm" variant="outline">
              Small
            </Button>
          </Row>
        </SectionCard>

        <SectionCard title="UsageBar">
          <div className="grid gap-4">
            <UsageBar label="Processor" value={0.97} />
            <UsageBar
              label="Memory"
              memory={{ usedBytes: 29 * 1024 ** 3, totalBytes: 32 * 1024 ** 3 }}
            />
            <UsageBar
              label="Has room"
              usage={{ usedBytes: 11.9 * TB, totalBytes: 21.8 * TB }}
            />
            <UsageBar
              label="With its parts"
              usage={{ usedBytes: 20 * TB, totalBytes: 21.8 * TB }}
              parts={[
                { kind: "apps", amount: 11 * TB },
                { kind: "vms", amount: 3 * TB },
                { kind: "files", amount: 3 * TB },
                { kind: "snapshots", amount: 2 * TB },
                { kind: "system", amount: 1 * TB },
              ]}
              withAmounts
            />
            <div>
              <UsageHead label="Of the last 12 minutes" value={0.3} />
              <UsageChart
                highest={1}
                past={[
                  0.1,
                  0.8,
                  0.2,
                  null,
                  null,
                  0.2,
                  null,
                  0.5,
                  0.4,
                  0.3,
                  1,
                  0,
                ]}
                now={0.3}
              />
            </div>
            <UsageBar
              label="Getting full"
              usage={{ usedBytes: 0.44 * TB, totalBytes: 0.5 * TB }}
            />
            <UsageBar
              label={longName}
              usage={{ usedBytes: 0.49 * TB, totalBytes: 0.5 * TB }}
            />
          </div>
        </SectionCard>

        <SectionCard title="RelativeTime and AppIcon">
          <Row>
            <RelativeTime at={ago(0)} />
            <RelativeTime at={ago(5 * 60_000)} />
            <RelativeTime at={ago(-3 * 3_600_000)} />
            <RelativeTime at={ago(30 * 3_600_000)} />
          </Row>
          <Row>
            <AppIcon name="Small" size="sm" />
            <AppIcon name="Medium" />
            <AppIcon name="Large" size="lg" />
            <AppIcon name="With a picture" src="/icons/icon.svg" size="lg" />
            <AppIcon name="Broken picture" src="/icons/none.svg" size="lg" />
          </Row>
        </SectionCard>

        <SectionCard
          title="List and ListRow"
          description="In a SectionCard with padded turned off"
          padded={false}
          action={
            <Button size="sm" variant="ghost">
              Show all
            </Button>
          }
        >
          <List>
            <ListRow
              href="/apps"
              icon={<AppIcon name="Inside" />}
              title="Goes to a page of the app"
              detail="With its own button that works separately"
              trailing={<StateBadge state="running" />}
              actions={
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => toast.add({ title: "The button worked" })}
                >
                  Try
                </Button>
              }
            />
            <ListRow
              href="https://example.com"
              icon={<AppIcon name="Outside" />}
              title="Opens in a new tab"
            />
            <ListRow
              icon={<AppIcon name="P" />}
              title={longName}
              detail="Not a link, and with a long name"
              trailing={<StateBadge state="unhealthy" />}
            />
          </List>
        </SectionCard>

        <SectionCard title="EmptyState" padded={false}>
          <EmptyState
            icon={<PartyPopperIcon />}
            title="No automations"
            action={<Button>Add automation</Button>}
          >
            An automation runs on demand or on a schedule.
          </EmptyState>
        </SectionCard>

        <SectionCard title="ProblemNote">
          <div className="grid gap-2">
            <ProblemNote level="info">A system update is ready.</ProblemNote>
            <ProblemNote
              title="Paperless-ngx isn't healthy"
              action={
                <Button size="sm" variant="outline">
                  Show logs
                </Button>
              }
            />
            <ProblemNote
              level="critical"
              title="Disk nvme1n1 in pool fast has failed"
            >
              Replace the disk.
            </ProblemNote>
          </div>
        </SectionCard>

        <SectionCard title="OperationProgress">
          <div className="grid gap-6">
            <OperationProgress operation={operation} />
            <OperationProgress
              operation={{
                ...operation,
                status: "succeeded",
                steps: [],
                finishedAt: ago(0),
              }}
            />
            <OperationProgress
              operation={{
                ...operation,
                status: "failed",
                finishedAt: ago(0),
                steps: [
                  { title: "Stopping", status: "succeeded" },
                  { title: "Starting", status: "failed" },
                ],
                problem:
                  "Jellyfin didn't start in time. Look at its logs, then start it again.",
              }}
            />
          </div>
        </SectionCard>

        <SectionCard title="confirm and toast">
          <Row>
            <Button
              variant="outline"
              onClick={() =>
                confirm({
                  title: "Stop Jellyfin?",
                  action: "Stop app",
                  destructive: true,
                  run: () => wait(1000),
                })
              }
            >
              Ask
            </Button>
            <Button
              variant="outline"
              onClick={() =>
                confirm({
                  title: "Delete Old wiki?",
                  description: "Its pages can't be brought back.",
                  action: "Delete app",
                  destructive: true,
                  run: async () => {
                    await wait(500);
                    throw new Problem(
                      "Cloud server didn't answer. Try again in a minute.",
                    );
                  },
                })
              }
            >
              Ask and fail
            </Button>
            <Button
              variant="outline"
              onClick={() =>
                toast.add({
                  type: "success",
                  title: "Jellyfin restarted",
                  description: "Took 12 sec.",
                })
              }
            >
              Toast
            </Button>
            <Button
              variant="outline"
              onClick={() =>
                toast.add({
                  type: "error",
                  title: "Couldn't restart Paperless-ngx",
                  description:
                    "It started, but it can't reach its database. Look at its logs, then stop it and start it again.",
                })
              }
            >
              Error toast
            </Button>
          </Row>
        </SectionCard>

        <SectionCard title="DropdownMenu">
          <Row>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="More for Jellyfin"
                  />
                }
              >
                <EllipsisVerticalIcon />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                <DropdownMenuItem>
                  <RotateCwIcon />
                  Restart
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive">
                  <SquareIcon />
                  Stop
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </Row>
        </SectionCard>

        <SectionCard title="ListSkeleton" padded={false}>
          <ListSkeleton rows={2} />
        </SectionCard>
        <SectionCard title="CardSkeleton">
          <CardSkeleton />
        </SectionCard>
      </div>
    </>
  );
}

function Row({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3 not-first:mt-4">
      {children}
    </div>
  );
}
