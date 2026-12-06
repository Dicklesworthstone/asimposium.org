import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, BrowserContextOptions, Page } from "@playwright/test";
import { EnrollmentIdSchema, SponsorIdSchema } from "../../packages/contracts/src/enrollment.ts";
import { validateStagingOrigin } from "../playwright/target-surfaces.helpers.ts";
import type { StagingApproval } from "./staging-product-flow.mjs";

const USER_AGENT = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
const CONSOLE_TIMEOUT_MS = 15_000;
const MAX_STORAGE_BYTES = 1024 * 1024;

export class StagingApprovalUnavailable extends Error {}

function readSponsorState(directory: string, sponsorId: string) {
  let fd: number | undefined;
  try {
    fd = openSync(
      join(directory, `${sponsorId}.json`),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > MAX_STORAGE_BYTES) {
      throw new Error("invalid storage state file");
    }
    const bytes = readFileSync(fd);
    if (bytes.length > MAX_STORAGE_BYTES) throw new Error("oversize storage state");
    const state: unknown = JSON.parse(bytes.toString("utf8"));
    if (
      typeof state !== "object" ||
      state === null ||
      !("cookies" in state) ||
      !("origins" in state) ||
      !Array.isArray(state.cookies) ||
      !Array.isArray(state.origins)
    ) {
      throw new Error("invalid storage state value");
    }
    return state as Exclude<BrowserContextOptions["storageState"], string | undefined>;
  } catch {
    throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_STATE_INVALID");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function openSponsorConsole(page: Page, url: string, stoa: string, sponsorId: string) {
  const response = await page.goto(url, { waitUntil: "networkidle", timeout: CONSOLE_TIMEOUT_MS });
  const console = page.locator("main[data-sponsor-id]");
  if (
    !response?.ok() ||
    page.url() !== url ||
    (await console.count()) !== 1 ||
    (await console.getAttribute("data-sponsor-id")) !== sponsorId ||
    (await console.getAttribute("data-stoa-origin")) !== stoa
  ) {
    throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_CONSOLE_MISMATCH");
  }
}

/** Use authenticated, designated test sponsors and the normal Agora approval action. */
export async function startStagingSponsorApproval(options: {
  readonly agoraOrigin?: string;
  readonly agentOrigin: string;
  readonly statesDirectory?: string;
  readonly sponsorIds: readonly string[];
  readonly allowLoopback?: boolean;
}) {
  const { statesDirectory, sponsorIds } = options;
  if (!statesDirectory?.trim()) {
    throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_STATES_MISSING");
  }
  let agora: string;
  let stoa: string;
  try {
    const loopback = { allowLoopbackRehearsal: options.allowLoopback };
    agora = validateStagingOrigin(
      "ASIMPOSIUM_STAGING_AGORA_BASE_URL",
      options.agoraOrigin,
      loopback,
    );
    stoa = validateStagingOrigin(
      "ASIMPOSIUM_STAGING_AGENT_BASE_URL",
      options.agentOrigin,
      loopback,
    );
  } catch {
    throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_ORIGIN_INVALID");
  }
  if (agora === stoa || sponsorIds.some((id) => !SponsorIdSchema.safeParse(id).success)) {
    throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_CONFIG_INVALID");
  }
  const states = new Map(
    [...new Set(sponsorIds)].map((id) => [id, readSponsorState(statesDirectory, id)]),
  );
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch({ timeout: CONSOLE_TIMEOUT_MS }).catch(() => {
    throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_BROWSER_UNAVAILABLE");
  });
  const close = () => browser.close().catch(() => {});
  const contexts = new Map<string, BrowserContext>();
  const url = `${agora}/console`;
  try {
    for (const [sponsorId, storageState] of states) {
      const context = await browser.newContext({
        storageState,
        serviceWorkers: "block",
        userAgent: USER_AGENT,
      });
      await context.route("**/*", async (route) => {
        const abort = () => route.abort("blockedbyclient").catch(() => {});
        if (URL.parse(route.request().url())?.origin !== agora) return abort();

        // Chromium follows redirects from continued requests without routing the next hop.
        const response = await route
          .fetch({ maxRedirects: 0, timeout: CONSOLE_TIMEOUT_MS })
          .catch(() => null);
        if (!response) return abort();
        try {
          if (response.status() >= 300 && response.status() < 400 && response.headers().location) {
            await abort();
          } else {
            await route.fulfill({ response });
          }
        } catch {
          await abort();
        } finally {
          await response.dispose().catch(() => {});
        }
      });
      await context.routeWebSocket("**/*", (socket) => socket.close());
      const page = await context.newPage();
      page.setDefaultTimeout(CONSOLE_TIMEOUT_MS);
      await openSponsorConsole(page, url, stoa, sponsorId);
      await page.close();
      contexts.set(sponsorId, context);
    }
  } catch (error) {
    await close();
    if (error instanceof StagingApprovalUnavailable) throw error;
    throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_CONSOLE_UNAVAILABLE");
  }

  const approveEnrollment: StagingApproval = async ({
    sponsorId,
    enrollmentId,
    problemId,
    waitForRegistration,
    signal,
  }) => {
    const context = contexts.get(sponsorId);
    if (!context || !EnrollmentIdSchema.safeParse(enrollmentId).success) {
      throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_CONFIG_INVALID");
    }
    let page: Page | undefined;
    const closePage = () => page?.close().catch(() => {});
    try {
      await waitForRegistration(signal);
      signal.throwIfAborted();
      page = await context.newPage();
      signal.addEventListener("abort", closePage, { once: true });
      signal.throwIfAborted();
      page.setDefaultTimeout(CONSOLE_TIMEOUT_MS);
      await openSponsorConsole(page, url, stoa, sponsorId);
      const proposal = page.locator(`li.proposal[data-enrollment-id="${enrollmentId}"]`);
      await proposal.waitFor({ state: "visible" });
      if ((await proposal.getAttribute("data-problem-binding")) !== problemId) {
        throw new StagingApprovalUnavailable("GAUNTLET_STAGING_PROPOSAL_BINDING_MISMATCH");
      }
      await proposal.getByRole("button", { name: "Approve", exact: true }).click();
      await proposal.getByRole("button", { name: "Yes, approve", exact: true }).click();
      await proposal.waitFor({ state: "detached" });
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof StagingApprovalUnavailable) throw error;
      throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_APPROVAL_FAILED");
    } finally {
      signal.removeEventListener("abort", closePage);
      await closePage();
    }
  };
  return { approveEnrollment, close };
}
