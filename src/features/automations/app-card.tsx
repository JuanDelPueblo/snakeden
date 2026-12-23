import { cn } from "cn";
import { PlusIcon } from "lucide-react";
import { Link } from "wouter";
import type { App } from "@/core/types.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";
import {
  addAutomationPath,
  automationsPath,
  changeAutomationPath,
} from "@/web/paths.ts";
import { canEdit } from "./actions.tsx";
import { NextRunText } from "./next-run.tsx";

/** What runs now and then in an app, on the page of that app. */
export function AutomationsCard({ app }: { app: App }) {
  const own = useDen("automations")?.filter(({ appId }) => appId === app.id);
  const isOpen = canEdit(app);
  if (!own || (own.length === 0 && !isOpen)) return null;
  return (
    <SectionCard
      title="Automations"
      padded={false}
      action={
        isOpen && (
          <Link
            href={addAutomationPath(app.id)}
            className={cn(buttonVariants({ size: "sm", variant: "outline" }))}
          >
            <PlusIcon />
            Add automation
          </Link>
        )
      }
    >
      {own.length > 0 ? (
        <List>
          {own.map((automation) => (
            <ListRow
              key={automation.id}
              href={
                isOpen ? changeAutomationPath(automation.id) : automationsPath
              }
              title={automation.shortName ?? automation.name}
              detail={<NextRunText automation={automation} />}
            />
          ))}
        </List>
      ) : (
        <p className="px-4 pt-1 pb-4 text-muted-foreground">No automations</p>
      )}
    </SectionCard>
  );
}
