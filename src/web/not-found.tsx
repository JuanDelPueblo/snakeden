import { CompassIcon } from "lucide-react";
import { Link } from "wouter";
import { EmptyState } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";

/** For an address that leads nowhere. Screens also use it when their app or machine is gone. */
export function NotFoundScreen({
  title = "Page not found",
  back = { href: "/", label: "Go to Home" },
}: {
  title?: string;
  back?: { href: string; label: string };
}) {
  return (
    <>
      <PageHeader title={title} />
      <EmptyState
        icon={<CompassIcon />}
        title="There's nothing at this address"
        action={
          <Link href={back.href} className={buttonVariants()}>
            {back.label}
          </Link>
        }
      />
    </>
  );
}
