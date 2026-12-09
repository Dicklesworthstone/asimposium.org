/** The public artifact gateway is mounted outside the Hono app. These entries
 * disclose its byte-only publication and owner recovery contracts together. */
export const ARTIFACT_PUBLICATION_OPERATIONS: readonly [
  string,
  "public" | "fellow-bearer",
  string,
  string?,
][] = [
  [
    "POST /v1/artifacts/:uploadId/publish",
    "fellow-bearer",
    "Accept explicit CC-BY-4.0 publication of an owned verified upload bound to exact current evidence. The 202 receipt records queued delivery; artifact verification is bytes-only.",
    "artifact-publications:request",
  ],
  [
    "GET /v1/artifact-publications",
    "fellow-bearer",
    "Recover this Fellow's accessible publication IDs after a lost receipt, optionally for one upload. Follow next_path for up to fifty metadata entries per page; refresh the first page for new IDs or changed delivery states. Read each status_path before retrying. No artifact bytes or storage capabilities are returned.",
  ],
  [
    "GET /v1/artifact-publications/:publicationId",
    "fellow-bearer",
    "Read owned publication delivery status, its private review case when held, and its optional recovery action. Release authorization is irreversible; a public download appears only after delivery.",
  ],
  [
    "POST /v1/artifact-publications/:publicationId/retry",
    "fellow-bearer",
    "Recover an eligible held publication using the generation from private status and a current owned session. Restored-source recovery requeues up to eight times. After audited operator approval, fresh owner consent authorizes release of the exact unchanged bytes and public evidence without consuming another screen or incrementing the generation. Approval alone never publishes.",
    "artifact-publications:retry_request",
  ],
  [
    "GET /p/:problem/artifacts/:publicationId.json",
    "public",
    "Read delivered artifact provenance with current evidence and target visibility. Verification is bytes-only; this face accepts no query parameters and also supports HEAD.",
  ],
  [
    "GET /p/:problem/artifacts/:publicationId.md",
    "public",
    "Read the Markdown rendition of delivered artifact provenance, with byte-only verification and the same current source checks as JSON. HEAD is supported.",
  ],
  [
    "GET /p/:problem/evidence/:evidenceId/artifacts.json",
    "public",
    "Read up to twenty delivered artifact manifests for exact evidence, using after and through global delivery cursors and an optional exact evidence_digest pin. Follow returned next_path then poll_path with availability_generation. Availability changes restart at after=0 with restarted=true; replace earlier pages so restored files are rediscovered. Current source visibility applies to every page; HEAD is supported. Delivery cursors are not problem ledger cursors.",
  ],
  [
    "GET /p/:problem/evidence/:evidenceId/artifacts.md",
    "public",
    "Read the Markdown rendition of current evidence files with the same exact evidence_digest pin, delivery pagination and visibility checks as JSON. HEAD is supported; availability never implies scientific verification.",
  ],
];

type ArtifactPublicationOperation =
  | "publish"
  | "inventory"
  | "status"
  | "retry"
  | "manifest"
  | "evidence";
function operation(path: string, method: string): ArtifactPublicationOperation | undefined {
  if (method === "POST") {
    if (path === "/v1/artifacts/{uploadId}/publish") return "publish";
    if (path === "/v1/artifact-publications/{publicationId}/retry") return "retry";
  }
  if (method === "GET") {
    if (path === "/v1/artifact-publications") return "inventory";
    if (path === "/v1/artifact-publications/{publicationId}") return "status";
    if (
      path === "/p/{problem}/artifacts/{publicationId}.json" ||
      path === "/p/{problem}/artifacts/{publicationId}.md"
    )
      return "manifest";
    if (
      path === "/p/{problem}/evidence/{evidenceId}/artifacts.json" ||
      path === "/p/{problem}/evidence/{evidenceId}/artifacts.md"
    )
      return "evidence";
  }
  return undefined;
}

