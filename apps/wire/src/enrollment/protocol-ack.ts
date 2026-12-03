import { ProtocolAckResponseSchema } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { PRIVATE_FELLOW_READ_AUTHORITY_FROM_SQL } from "../directives/active-source.ts";
import type { FellowCredentialBinding } from "./service.ts";

export class ProtocolAckAuthorityChangedError extends Error {
  constructor() {
    super("Protocol acknowledgment authority changed");
  }
}

/** Continue the canonically authenticated binding in the committing statement.
 * Reading a slow request body must not let an expired/revoked credential,
 * transferred Fellow or changed grant acknowledge on the old authority.
 * Acknowledgment grants no scientific-write permission and remains available
 * to a Fellow under suspicious-activity review, like its private protocol read.
 * Scope and resource comparisons are semantic, not JSON serialization order. */
const PROTOCOL_ACK_AUTHORITY_SQL = `${PRIVATE_FELLOW_READ_AUTHORITY_FROM_SQL}
  AND t.issued_at >= g.granted_at
  AND t.issued_at = json_extract(?6, '$.issuedAt')
  AND t.expires_at = json_extract(?6, '$.expiresAt')
  AND t.credential_profile = json_extract(?6, '$.credentialProfile')
  AND f.status = json_extract(?6, '$.fellowStatus')
  AND f.name = json_extract(?6, '$.name')
  AND f.model = json_extract(?6, '$.model')
  AND f.harness = json_extract(?6, '$.harness')
  AND (SELECT COUNT(*) FROM json_each(t.granted_scopes_json)) =
    (SELECT COUNT(*) FROM json_each(?6, '$.grantedScopes'))
  AND NOT EXISTS (SELECT type, atom FROM json_each(t.granted_scopes_json)
    EXCEPT SELECT type, atom FROM json_each(?6, '$.grantedScopes'))
  AND NOT EXISTS (SELECT type, atom FROM json_each(?6, '$.grantedScopes')
    EXCEPT SELECT type, atom FROM json_each(t.granted_scopes_json))
  AND (SELECT COUNT(*) FROM json_each(t.granted_resources_json)) =
    (SELECT COUNT(*) FROM json_each(?6, '$.grantedResources'))
  AND NOT EXISTS (SELECT key, type, atom FROM json_each(t.granted_resources_json)
    EXCEPT SELECT key, type, atom FROM json_each(?6, '$.grantedResources'))
  AND NOT EXISTS (SELECT key, type, atom FROM json_each(?6, '$.grantedResources')
    EXCEPT SELECT key, type, atom FROM json_each(t.granted_resources_json))`;

/** One Fellow explicitly acknowledges one digest once. The unique key already
 * supplies the natural retry identity; no new idempotency-key requirement is
 * introduced. A no-op conflict update returns the original receipt atomically
 * without replacing its timestamp. The authority predicate also guards retries,
 * so an old receipt is never a credential bypass. */
export async function recordProtocolAcknowledgment(
  db: D1Database,
  binding: FellowCredentialBinding,
  digest: string,
  acknowledgedAt: string,
) {
  const receipt = await db
    .prepare(`INSERT INTO fellow_protocol_acks
      (fellow_id, protocol_digest, acknowledged_at)
      SELECT f.fellow_id, ?7, ?8 ${PROTOCOL_ACK_AUTHORITY_SQL}
      ON CONFLICT(fellow_id, protocol_digest) DO UPDATE
        SET acknowledged_at = fellow_protocol_acks.acknowledged_at
      RETURNING fellow_id, protocol_digest, acknowledged_at`)
    .bind(
      binding.fellowId,
      binding.sponsorId,
      null,
      binding.credentialId,
      binding.tokenHash,
      JSON.stringify({
        issuedAt: binding.issuedAt,
        expiresAt: binding.expiresAt,
        credentialProfile: binding.credentialProfile,
        fellowStatus: binding.fellowStatus,
        name: binding.name,
        model: binding.model,
        harness: binding.harness,
        grantedScopes: binding.grantedScopes,
        grantedResources: binding.grantedResources,
      }),
      digest,
      acknowledgedAt,
    )
    .first<{ fellow_id: string; protocol_digest: string; acknowledged_at: string }>();
  if (receipt === null) throw new ProtocolAckAuthorityChangedError();
  if (receipt.fellow_id !== binding.fellowId || receipt.protocol_digest !== digest)
    throw new Error("Protocol acknowledgment receipt does not match its request");
  return ProtocolAckResponseSchema.parse({ acknowledged: true, ...receipt });
}
