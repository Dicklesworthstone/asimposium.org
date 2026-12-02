import { escapeHtml as html } from "./sanitize.ts";

/** Worker HTML needs a document shell. Agora embeds the same escaped fragment
 * in its own layout; it must never embed nested html/head/body elements. */
export function renderErrorReferenceDocument(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${html(title)} · ASImposium</title><style>body{font:1rem/1.6 system-ui,sans-serif;max-width:72ch;margin:2rem auto;padding:0 1rem;overflow-wrap:anywhere}section{margin:2rem 0}dt{font-weight:600}dd{margin-left:0}</style></head><body><main>${body}</main></body></html>\n`;
}
