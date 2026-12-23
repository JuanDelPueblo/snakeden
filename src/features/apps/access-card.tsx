import {
  accessHints,
  accessLabels,
  accessOf,
  canAskForLogin,
  withAccess,
} from "@/config/access.ts";
import { joinNames } from "@/web/apps.ts";
import { Fact, Facts } from "@/web/components/facts.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import type { AccessInfo } from "./access.ts";
import { AccessField } from "./access-field.tsx";
import type { Draft } from "./draft.ts";

const title = "Access";

/** Shows what traefik.yaml says about it in words, and changes only that in the file. */
export function AccessCard({
  draft,
  info: { context, clients, ports },
  onChange,
}: {
  /** Of traefik.yaml. */
  draft: Draft;
  info: AccessInfo;
  onChange: (draft: Draft) => void;
}) {
  const text = draft.edit.by === "text" ? draft.edit.text : draft.git.text;
  const access = accessOf(text, context);
  if (!access) return null;
  const isLocked =
    access === "by-hand" ||
    draft.git.others.length > 0 ||
    withAccess(
      text,
      access === "tailscale" ? "everyone" : "tailscale",
      context,
    ) === undefined;
  if (isLocked) {
    return (
      <SectionCard title={title}>
        <Facts>
          <Fact name="Who can open it">{accessLabels[access]}</Fact>
        </Facts>
        <p className="mt-3 text-muted-foreground">
          {access === "by-hand"
            ? accessHints()[access]
            : "Change it in its traefik.yaml. It can't be changed here."}
        </p>
      </SectionCard>
    );
  }
  const { login } = context;
  const canLogIn = canAskForLogin(text, context);
  return (
    <SectionCard title={title}>
      <div className="flex flex-col gap-3">
        <AccessField
          value={access}
          login={canLogIn ? login?.name : undefined}
          clients={clients}
          isClosed={context.isClosed}
          onChange={(next) => {
            const changed = withAccess(text, next, context);
            if (changed === undefined) return;
            // Whoever goes back to what Git has hasn't changed anything.
            const isBack = accessOf(draft.git.text, context) === next;
            const isOnlyThis =
              withAccess(draft.git.text, access, context) === text;
            onChange({
              ...draft,
              edit: {
                by: "text",
                text: isBack && isOnlyThis ? draft.git.text : changed,
              },
            });
          }}
        />
        {login && !canLogIn && login.domain && (
          <p className="text-[0.8125rem] text-muted-foreground">
            {login.name} can only ask for a login at addresses that end with{" "}
            {login.domain}.
          </p>
        )}
        {access !== "everyone" && ports.length > 0 && (
          <ProblemNote>
            The machine also has {joinNames(ports)} open for this app. Whoever
            uses {ports.length === 1 ? "that port" : "one of those ports"}{" "}
            directly gets past this.
          </ProblemNote>
        )}
      </div>
    </SectionCard>
  );
}
