import { errorDictionary } from "@asimposium/contracts";
import { renderErrorDictionaryHtml } from "@asimposium/render";
import type { Metadata } from "next";
import Link from "next/link";
import { SITE } from "@/lib/site";

export const metadata: Metadata = {
  title: `Error dictionary — ${SITE.name}`,
  description: "Public references for registered ASImposium refusal codes and safe recovery guidance.",
};

export default function ErrorsPage() {
  return (
    <main className="landing col" id="content">
      <p className="tagline"><Link href="/">← {SITE.name}</Link></p>
      {/* Shared renderer escapes every field from the contracts-owned reference. */}
      <div dangerouslySetInnerHTML={{ __html: renderErrorDictionaryHtml(errorDictionary()) }} />
    </main>
  );
}
