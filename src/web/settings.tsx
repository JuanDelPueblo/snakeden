import {
  LogOutIcon,
  MonitorSmartphoneIcon,
  MoonIcon,
  SunIcon,
  TerminalIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { Redirect, useParams } from "wouter";
import { forgetFarewells } from "@/features/machines/farewells.tsx";
import { NotificationSettings } from "@/features/notifications/notification-settings.tsx";
import {
  clearNotifications,
  leaveDevices,
} from "@/features/notifications/this-device.ts";
import { GeneralConnections } from "@/features/connections/list-card.tsx";
import { NameSetting } from "@/features/profile/name-setting.tsx";
import { useAction } from "@/web/api.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { useIsHome } from "@/web/dens.ts";
import { endSession, readLive, useDen } from "@/web/live.ts";
import { Tab, Tabs } from "@/web/components/tabs.tsx";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { usePlace, useReturnToLink } from "@/web/navigation.ts";
import { isInstalled, useInstall } from "@/web/pwa.ts";
import { LoginSettings } from "@/web/login-settings.tsx";
import { commandLineSection } from "@/web/routes.tsx";
import { setTheme, type Theme, useTheme } from "@/web/theme.ts";

export default function SettingsScreen() {
  const { view } = useParams<{ view?: string }>();
  const isHome = useIsHome();
  const connections = useDen("connections");
  const machines = useDen("machines");
  useReturnToLink(!!connections && !!machines, view ?? "general");
  if (view && view !== "notifications" && view !== "access") {
    return (
      <NotFoundScreen
        title="Settings page not found"
        back={{ href: "/settings", label: "Go to Settings" }}
      />
    );
  }
  if (isHome && view) return <Redirect href="/settings" replace />;
  return (
    <>
      <PageHeader title="Settings" />
      {!isHome && (
        <Tabs label="Settings sections" className="mb-4 gap-4 sm:gap-5">
          <Tab href="/settings" current={!view}>
            General
          </Tab>
          <Tab href="/settings/access" current={view === "access"}>
            Access
          </Tab>
          <Tab
            href="/settings/notifications"
            current={view === "notifications"}
          >
            Notifications
          </Tab>
        </Tabs>
      )}
      <div className="flex max-w-2xl flex-col gap-4">
        {view === "access" ? (
          <Access />
        ) : view === "notifications" ? (
          <NotificationSettings />
        ) : (
          <General isHome={isHome} />
        )}
      </div>
    </>
  );
}

function Access() {
  return (
    <>
      <LoginSettings />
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
    </>
  );
}

function General({ isHome }: { isHome: boolean }) {
  const logOut = useAction("/api/logout");
  // Older bookmarks and installed clients link directly to sections of the original page.
  const { id } = usePlace(true);
  if (!isHome && id === "login")
    return <Redirect href="/settings/access" replace />;
  if (!isHome && (id === "notifications" || id === "topics")) {
    return (
      <Redirect
        href={
          id === "topics"
            ? "/settings/notifications#topics"
            : "/settings/notifications"
        }
        replace
      />
    );
  }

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
      {!isHome && <NameSetting />}
      <SectionCard id="device" title="Device">
        <div className="divide-y">
          <Setting title="Theme">
            <ThemePicker />
          </Setting>
          <InstallSetting />
          <Setting
            title="Log out"
            description="Removes what this browser remembers about your homelab."
          >
            <Button variant="outline" disabled={logOut.pending} onClick={leave}>
              {logOut.pending ? <Spinner /> : <LogOutIcon />}
              Log out
            </Button>
          </Setting>
        </div>
      </SectionCard>
      <GeneralConnections />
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
