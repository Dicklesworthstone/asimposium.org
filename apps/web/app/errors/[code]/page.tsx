import { errorDictionary, errorDocumentation } from "@asimposium/contracts";
import { renderErrorDocumentationHtml } from "@asimposium/render";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { SITE } from "@/lib/site";

interface ErrorPageProps {
  params: Promise<{ code: string }>;
}

export function generateStaticParams() {
  return errorDictionary().errors.map(({ code }) => ({ code }));
}

export const dynamicParams = false;

export async function generateMetadata({ params }: ErrorPageProps): Promise<Metadata> {
  const document = errorDocumentation((await params).code);
  return document === undefined
    ? { title: `Error reference not found — ${SITE.name}`, robots: { index: false } }
    : { title: `${document.code} — ${SITE.name}`, description: document.meaning };
}

export default async function ErrorPage({ params }: ErrorPageProps) {
  const document = errorDocumentation((await params).code);
  if (document === undefined) notFound();
  return (
    <main className="landing col" id="content">
      <p className="tagline"><Link href="/errors">← Error dictionary</Link></p>
      {/* The shared renderer escapes all text; no request text is interpolated. */}
      <div dangerouslySetInnerHTML={{ __html: renderErrorDocumentationHtml(document) }} />
    </main>
  );
}
