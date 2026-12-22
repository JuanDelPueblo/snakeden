import { cn } from "cn";
import {
  CircleCheckIcon,
  LogOutIcon,
  MonitorSmartphoneIcon,
  MoonIcon,
  SunIcon,
  TriangleAlertIcon,
  UnplugIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import type { Connection } from "@/core/types.ts";
import { NotificationSettings } from "@/features/notifications/notification-settings.tsx";
import { leaveDevices } from "@/features/notifications/this-device.ts";
import { useAction } from "@/web/api.ts";
import { List } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { endSession, useDen } from "@/web/live.ts";
import { isInstalled, useInstall } from "@/web/pwa.ts";
import { setTheme, type Theme, useTheme } from "@/web/theme.ts";

export default function SettingsScreen() {
  const logOut = useAction("/api/logout");
  return (
    <>
      <PageHeader title="Settings" />
      <div className="flex max-w-2xl flex-col gap-4">
        <SectionCard title="Theme">
          <ThemePicker />
        </SectionCard>
        <NotificationSettings />
        <SectionCard title="Connections" padded={false}>
          <Connections />
        </SectionCard>
        <SectionCard title="This device">
          <div className="divide-y">
            <InstallSetting />
            <Setting
              title="Log out"
              description="Removes what this browser remembers about your homelab."
            >
              <Button
                variant="outline"
                disabled={logOut.pending}
                onClick={async () => {
                  // Whoever has this browser next must not get messages about the homelab.
                  const leftOver = await leaveDevices();
                  if (await logOut.run()) endSession();
                  // After that, because the end of a session closes every message.
                  if (leftOver) toast.add({ type: "warning", title: leftOver });
                }}
              >
                {logOut.pending ? <Spinner /> : <LogOutIcon />}
                Log out
              </Button>
            </Setting>
          </div>
        </SectionCard>
      </div>
    </>
  );
}

const themes: { value: Theme; label: string; icon: ReactNode }[] = [
  {
    value: "device",
    label: "Same as this device",
    icon: <MonitorSmartphoneIcon />,
  },
  { value: "light", label: "Light", icon: <SunIcon /> },
  { value: "dark", label: "Dark", icon: <MoonIcon /> },
];

function ThemePicker() {
  const theme = useTheme();
  return (
    <fieldset className="grid gap-2 sm:grid-cols-3">
      <legend className="sr-only">Theme</legend>
      {themes.map(({ value, label, icon }) => (
        <label
          key={value}
          className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2 transition-colors hover:border-input has-checked:border-primary has-checked:bg-accent has-checked:text-accent-foreground has-focus-visible:ring-3 has-focus-visible:ring-ring/50 [&_svg]:size-4 [&_svg]:shrink-0"
        >
          <input
            type="radio"
            name="theme"
            value={value}
            checked={theme === value}
            onChange={() => setTheme(value)}
            className="sr-only"
          />
          {icon}
          <span className="font-medium">{label}</span>
        </label>
      ))}
    </fieldset>
  );
}

function InstallSetting() {
  const install = useInstall();
  const installed = isInstalled();
  return (
    <Setting
      title="Install app"
      description={
        installed
          ? "Installed on this device."
          : install
            ? "Opens in its own window, with an icon among your other apps."
            : "Open your browser's menu and choose to install this page or add it to the home screen."
      }
    >
      {!installed && install && (
        <Button variant="outline" onClick={install}>
          Install app
        </Button>
      )}
    </Setting>
  );
}

function Setting({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0 grow basis-60">
        <h3 className="font-medium">{title}</h3>
        <p className="text-muted-foreground">{description}</p>
      </div>
      {children}
    </div>
  );
}

function Connections() {
  const connections = useDen("connections");
  if (!connections) return <ListSkeleton rows={3} />;
  if (connections.length === 0) {
    return <EmptyState icon={<UnplugIcon />} title="No connections" />;
  }
  return (
    <List>
      {connections.map((connection) => (
        <ConnectionRow key={connection.id} connection={connection} />
      ))}
    </List>
  );
}

function ConnectionRow({ connection }: { connection: Connection }) {
  const { name, state, problem, answeredAt } = connection;
  const failed = state === "failed";
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      {state === "connecting" ? (
        <Spinner className="mt-0.5 text-muted-foreground" />
      ) : failed ? (
        <TriangleAlertIcon
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-warning"
        />
      ) : (
        <CircleCheckIcon
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-primary"
        />
      )}
      <div className="min-w-0 grow">
        <div className="flex flex-wrap justify-between gap-x-4">
          <h3 className="font-medium">{name}</h3>
          <span
            className={cn(
              "text-muted-foreground",
              failed && "font-medium text-warning",
            )}
          >
            {state === "connecting" && "Connecting"}
            {state === "connected" && "Connected"}
            {failed && "Not connected"}
          </span>
        </div>
        {problem && <p>{problem}</p>}
        {failed && answeredAt && (
          <p className="text-muted-foreground">
            Last answered <RelativeTime at={answeredAt} />
          </p>
        )}
      </div>
    </li>
  );
}
