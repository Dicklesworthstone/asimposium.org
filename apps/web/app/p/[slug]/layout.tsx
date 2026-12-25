import { PublicLedgerProblemIdSchema } from "@asimposium/contracts";
import type { ReactNode } from "react";
import { ProblemEndNotice } from "@/components/problem-merges";
import { readProblemMerges } from "@/lib/public-problem-merges";

async function EndNotice({ problem }: { readonly problem: string }) {
  if (!PublicLedgerProblemIdSchema.safeParse(problem).success) return null;
  return <ProblemEndNotice merges={await readProblemMerges(problem)} />;
}

/** Every page of a merged or closed problem says so. The notice and the page
 * are siblings, so their reads run at the same time. */
export default async function ProblemLayout({
  params,
  children,
}: {
  readonly params: Promise<{ readonly slug: string }>;
  readonly children: ReactNode;
}) {
  const { slug } = await params;
  return (
    <>
      <EndNotice problem={slug} />
      {children}
    </>
  );
}
