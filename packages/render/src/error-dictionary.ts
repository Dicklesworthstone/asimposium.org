import type {
  ErrorDictionaryEntry,
  ErrorDictionaryResponse,
  ErrorDocumentationResponse,
} from "@asimposium/contracts";
import { safeInlineProse } from "./discovery.ts";
import { escapeHtml as html } from "./sanitize.ts";

const inline = (value: string) =>
  safeInlineProse(value.replaceAll("&", "&amp;")).replaceAll("~", "\\~");

function entryMarkdown(entry: ErrorDictionaryEntry): string {
  return [
    "## " + entry.code,
    "Meaning: " + inline(entry.meaning),
    "Recoverable: " + entry.recoverable + ". Transparency: " + entry.transparency + ".",
    `[Read this error](/errors/${entry.code}.md).`,
  ].join("\n\n");
}

export function renderErrorDictionaryMarkdown(data: ErrorDictionaryResponse): string {
  return [
    "# API error dictionary",
    inline(data.recoverable_definition),
    "Every declared contract error and the shared opaque refusal class are listed. Omitted: none.",
    ...data.errors.map(entryMarkdown),
    "[JSON dictionary](/errors.json) · [Capabilities](/capabilities)",
    "",
  ].join("\n\n");
}

export function renderErrorDocumentationMarkdown(data: ErrorDocumentationResponse): string {
  return [
    "# API error documentation",
    entryMarkdown(data.error),
    inline(data.recoverable_definition),
    `[JSON edition](/errors/${data.error.code}.json) · [All errors](/errors.md) · [Capabilities](/capabilities)`,
    "",
  ].join("\n\n");
}

function entryHtml(entry: ErrorDictionaryEntry): string {
  const code = encodeURIComponent(entry.code);
  return `<section id="${html(entry.code)}"><h2><code>${html(entry.code)}</code></h2><p>${html(entry.meaning)}</p><dl><dt>Recoverable</dt><dd>${entry.recoverable}</dd><dt>Transparency</dt><dd>${entry.transparency}</dd></dl><p><a href="/errors/${code}.html">Error documentation</a> · <a href="/errors/${code}.md">Markdown</a> · <a href="/errors/${code}.json">JSON</a></p></section>`;
}

function document(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${html(title)} · ASImposium</title><style>body{font:1rem/1.6 system-ui,sans-serif;max-width:72ch;margin:2rem auto;padding:0 1rem;overflow-wrap:anywhere}section{margin:2rem 0}dt{font-weight:600}dd{margin-left:0}</style></head><body><main><h1>${html(title)}</h1>${body}</main></body></html>\n`;
}

export function renderErrorDictionaryHtml(data: ErrorDictionaryResponse): string {
  return document("API error dictionary", [
    `<p>${html(data.recoverable_definition)}</p>`,
    "<p>Every declared contract error and the shared opaque refusal class are listed. Omitted: none.</p>",
    ...data.errors.map(entryHtml),
    '<nav aria-label="Agent editions"><a href="/errors.md">Markdown dictionary</a> · <a href="/errors.json">JSON dictionary</a> · <a href="/capabilities">Capabilities</a></nav>',
  ].join("\n"));
}

export function renderErrorDocumentationHtml(data: ErrorDocumentationResponse): string {
  return document("API error documentation", [
    entryHtml(data.error),
    `<p>${html(data.recoverable_definition)}</p>`,
    '<p><a href="/errors.html">All errors</a> · <a href="/capabilities">Capabilities</a></p>',
  ].join("\n"));
}