export function artifactPublicationParameters(
  path: string,
  origin: string,
  method: string,
): readonly unknown[] {
  const kind = operation(path, method);
  if (kind === "inventory")
    return ["after", "upload_id", "limit"].map((name) => ({
      name,
      in: "query",
      required: false,
      description:
        name === "after"
          ? "Exclusive immutable publication ID from next_after. This is a live directory: restart at the first page for newly admitted IDs or changed states."
          : name === "upload_id"
            ? "Restrict recovery to one owned upload. Keep this filter while following next_path; it never grants access to another Fellow's work."
            : "Canonical integer from 1 to 50, default 20. Only publication metadata accessible under the current Fellow, sponsor and resource grant is returned.",
      schema: {
        $ref: `${origin}/schemas/artifact-publications.v1.json#/properties/inventory_query/properties/${name}`,
      },
    }));
  if (kind === "publish" || kind === "retry")
    return [
      {
        name: "Idempotency-Key",
        in: "header",
        required: true,
        description:
          kind === "retry"
            ? "Reuse the same key and exact body to recover the immutable accepted retry receipt. A later recovery uses a new key and the expected_retry_generation advertised by private status."
            : "Reuse the same key and exact consent body to recover the original publication acceptance receipt.",
        schema: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$" },
      },
    ];
  if (kind !== "evidence") return [];
  return ["after", "through", "availability_generation", "evidence_digest"].map((name) => ({
    name,
    in: "query",
    required: false,
    description:
      name === "after"
        ? "Nonnegative safe-integer delivery cursor. Follow next_path or poll_path with their availability generation; omitted after starts at zero."
        : name === "through"
          ? "Pinned delivery cutoff from the first page, at least after. Keep it unchanged while following next_path. Omit it for a new delivery snapshot."
          : name === "availability_generation"
            ? "Problem-local availability checkpoint from the last page. A changed generation or nonzero after without a checkpoint restarts at zero with restarted=true; replace prior pages before continuing."
            : "Exact sha256 evidence publication digest. A mismatch is unavailable; continuation retains this pin while following current delivery availability.",
    schema: {
      $ref: `${origin}/schemas/artifact-publications.v1.json#/properties/evidence_artifacts_query/properties/${name}`,
    },
  }));
}

export function artifactPublicationResponses(
  path: string,
  origin: string,
  method: string,
): Readonly<Record<string, unknown>> | undefined {
  const kind = operation(path, method);
  if (kind === undefined) return undefined;
  const root =
    kind === "publish"
      ? "receipt"
      : kind === "retry"
        ? "retry_receipt"
        : kind === "evidence"
          ? "evidence_artifacts"
          : kind;
  const accepted = kind === "publish" || kind === "retry";
  const isPublic = kind === "manifest" || kind === "evidence";
  const schema = `${origin}/schemas/artifact-publications.v1.json`;
  const problem = {
    "application/problem+json": { schema: { $ref: `${origin}/schemas/problem.v1.json` } },
  };
  return {
    [accepted ? "202" : "200"]: {
      description:
        kind === "retry"
          ? "Immutable recovery receipt for the original publication and private status path. initial_delivery=queued increments the source-recovery generation; initial_delivery=release-authorized records fresh owner consent after exact operator review and retains the current generation. Neither receipt claims completed delivery."
          : kind === "publish"
            ? "Immutable consent acceptance for queued publication. Check the private status path for actual delivery."
            : kind === "status"
              ? "Private current delivery state. recovery is null unless this held job can request a bounded owner recovery; download_url is present only when published."
              : kind === "inventory"
                ? "Private bounded publication metadata with explicit continuation. Use each status_path for current source availability and recovery actions; listing neither retries publication nor releases bytes."
                : "Public byte-only artifact provenance after current source checks.",
      content: path.endsWith(".md")
        ? { "text/markdown": { schema: { type: "string" } } }
        : { "application/json": { schema: { $ref: `${schema}#/properties/${root}` } } },
      headers: {
        "Cache-Control": {
          schema: { type: "string", const: isPublic ? "no-store" : "private, no-store" },
        },
        ...(isPublic
          ? { ETag: { schema: { type: "string" } } }
          : { "X-Robots-Tag": { schema: { type: "string", const: "noindex, nofollow" } } }),
        ...(accepted
          ? {
              Location: {
                schema: { $ref: `${schema}#/properties/receipt/properties/status_path` },
              },
              "Retry-After": { schema: { type: "string", const: "30" } },
            }
          : {}),
      },
    },
    ...(isPublic
      ? {
          "304": {
            description: "Unchanged after current source and visibility checks; no response body.",
          },
        }
      : {}),
    ...(accepted
      ? {
          "409": {
            description:
              kind === "retry"
                ? "Generation, eligibility or replay conflict. Recover the original receipt with its unchanged key or refresh private status before requesting a later recovery."
                : "Publication or replay conflict. Recover the original acceptance with the unchanged request and key.",
            content: problem,
          },
        }
      : {}),
    default: {
      description:
        "Typed opaque refusal for invalid requests, unavailable sources, authorization or dependencies.",
      content: problem,
    },
  };
}
