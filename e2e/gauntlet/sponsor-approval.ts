import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, BrowserContextOptions, Page } from "@playwright/test";
import {
  EnrollmentIdSchema,
  EnrollmentProblemBindingSchema,
  SponsorIdSchema,
} from "../../packages/contracts/src/enrollment.ts";
import {
  LOOPBACK_HOSTNAMES,
  validateStagingOrigin,
} from "../playwright/target-surfaces.helpers.ts";
import { GAUNTLET_REQUIRED_ATTEMPTS } from "./scorecard.ts";
import type { StagingApproval } from "./staging-product-flow.mjs";

const USER_AGENT = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
const CONSOLE_TIMEOUT_MS = 15_000;
const PROPOSAL_REFRESH_MS = 20_000;
const MAX_STORAGE_BYTES = 1024 * 1024;

export class StagingApprovalUnavailable extends Error {}

/** What the browser said, without its call log: that one repeats page content. */
const reason = (error: unknown): ErrorOptions => ({
  cause: (error instanceof Error ? error.message : String(error)).split("\n", 1)[0]?.slice(0, 200),
});

interface ApprovalEntry {
  readonly enrollment_id: string;
  readonly sponsor_id: string;
  readonly problem_id: string;
}

export function parseSponsorApprovalRoster(input: unknown) {
  if (typeof input !== "object" || input === null || Object.keys(input).length !== 2) return;
  const { agent_origin, approvals } = input as Record<string, unknown>;
  if (
    typeof agent_origin !== "string" ||
    agent_origin.length === 0 ||
    agent_origin.length > 256 ||
    !Array.isArray(approvals) ||
    approvals.length === 0 ||
    approvals.length > GAUNTLET_REQUIRED_ATTEMPTS
  )
    return;
  const entries: ApprovalEntry[] = [];
  const ids = new Set<string>();
  for (const entry of approvals as unknown[]) {
    if (typeof entry !== "object" || entry === null || Object.keys(entry).length !== 3) return;
    const { enrollment_id, sponsor_id, problem_id } = entry as Record<string, unknown>;
    const enrollment = EnrollmentIdSchema.safeParse(enrollment_id);
    const sponsor = SponsorIdSchema.safeParse(sponsor_id);
    const problem = EnrollmentProblemBindingSchema.safeParse(problem_id);
    if (!enrollment.success || !sponsor.success || !problem.success || ids.has(enrollment.data))
      return;
    ids.add(enrollment.data);
    entries.push({
      enrollment_id: enrollment.data,
      sponsor_id: sponsor.data,
      problem_id: problem.data,
    });
  }
  return { agent_origin, approvals: entries };
}

