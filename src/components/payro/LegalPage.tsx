import type { ReactNode } from "react";
import { MobileFrame, TopBar } from "@/components/payro/Frame";

export function LegalPage({
  title,
  updated,
  children,
}: {
  title: string;
  updated: string;
  children: ReactNode;
}) {
  return (
    <MobileFrame showNav={false}>
      <TopBar back="/profile" title={title} />
      <article className="px-6 pb-10 text-sm leading-6 text-navy [&_h2]:mt-6 [&_h2]:mb-1 [&_h2]:text-base [&_h2]:font-semibold [&_li]:ml-5 [&_li]:list-disc [&_p]:mt-2 [&_p]:text-muted-foreground [&_li]:text-muted-foreground">
        <p className="!mt-0 text-xs">Last updated {updated}</p>
        {children}
        <p className="mt-8 rounded-xl bg-surface p-3 text-xs">
          Questions? Contact Payro support at support@payro.co.ke.
        </p>
      </article>
    </MobileFrame>
  );
}
