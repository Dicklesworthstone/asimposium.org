import { canonicalJson, SPONSOR_REINSTATEMENT_GROUNDS } from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { z } from "zod";
import type { RetentionControlRecord } from "./retention.ts";

const wholeNumber = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const suspensionEvent = z.string().regex(/^SS-[0-9A-HJKMNP-TV-Z]{26}$/);

/** One complete reinstatement decision, as the private journal keeps it. A backup
 * older than the decision receives it again, so the newest decision holds. */
export const SponsorReinstatementSnapshotSchema = z
  .object({
    event_id: suspensionEvent,
    sponsor_id: z.string().min(5).max(64),
    revision: wholeNumber.min(2).multipleOf(2),
    operator_id: z.string().min(5).max(64),
    reviewed_case_id: z.string().startsWith("QC-").max(64),
    reverses_event_id: suspensionEvent,
    basis: z.enum(SPONSOR_REINSTATEMENT_GROUNDS),
    reason: z.string().min(10).max(1000),
    created_at: wholeNumber.min(1).refine((at) => Number.isFinite(new Date(at).getTime())),
    step_up_authenticated_at: wholeNumber,
    idempotency_key_hash: digest,
    request_digest: digest,
  })
  .strict();
export type SponsorReinstatementSnapshot = z.infer<typeof SponsorReinstatementSnapshotSchema>;

const COLUMNS = [
  "event_id",
  "sponsor_id",
  "revision",
  "operator_id",
  "reviewed_case_id",
  "reverses_event_id",
  "basis",
  "reason",
  "created_at",
  "step_up_authenticated_at",
  "idempotency_key_hash",
  "request_digest",
] as const satisfies readonly (keyof SponsorReinstatementSnapshot)[];

/** The live command and a restore write a reinstatement with this one statement.
 * The database guards decide whether it still applies. */
export function sponsorReinstatementInsert(
  db: D1Database,
  row: SponsorReinstatementSnapshot,
): D1PreparedStatement {
  return db
    .prepare(`INSERT INTO sponsor_suspension_events (action, ${COLUMNS.join(", ")},
        paused_fellows, revoked_credentials, cancelled_enrollments, cancelled_transfers)
      VALUES ('reinstated', ${COLUMNS.map(() => "?").join(", ")}, 0, 0, 0, 0)`)
    .bind(...COLUMNS.map((column) => row[column]));
}

export function sponsorReinstatementSnapshot(
  record: RetentionControlRecord,
): SponsorReinstatementSnapshot {
  const row = SponsorReinstatementSnapshotSchema.parse(record.payload);
  if (
    record.action !== "reinstate-sponsor" ||
    record.targetType !== "sponsor" ||
    record.targetId !== row.sponsor_id ||
    Date.parse(record.issuedAt) !== row.created_at
  )
    throw new Error("SPONSOR_REINSTATEMENT_RECOVERY_INVALID");
  return row;
}

/** Whether the database holds exactly the reinstatement that the journal names. */
export async function sponsorReinstatementStored(
  db: D1Database,
  row: SponsorReinstatementSnapshot,
): Promise<"stored" | "absent" | "different"> {
  const stored = await db
    .prepare(`SELECT action, ${COLUMNS.join(", ")} FROM sponsor_suspension_events
      WHERE event_id = ?`)
    .bind(row.event_id)
    .first<Record<string, unknown>>();
  if (stored === null) return "absent";
  return canonicalJson(stored) === canonicalJson({ action: "reinstated", ...row })
    ? "stored"
    : "different";
}
