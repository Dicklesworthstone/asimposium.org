import { ProtocolAckResponseSchema } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { FELLOW_BINDING_FROM_SQL, fellowBindingParams } from "../directives/active-source.ts";
import type { FellowCredentialBinding } from "./service.ts";

export class ProtocolAckAuthorityChangedError extends Error {
  constructor() {
    super("Protocol acknowledgment authority changed");
  }
}

/** One Fellow explicitly acknowledges one digest once. The unique key already
 * supplies the natural retry identity; no new idempotency-key requirement is
 * introduced. A no-op conflict update returns the original receipt atomically
 * without replacing its timestamp. The authority predicate also guards retries,
 * so an old receipt is never a credential bypass. Acknowledgment grants no
 * scientific-write permission and remains available during suspicious review. */
export async function recordProtocolAcknowledgment(
  db: D1Database,
  binding: FellowCredentialBinding,
  digest: string,
  acknowledgedAt: string,
) {
  const receipt = await db
    .prepare(`INSERT INTO fellow_protocol_acks
      (fellow_id, protocol_digest, acknowledged_at)
      SELECT f.fellow_id, ?7, ?8 ${FELLOW_BINDING_FROM_SQL}
      ON CONFLICT(fellow_id, protocol_digest) DO UPDATE
        SET acknowledged_at = fellow_protocol_acks.acknowledged_at
      RETURNING fellow_id, protocol_digest, acknowledged_at`)
    .bind(...fellowBindingParams(binding, null), digest, acknowledgedAt)
    .first<{ fellow_id: string; protocol_digest: string; acknowledged_at: string }>();
  if (receipt === null) throw new ProtocolAckAuthorityChangedError();
  if (receipt.fellow_id !== binding.fellowId || receipt.protocol_digest !== digest)
    throw new Error("Protocol acknowledgment receipt does not match its request");
  return ProtocolAckResponseSchema.parse({ acknowledged: true, ...receipt });
}
