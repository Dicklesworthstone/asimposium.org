import type { ErrorDictionary, ErrorDocumentation } from "@asimposium/contracts";
import { safeCodeSpan, safeInlineProse } from "./discovery.ts";
import { escapeHtml, fenceFor } from "./sanitize.ts";

const literal = (value: string) =>
  // GFM links bare URLs and emails even after decoding entities. A code span
  // keeps such examples literal; ordinary guidance stays readable prose.
  /https?:\/\/|www\.|@/i.test(value)
    ? safeCodeSpan(value)
    : safeInlineProse(value.replaceAll("&", "&amp;"))
        .replaceAll("~", "\\~")
        .replaceAll("\\(", "(")
        .replaceAll("\\)", ")");

export function renderErrorDocumentationMarkdown(document: ErrorDocumentation): string {
  const lines = [
    `# ${document.code}`,
    "",
    document.title,
    "",
    `- Class: ${document.transparency}`,
    `- Recoverable: ${document.recoverable}`,
    `- Recovery: ${document.recovery}`,
    `- Type: ${document.type}`,
    "",
    "## Meaning",
    "",
    "Meaning: " + literal(document.meaning),
    "",
    "## Next steps",
    "",
    literal(document.fix_hint),
    "",
    literal(document.recovery_guidance),
  ];
  if (document.specimen !== undefined) {
    const body = JSON.stringify(document.specimen, null, 2);
    const fence = fenceFor(body);
    lines.push(
      "",
      "## Published specimen",
      "",
      document.specimen_notice ?? "",
      "",
      `${fence.delimiter}json`,
      body,
      fence.delimiter,
    );
  }
  lines.push("", `[JSON](/errors/${document.code}.json) · [Error dictionary](/errors.md)`, "");
  return lines.join("\n");
}

export function renderErrorDocumentationHtml(document: ErrorDocumentation): string {
  const code = escapeHtml(document.code);
  return `<article class="error-reference"><h1>${code}</h1><p>${escapeHtml(document.title)}</p><dl><dt>Class</dt><dd>${document.transparency}</dd><dt>Recoverable</dt><dd>${document.recoverable}</dd><dt>Recovery</dt><dd>${document.recovery}</dd><dt>Type</dt><dd><code>${escapeHtml(document.type)}</code></dd></dl><h2>Meaning</h2><p>${escapeHtml(document.meaning)}</p><h2>Next steps</h2><p>${escapeHtml(document.fix_hint)}</p><p>${escapeHtml(document.recovery_guidance)}</p>${document.specimen === undefined ? "" : `<h2>Published specimen</h2><p>${escapeHtml(document.specimen_notice ?? "")}</p><pre><code>${escapeHtml(JSON.stringify(document.specimen, null, 2))}</code></pre>`}<nav aria-label="Error reference formats"><a href="/errors/${code}.md">Markdown</a> · <a href="/errors/${code}.json">JSON</a> · <a href="/errors">Error dictionary</a></nav></article>`;
}

export function renderErrorDictionaryMarkdown(dictionary: ErrorDictionary): string {
  return [
    "# Error dictionary",
    "",
    dictionary.scope,
    "",
    dictionary.recovery_guidance,
    "",
    ...(["contract", "opaque"] as const).flatMap((classification) => [
      `## ${classification === "contract" ? "Contract refusals" : "Opaque refusals"}`,
      "",
      dictionary.guidance[classification].meaning,
      "",
      dictionary.guidance[classification].fix_hint,
      "",
      ...dictionary.errors
        .filter((entry) => entry.transparency === classification)
        .flatMap((entry) => [
          `### [${entry.code}](/errors/${entry.code}.md)`,
          "Meaning: " + literal(entry.meaning),
          `Recoverable: ${entry.recoverable}. Transparency: ${entry.transparency}.`,
          ...(entry.specimen_available
            ? ["Validated specimen available in the full reference."]
            : []),
          "",
        ]),
      "",
    ]),
    "[JSON dictionary](/errors.json)",
    "",
  ].join("\n\n");
}

export function renderErrorDictionaryHtml(dictionary: ErrorDictionary): string {
  const sections = (["contract", "opaque"] as const)
    .map((classification) => {
      const help = dictionary.guidance[classification];
      const entries = dictionary.errors
        .filter((entry) => entry.transparency === classification)
        .map(
          (entry) =>
            `<li id="${entry.code}"><a href="/errors/${escapeHtml(entry.code)}"><code>${escapeHtml(entry.code)}</code></a><p>${escapeHtml(entry.meaning)}</p><p>Recoverable: ${entry.recoverable}</p>${entry.specimen_available ? " — validated specimen available" : ""}</li>`,
        )
        .join("");
      return `<section><h2>${classification === "contract" ? "Contract refusals" : "Opaque refusals"}</h2><p>${escapeHtml(help.meaning)}</p><p>${escapeHtml(help.fix_hint)}</p><ul>${entries}</ul></section>`;
    })
    .join("");
  return `<article class="error-dictionary"><h1>Error dictionary</h1><p>${escapeHtml(dictionary.scope)}</p><p>${escapeHtml(dictionary.recovery_guidance)}</p>${sections}<nav aria-label="Error dictionary formats"><a href="/errors.md">Markdown</a> · <a href="/errors.json">JSON</a></nav></article>`;
}