function readSponsorState(directory: string, sponsorId: string) {
  let fd: number | undefined;
  try {
    fd = openSync(
      join(directory, `${sponsorId}.json`),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    const owner = process.geteuid?.();
    if (
      !stat.isFile() ||
      (owner !== undefined && stat.uid !== owner) ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > MAX_STORAGE_BYTES
    ) {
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

function proposalSelector(enrollmentId: string) {
  return `li.proposal[data-enrollment-id="${enrollmentId}"]`;
}

async function approveProposal(page: Page, enrollmentId: string, problemId: string) {
  const proposal = page.locator(proposalSelector(enrollmentId));
  if ((await proposal.getAttribute("data-problem-binding")) !== problemId) {
    throw new StagingApprovalUnavailable("GAUNTLET_STAGING_PROPOSAL_BINDING_MISMATCH");
  }
  await proposal.getByRole("button", { name: "Approve", exact: true }).click();
  await proposal.getByRole("button", { name: "Yes, approve", exact: true }).click();
  await proposal.waitFor({ state: "detached" });
}

/** Use authenticated, designated test sponsors and the normal Agora approval action. */
export async function startStagingSponsorApproval(options: {
  readonly agoraOrigin?: string;
  readonly agentOrigin: string;
  readonly statesDirectory?: string;
  readonly sponsorIds: readonly string[];
  readonly allowLoopback?: boolean;
  readonly signal?: AbortSignal;
}) {
  const { statesDirectory, sponsorIds, signal } = options;
  signal?.throwIfAborted();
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
  const { chromium, errors } = await import("@playwright/test");
  // The standalone approval process needs the same browser as the local
  // rehearsal. Never pass the override through to a hosted sponsor session.
  const executablePath =
    options.allowLoopback &&
    [agora, stoa].every((origin) => LOOPBACK_HOSTNAMES.has(new URL(origin).hostname))
      ? process.env.ASIMPOSIUM_CHROMIUM_EXECUTABLE
      : undefined;
  const browser = await chromium
    .launch({
      timeout: CONSOLE_TIMEOUT_MS,
      ...(executablePath ? { executablePath } : {}),
    })
    .catch(() => {
      throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_BROWSER_UNAVAILABLE");
    });
  const close = () => browser.close().catch(() => {});
  const contexts = new Map<string, BrowserContext>();
  const url = `${agora}/console`;
  signal?.addEventListener("abort", close, { once: true });
  try {
    signal?.throwIfAborted();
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
    signal?.throwIfAborted();
    if (error instanceof StagingApprovalUnavailable) throw error;
    throw new StagingApprovalUnavailable(
      "GAUNTLET_STAGING_SPONSOR_CONSOLE_UNAVAILABLE",
      reason(error),
    );
  } finally {
    signal?.removeEventListener("abort", close);
  }

  async function withSponsorPage(
    sponsorId: string,
    signal: AbortSignal,
    approve: (page: Page) => Promise<void>,
  ) {
    const context = contexts.get(sponsorId);
    if (!context) {
      throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_CONFIG_INVALID");
    }
    let page: Page | undefined;
    const closePage = () => page?.close().catch(() => {});
    try {
      signal.throwIfAborted();
      page = await context.newPage();
      signal.addEventListener("abort", closePage, { once: true });
      signal.throwIfAborted();
      page.setDefaultTimeout(CONSOLE_TIMEOUT_MS);
      await openSponsorConsole(page, url, stoa, sponsorId);
      await approve(page);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof StagingApprovalUnavailable) throw error;
      throw new StagingApprovalUnavailable(
        "GAUNTLET_STAGING_SPONSOR_APPROVAL_FAILED",
        reason(error),
      );
    } finally {
      signal.removeEventListener("abort", closePage);
      await closePage();
    }
  }

  const approveEnrollment: StagingApproval = async ({
    sponsorId,
    enrollmentId,
    problemId,
    waitForRegistration,
    signal,
  }) => {
    if (!EnrollmentIdSchema.safeParse(enrollmentId).success) {
      throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_CONFIG_INVALID");
    }
    try {
      await waitForRegistration(signal);
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
    await withSponsorPage(sponsorId, signal, async (page) => {
      await page.locator(proposalSelector(enrollmentId)).waitFor({ state: "visible" });
      await approveProposal(page, enrollmentId, problemId);
    });
  };

  async function approveRoster(
    entries: readonly ApprovalEntry[],
    signal: AbortSignal,
    onWatching: () => void,
  ) {
    const sponsorIds = new Set(entries.map((entry) => entry.sponsor_id));
    let waitingForConsole = sponsorIds.size;
    const workers = [...sponsorIds].map((sponsorId) =>
      withSponsorPage(sponsorId, signal, async (page) => {
        const remaining = new Map(
          entries
            .filter((entry) => entry.sponsor_id === sponsorId)
            .map((entry) => [entry.enrollment_id, entry.problem_id]),
        );
        waitingForConsole--;
        if (waitingForConsole === 0) onWatching();
        while (remaining.size > 0) {
          const selectors = [...remaining.keys()].map(proposalSelector).join(",");
          let enrollmentId: string | null;
          try {
            enrollmentId = await page
              .locator(selectors)
              .first()
              .getAttribute("data-enrollment-id", { timeout: PROPOSAL_REFRESH_MS });
          } catch (error) {
            if (!(error instanceof errors.TimeoutError)) throw error;
            // The console's automatic refresh pauses when Chromium hides a tab.
            await openSponsorConsole(page, url, stoa, sponsorId);
            continue;
          }
          const problemId = enrollmentId === null ? undefined : remaining.get(enrollmentId);
          if (enrollmentId === null || problemId === undefined) {
            throw new StagingApprovalUnavailable("GAUNTLET_STAGING_SPONSOR_APPROVAL_FAILED");
          }
          await approveProposal(page, enrollmentId, problemId);
          remaining.delete(enrollmentId);
        }
      }),
    );
    await Promise.all(workers);
    signal.throwIfAborted();
  }

  return { approveEnrollment, approveRoster, close };
}
