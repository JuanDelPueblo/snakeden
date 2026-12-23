import {
  CircleCheckIcon,
  LogOutIcon,
  MonitorSmartphoneIcon,
  MoonIcon,
  SunIcon,
  TerminalIcon,
  UnplugIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import type { Connection } from "@/core/types.ts";
import { forgetFarewells } from "@/features/machines/farewells.tsx";
import { NotificationSettings } from "@/features/notifications/notification-settings.tsx";
import {
  clearNotifications,
  leaveDevices,
} from "@/features/notifications/this-device.ts";
import { NameSetting } from "@/features/profile/name-setting.tsx";
import { useAction } from "@/web/api.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, LevelIcon } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RelativeTime, useNow } from "@/web/components/relative-time.tsx";
import { formatDuration, formatFullDay } from "@/web/format.ts";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { useIsHome } from "@/web/dens.ts";
import { endSession, readLive, useDen } from "@/web/live.ts";
import { isInstalled, useInstall } from "@/web/pwa.ts";
import { LoginSettings } from "@/web/login-settings.tsx";
import { commandLineSection } from "@/web/routes.tsx";
import { setTheme, type Theme, useTheme } from "@/web/theme.ts";

export default function SettingsScreen() {
  const logOut = useAction("/api/logout");
  const isHome = useIsHome();

  async function leave() {
    const hasLeft = await leaveDevices();
    const isOut = await logOut.run();
    // The login can also have ended before.
    if (!isOut && readLive().session !== "out") return;
    // Whoever has this browser next must not get messages about the homelab.
    const leftOver = await clearNotifications(hasLeft);
    forgetFarewells();
    endSession();
    // After that, because the end of a session closes every message.
    if (leftOver) toast.add({ type: "warning", title: leftOver });
  }

  return (
    <>
      <PageHeader title="Settings" />
      <div className="flex max-w-2xl flex-col gap-4">
        {!isHome && <NameSetting />}
        <SectionCard title="This device">
          <div className="divide-y">
            <Setting title="Theme">
              <ThemePicker />
            </Setting>
            <InstallSetting />
            <Setting
              title="Log out"
              description="Removes what this browser remembers about your homelab."
            >
              <Button
                variant="outline"
                disabled={logOut.pending}
                onClick={leave}
              >
                {logOut.pending ? <Spinner /> : <LogOutIcon />}
                Log out
              </Button>
            </Setting>
          </div>
        </SectionCard>
        {!isHome && (
          <Card>
            <List>
              <ListRow
                href={commandLineSection.href}
                icon={
                  <TerminalIcon
                    aria-hidden
                    className="size-5 shrink-0 text-muted-foreground"
                  />
                }
                title={commandLineSection.label}
                detail="Use SnakeDen from a terminal on another computer"
              />
            </List>
          </Card>
        )}
        <SectionCard title="Connections" padded={false}>
          <Connections />
        </SectionCard>
        {!isHome && <LoginSettings />}
        {/* These ask the den first and grow when it answers, so nothing comes below them. */}
        {!isHome && <NotificationSettings />}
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
    <fieldset className="grid basis-full gap-2 sm:grid-cols-3">
      <legend className="sr-only">Theme</legend>
      {themes.map(({ value, label, icon }) => (
        <label
          key={value}
          className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-xl border px-3 py-2 transition-colors hover:border-input has-checked:border-primary has-checked:bg-primary/8 has-focus-visible:ring-3 has-focus-visible:ring-ring/50 [&_svg]:size-4 [&_svg]:shrink-0"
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
  if (isInstalled()) return null;
  return (
    <Setting
      title="Install SnakeDen"
      description={
        install
          ? "Opens in its own window, with an icon among your other apps."
          : "Open your browser's menu and choose to install this page or add it to the home screen."
      }
    >
      {install && (
        <Button variant="outline" onClick={install}>
          Install SnakeDen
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
  description?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0 grow basis-60">
        <h3 className="font-medium">{title}</h3>
        {description && <p className="text-muted-foreground">{description}</p>}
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

/** Most things answer again by themselves, so it takes a while until somebody has to do something. */
const patienceMs = 10 * 60_000;

function Silence({ since, advice }: { since?: string; advice: string }) {
  const ms = useNow() - Date.parse(since ?? "");
  if (since === undefined) return `No answer yet. ${advice}`;
  return `No answer for ${formatDuration(ms, 1)}${ms > patienceMs ? `. ${advice}` : ""}`;
}

function ConnectionRow({ connection }: { connection: Connection }) {
  const { id, name, state, problem, answeredAt, tokens = [] } = connection;
  const alerts = useDen("alerts")?.filter(
    ({ source, machineId, text }) => source === id && !machineId && text,
  );
  const failed = state === "failed";
  const isSilent = connection.advice !== undefined;
  return (
    <ListRow
      icon={
        state === "connecting" ? (
          <Spinner className="text-muted-foreground" />
        ) : failed ? (
          <LevelIcon level="warning" className="mt-0.5 self-start" />
        ) : (
          <CircleCheckIcon
            aria-hidden
            className="size-4 shrink-0 text-primary"
          />
        )
      }
      title={name}
      detail={
        (failed || tokens.length > 0) && (
          <>
            {failed && isSilent && (
              <Silence since={answeredAt} advice={connection.advice!} />
            )}
            {failed && !isSilent && problem}
            {failed && !isSilent && answeredAt && (
              <span className="block">
                Last answered <RelativeTime at={answeredAt} />
              </span>
            )}
            {tokens.map(({ name, endsAt }) => (
              <span key={name} className="block [overflow-wrap:anywhere]">
                {name} ends on {formatFullDay(endsAt)}
              </span>
            ))}
            {alerts?.map(({ id, text }) => (
              <span key={id} className="block [overflow-wrap:anywhere]">
                {text}
              </span>
            ))}
          </>
        )
      }
      trailing={
        <span
          className={
            failed ? "font-medium text-warning" : "text-muted-foreground"
          }
        >
          {state === "connecting" && "Connecting"}
          {state === "connected" && "Connected"}
          {failed && "Not connected"}
        </span>
      }
    />
  );
}
