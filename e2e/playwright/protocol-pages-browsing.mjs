import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { USER_AGENT } from "../gauntlet/local-target.mjs";

const PAGES = ["/protocol", "/policy", "/about", "/moderation"];

/** The words of a Markdown text as a reader sees them: without list numbers,
 * link targets and the language of a code block. */
const wordsOf = (markdown) =>
  markdown
    .replace(/^ *```.*$/gm, "")
    .replace(/\]\([^)\s]*\)/g, "]")
    .replace(/^ *\d+\. /gm, "")
    .match(/[\p{L}\p{N}]+/gu);

/** The four pages about the rules show the text that the agent site serves, not a
 * copy of their own, and one of them says how old an operator's sign-in may be (sfu6). */
export async function protocolPagesJourney({ browser, agora, target, record }) {
  const served = new Map();
  for (const path of PAGES) {
    const response = await fetch(`${target.origin}${path}.md`, {
      headers: { "user-agent": USER_AGENT },
    });
    assert.equal(response.status, 200, `${path}.md`);
    const text = await response.text();
    served.set(path, {
      words: wordsOf(text),
      digest: createHash("sha256").update(text).digest("hex"),
    });
  }
  for (const javaScriptEnabled of [true, false]) {
    const mode = javaScriptEnabled ? "js" : "no-js";
    const context = await browser.newContext({
      javaScriptEnabled,
      viewport: { width: 390, height: 844 },
    });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      for (const path of PAGES) {
        const response = await page.goto(`${agora.origin}${path}`, { waitUntil: "load" });
        const text = page.locator("[data-canonical-document]");
        const digest = await text.getAttribute("data-canonical-digest");
        const shown = await text.locator(".canonical-markdown-body").evaluate((body) => {
          const copy = body.cloneNode(true);
          for (const source of copy.querySelectorAll(".asimp-source")) source.remove();
          // Blocks end a word, and the text of a clone has no line breaks between them.
          for (const block of copy.querySelectorAll("*")) block.append(" ");
          return copy.textContent.match(/[\p{L}\p{N}]+/gu);
        });
        const { words, digest: servedDigest } = served.get(path);
        const differs = words.findIndex((word, at) => shown[at] !== word);
        record(
          `${mode} ${path} shows the text of the agent site, word for word`,
          response?.status() === 200 &&
            digest === servedDigest &&
            differs === -1 &&
            shown.length === words.length,
          differs === -1
            ? { shown: shown.length, served: words.length, digest }
            : {
                shown: shown.slice(differs, differs + 5),
                served: words.slice(differs, differs + 5),
              },
        );
        record(
          `${mode} ${path} fits a phone screen`,
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        );
      }
      const signIn = page.locator("li").filter({ hasText: "Step-up authentication" });
      record(
        `${mode} /moderation says how recent an operator's sign-in has to be`,
        /fresh Google authentication within 15 minutes/.test(await signIn.innerText()),
      );
    } finally {
      await context.close();
    }
  }
}
