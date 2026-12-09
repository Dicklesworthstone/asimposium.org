import {
  ARTIFACT_PUBLICATION_INVENTORY_DEFAULT_LIMIT,
  ARTIFACT_PUBLICATIONS_SCHEMA_ID,
  type ArtifactPublicationInventoryQuery,
  ArtifactPublicationInventoryQuerySchema,
  ArtifactPublicationInventorySchema,
  artifactPublicationInventoryPath,
} from "@asimposium/contracts/artifact-publications";
import type { D1Database } from "@cloudflare/workers-types";
import { ArtifactPublicationError } from "./artifact-publication-store.ts";
import { ARTIFACT_READ_AUTHORITY_SQL, type ArtifactActor } from "./artifact-store.ts";
import { checkedD1Rows } from "./public-content.ts";

/** Discover accepted work even when the receipt, original session or a public
 * evidence source is unavailable. This is an owner directory, not permission
 * to publish or retry. Current read authority is evaluated in the same bounded
 * SQL snapshot as the metadata; no storage or screening operation participates. */
export async function listArtifactPublications(
  db: D1Database,
  actor: ArtifactActor,
  origin: string,
  input: ArtifactPublicationInventoryQuery,
  now = Date.now(),
) {
  if (
    !["https://artifacts.asimposium.org", "https://artifacts-staging.asimposium.org"].includes(
      origin,
    )
  )
    throw new ArtifactPublicationError("UNAVAILABLE");
  const query = ArtifactPublicationInventoryQuerySchema.parse(input);
  const limit = Number(query.limit ?? ARTIFACT_PUBLICATION_INVENTORY_DEFAULT_LIMIT);
  const result = await db
    .prepare(`SELECT b.publication_id, b.upload_id, b.problem_id,
      b.evidence_id, b.sha256, b.created_at, j.state
    FROM artifact_publications b JOIN artifact_publication_jobs j USING(publication_id)
    JOIN events e ON e.id = b.event_id AND e.payload_sha256 = b.event_sha256
    WHERE b.fellow_id = ? AND b.sponsor_id = ? AND b.artifact_origin = ?
      AND b.publication_id > ? ${query.upload_id === undefined ? "" : "AND b.upload_id = ?"}
      AND EXISTS (SELECT 1 ${ARTIFACT_READ_AUTHORITY_SQL}
        AND a.upload_id = b.upload_id AND a.fellow_id = ? AND a.sponsor_id = ?
        AND a.problem_id = b.problem_id)
    ORDER BY b.publication_id LIMIT ?`)
    .bind(
      actor.fellowId,
      actor.sponsorId,
      origin,
      query.after ?? "",
      ...(query.upload_id === undefined ? [] : [query.upload_id]),
      actor.credentialId,
      now,
      now,
      now,
      actor.fellowId,
      actor.sponsorId,
      limit + 1,
    )
    .all<{
      publication_id: string;
      upload_id: string;
      problem_id: string;
      evidence_id: string;
      sha256: string;
      created_at: number;
      state: "queued" | "held" | "release-authorized" | "published";
    }>();
  const rows = checkedD1Rows(result);
  const items = rows.slice(0, limit).map((row) => ({
    publication_id: row.publication_id,
    upload_id: row.upload_id,
    problem_id: row.problem_id,
    evidence_id: row.evidence_id,
    sha256: row.sha256,
    created_at: row.created_at,
    delivery: row.state,
    status_path: `/v1/artifact-publications/${row.publication_id}`,
  }));
  const nextAfter = rows.length > limit ? (items.at(-1)?.publication_id ?? null) : null;
  return ArtifactPublicationInventorySchema.parse({
    schema: ARTIFACT_PUBLICATIONS_SCHEMA_ID,
    upload_id: query.upload_id ?? null,
    after: query.after ?? null,
    next_after: nextAfter,
    next_path:
      nextAfter === null
        ? null
        : artifactPublicationInventoryPath({
            after: nextAfter,
            ...(query.upload_id === undefined ? {} : { upload_id: query.upload_id }),
            limit: String(limit),
          }),
    items,
    omitted: nextAfter === null ? [] : ["page_limit"],
  });
}
