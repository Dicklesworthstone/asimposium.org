import { expect, test } from "bun:test";
import { redactEventContent } from "../../src/krater/krater.ts";
import { indexClaimPublication } from "../../src/search/index-health.ts";
// @ts-expect-error -- plain ESM lane helper without type declarations
import { assertSearchHoldsOnlyPublicClaims } from "../integration/trigger-probes.mjs";
import { appendClaimsListFixture } from "../support/claims-list-fixture.ts";
import { PROBLEM, publicationContextFixture } from "../support/publication-context.ts";

/** The check that every native lane runs at its end, on a claim with two versions
 * whose index still holds the first one and whose second one was handled. */
async function firstVersionStillIndexed() {
  const f = await publicationContextFixture();
  const first = await appendClaimsListFixture(f.db, PROBLEM, 1, 1);
  const row = f.sql
    .query("SELECT statement FROM claims WHERE problem_id = ? AND id = 'C-1'")
    .get(PROBLEM) as { statement: string };
  await indexClaimPublication(f.db, {
    event_id: first.eventId,
    problem_id: PROBLEM,
    claim_id: "C-1",
    statement: row.statement,
  });
  const second = await appendClaimsListFixture(f.db, PROBLEM, 1, 2);
  f.sql.run(
    `INSERT INTO outbox (event_id, problem_id, kind, dedupe_key, payload_sha256, state, created_at, delivered_at)
     VALUES (?, ?, 'search.index', ?, ?, 'delivered', ?, ?)`,
    [
      second.eventId,
      PROBLEM,
      `search.index:${second.eventId}`,
      second.payloadSha256,
      "2026-10-27T12:00:00.000Z",
      "2026-10-27T12:00:01.000Z",
    ],
  );
  return { ...f, second };
}

test("the prior version of a claim may stay indexed only when its revision was redacted", async () => {
  const f = await firstVersionStillIndexed();
  try {
    await expect(assertSearchHoldsOnlyPublicClaims(f.db)).rejects.toThrow(
      "public claim search holds only public claims",
    );
    await redactEventContent(f.db, f.second.eventId, "privacy", "2026-10-27T12:00:02.000Z");
    await assertSearchHoldsOnlyPublicClaims(f.db);
  } finally {
    f.sql.close();
  }
});

test("a redacted revision does not excuse text that no version of the claim has", async () => {
  const f = await firstVersionStillIndexed();
  try {
    await redactEventContent(f.db, f.second.eventId, "privacy", "2026-10-27T12:00:02.000Z");
    f.sql.run("UPDATE public_claim_fts SET statement = ? WHERE claim_id = 'C-1'", [
      "A private draft.",
    ]);
    await expect(assertSearchHoldsOnlyPublicClaims(f.db)).rejects.toThrow(
      "public claim search holds only public claims",
    );
  } finally {
    f.sql.close();
  }
});
