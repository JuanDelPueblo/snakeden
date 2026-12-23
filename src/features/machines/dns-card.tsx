import { CircleCheckIcon, CirclePauseIcon, CircleXIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { HomeDns, Machine } from "@/core/types.ts";
import { useAction } from "@/web/api.ts";
import { joinNames } from "@/web/apps.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";
import { appPath } from "@/web/paths.ts";

const mostShown = 3;

/** The app that answers for the names at home, and a way to let everything through for a moment. */
export function DnsCard({
  machine: { id, name: machine },
  dns,
  seen,
}: {
  machine: Machine;
  dns: HomeDns;
  /** Set while nobody knows how it is now. */
  seen: ReactNode;
}) {
  const { appId, name, answers, blocks } = dns;
  const pause = useAction("/api/machines/dns/pause");
  const isPaused = blocks === false;
  const machines = useDen("machines");
  const nameOf = (one: string) =>
    machines?.find(({ id }) => id === one)?.name ?? one;
  return (
    <SectionCard id="dns" title="DNS at home" description={seen}>
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <div role="status" className="min-w-0">
            <State dns={dns} />
            <p className="text-muted-foreground">
              <TextLink href={appPath(appId)}>{name}</TextLink>
              {answers && dns.names > 0 && (
                <>
                  {" "}
                  knows {dns.names - dns.missing.length} of {dns.names}{" "}
                  {dns.names === 1 ? "address" : "addresses"} of your apps
                </>
              )}
            </p>
          </div>
          {answers && blocks !== undefined && (
            <Button
              variant="outline"
              disabled={!!seen || pause.pending}
              focusableWhenDisabled
              onClick={() => pause.run({ id, pause: !isPaused })}
              className="max-sm:grow"
            >
              {pause.pending && <Spinner />}
              {isPaused ? "Block again" : "Pause blocking for 5 minutes"}
            </Button>
          )}
        </div>
        {dns.problem && <ProblemNote>{dns.problem}</ProblemNote>}
        {answers && !dns.problem && dns.missing.length > 0 && (
          <ProblemNote title={`${name} doesn't know some addresses`}>
            {joinNames([
              ...dns.missing.slice(0, mostShown),
              ...(dns.missing.length > mostShown
                ? [`${dns.missing.length - mostShown} more`]
                : []),
            ])}{" "}
            can't be opened at home. If that stays, restart {name}.
          </ProblemNote>
        )}
        {dns.closed && (
          <ProblemNote
            level="info"
            title={`${name} leaves out the apps on ${joinNames(dns.closed.map(nameOf))}`}
          >
            Traefik there lets in only your Tailscale network. To open those
            apps at home without Tailscale, open its ports 80/tcp and 443/tcp in
            its app.toml.
          </ProblemNote>
        )}
        {dns.asksItself && (
          <ProblemNote title={`${machine} asks its own ${name} for names`}>
            When {name} doesn't work, the machine can't download a new one. Give
            the machine another DNS server, such as your router.
          </ProblemNote>
        )}
      </div>
    </SectionCard>
  );
}

function State({ dns: { answers, blocks, pausedUntil } }: { dns: HomeDns }) {
  const [Icon, tone, text] = !answers
    ? ([CircleXIcon, "text-destructive", "Doesn't answer"] as const)
    : blocks === false
      ? ([CirclePauseIcon, "text-warning", "Blocking is paused"] as const)
      : ([CircleCheckIcon, "text-primary", "Works"] as const);
  return (
    <p className="flex items-start gap-1.5">
      <Icon aria-hidden className={`mt-0.5 size-4 shrink-0 ${tone}`} />
      <span>
        <span className="font-medium">{text}</span>
        {answers && blocks === false && pausedUntil && (
          <span className="text-muted-foreground">
            , ends <RelativeTime at={pausedUntil} />
          </span>
        )}
      </span>
    </p>
  );
}
