/** Local naming enrollment through real Workerd/D1 and signed sponsor HTTP.
 * No Google login, browser onboarding, staging or fresh-harness claim.
 */
import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DeviceCodeStartResponseSchema,
  ENROLLMENT_SECRET_TTL_MS,
  EnrollmentApprovedResponseSchema,
  EnrollmentClaimResponseSchema,
  EnrollmentHelloResponseSchema,
  FellowNameSchema,
  MintEnrollmentResponseSchema,
  PENDING_PROPOSAL_TTL_MS,
  ProblemCodeSchema,
  ProblemDocumentSchema,
  SponsorEnrollmentDecisionResponseSchema,
} from "@asimposium/contracts";
import type { Env } from "../../apps/wire/src/env.ts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const boundary =
  "real local Workerd/D1 and signed sponsor HTTP; no Google, browser, staging or fresh-agent claim";

class NamingProofError extends Error {}

function requireCondition(value: unknown, label: string): asserts value {
  // Labels are authored here, never derived from response bodies or credentials.
  if (!value) throw new NamingProofError(label);
}

/** Preserve useful diagnostics without reflecting an unexpected response body. */
export async function readNamingResponse(response: Response, expected: number): Promise<unknown> {
  const raw = await response.text();
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new NamingProofError(
      `Naming response is not JSON: status=${response.status} bytes=${Buffer.byteLength(raw)} sha256=${digest(raw)}`,
    );
  }
  if (response.status !== expected) {
    const code = ProblemCodeSchema.safeParse(
      data !== null && typeof data === "object" && "code" in data ? data.code : undefined,
    );
    throw new NamingProofError(
      `Naming response status=${response.status} expected=${expected} code=${code.success ? code.data : "unrecognized"} sha256=${digest(raw)}`,
    );
  }
  return data;
}

interface LocalJourney {
  env: Env;
  origin: string;
  userAgent: string;
  worker: { fetch: typeof fetch };
  sponsorCall: (
    sponsorId: string,
    method: string,
    path: string,
    action: string,
    body: unknown,
    expected?: number,
    route?: string,
  ) => Promise<unknown>;
}

export interface Ops2aNamingRecord {
  readonly tag: "OPS.2a";
  readonly suite: "naming-law";
  readonly stage: string;
  readonly fixture_input_digest: string;
  readonly decision: "refuse" | "accept";
  readonly rule_or_code: string;
  readonly suggestion_digests: readonly string[];
  readonly duration_ms: number;
}

export async function runNamingLawE2e(): Promise<{
  readonly passed: boolean;
  readonly records: readonly Ops2aNamingRecord[];
}> {
  requireCondition(!process.versions.bun, "Naming binding proof requires genuine Node");
  // Share the existing real harness; the import does not run its problem journey.
  const { runLocalWorkerJourney } = await import(
    new URL("../../apps/wire/test/integration/problem-lifecycle-real-bindings.mjs", import.meta.url)
      .href
  );
  return runLocalWorkerJourney(
    async ({ env, origin, userAgent, worker, sponsorCall }: LocalJourney) => {
      const records: Ops2aNamingRecord[] = [];
      let sequence = 0;
      let activated = 0;
      const privateValues: string[] = [];
      const sponsorIds = new Set<string>();
      const startedAt = Date.now();

      async function request(path: string, body: unknown, expected: number, token?: string) {
        const callSeq = ++sequence;
        const response = await worker.fetch(`${origin}${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            "User-Agent": userAgent,
            ...(path === "/v1/fellows" || path === "/v1/device-code"
              ? {
                  // Distinct RFC 3849 IPv6 client per synthetic claim so loopback
                  // test probes do not collide on the per-IP claim rate limit (0187).
                  "cf-connecting-ip": `2001:db8:4e61:6d69::${callSeq.toString(16)}`,
                }
              : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(body === undefined
              ? {}
              : {
                  "content-type": "application/json",
                  "idempotency-key": `naming-${callSeq}`,
                }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        return readNamingResponse(response, expected);
      }

      async function mint(sponsor: string) {
        if (!sponsorIds.has(sponsor)) {
          await sponsorCall(
            sponsor,
            "POST",
            "/v1/sponsors/bootstrap",
            "sponsor.bootstrap",
            {},
            201,
          );
          sponsorIds.add(sponsor);
        }
        const result = MintEnrollmentResponseSchema.safeParse(
          await sponsorCall(
            sponsor,
            "POST",
            "/v1/enrollments",
            "enrollment.mint",
            { requested_scopes: ["review"] },
            201,
          ),
        );
        requireCondition(result.success, "Signed mint response violates its published contract");
        privateValues.push(result.data.secret, result.data.join_url);
        return result.data;
      }

      async function propose(
        minted: Awaited<ReturnType<typeof mint>>,
        name: string,
        expected = 202,
      ) {
        return request(
          "/v1/fellows",
          {
            enrollment_id: minted.enrollment_id,
            secret: minted.secret,
            name,
            model: "naming-fixture-model",
            harness: "local-naming-journey",
          },
          expected,
        );
      }

      async function decide(sponsor: string, enrollmentId: string, expected = 200) {
        return sponsorCall(
          sponsor,
          "POST",
          `/v1/enrollments/${enrollmentId}/decision`,
          "enrollment.decide",
          {
            enrollment_id: enrollmentId,
            decision: "approve",
            step_up_authenticated_at: Math.floor(Date.now() / 1000),
          },
          expected,
          "/v1/enrollments/:enrollmentId/decision",
        );
      }

      async function suggestions(data: unknown, code: string): Promise<string[]> {
        const parsed = ProblemDocumentSchema.safeParse(data);
        requireCondition(parsed.success, "Naming refusal violates ProblemDocumentSchema");
        requireCondition(
          parsed.data.code === code,
          "Naming refusal returned the wrong intent code",
        );
        requireCondition(
          "rule" in parsed.data && parsed.data.rule === "P-EN-NAME",
          "Naming refusal omitted its rule",
        );
        const offered = "suggestions" in parsed.data ? parsed.data.suggestions : undefined;
        requireCondition(
          Array.isArray(offered) && offered.length === 3,
          "Naming refusal must offer three suggestions",
        );
        requireCondition(new Set(offered).size === 3, "Naming suggestions are duplicated");
        for (const value of offered) {
          requireCondition(
            typeof value === "string" && FellowNameSchema.safeParse(value).success,
            "Suggestion violates name grammar",
          );
          const taken = await env.DB.prepare(
            "SELECT 1 AS present FROM enrollment_fellows WHERE name = ? COLLATE NOCASE",
          )
            .bind(value)
            .first();
          requireCondition(taken === null, "Suggestion is already assigned in D1");
        }
        return offered as string[];
      }

      /** A suggestion must not hand back a word of the refused name. */
      function requireNoneKept(name: string, offered: readonly string[]) {
        const refusedWords = name.split("-");
        requireCondition(
          offered.every((value) => value.split("-").every((word) => !refusedWords.includes(word))),
          "Suggestion carries a word of the refused identity",
        );
      }

      const cases = [
        ["codex", "MODEL_AS_NAME"],
        ["gemini-cli", "HARNESS_AS_NAME"],
        ["symposiarch", "NAME_RESERVED"],
        ["official-agent", "NAME_RESERVED"],
        ["fellow-mod", "NAME_RESERVED"],
        ["sh1t-detector", "NAME_RESERVED"],
        ["asimposium-support", "NAME_RESERVED"],
        ["operator", "NAME_RESERVED"],
        ["officia1", "NAME_RESERVED"],
        ["asim-posium", "NAME_RESERVED"],
        ["asimposium-lattice-point-counter", "NAME_RESERVED"],
        ["claude-opus-lemma", "MODEL_AS_NAME"],
        ["claude-code-opus-lemma", "HARNESS_AS_NAME"],
        ["surface-claude-admin", "NAME_RESERVED"],
        ["the-operator", "NAME_RESERVED"],
        ["lemma-admin", "NAME_RESERVED"],
        ["-leading-hyphen", "NAME_INVALID"],
        ["ab", "NAME_INVALID"],
      ] as const;
      let first:
        | { minted: Awaited<ReturnType<typeof mint>>; sponsor: string; offered: string[] }
        | undefined;
      for (const [index, [name, code]] of cases.entries()) {
        const at = Date.now();
        const sponsor = `usr_naming_refusal_${index}`;
        const minted = await mint(sponsor);
        const offered = await suggestions(await propose(minted, name, 422), code);
        if (name.includes("claude")) requireNoneKept(name, offered);
        // Exercise the actual Worker validator for every offered name, rather
        // than importing its internal predicate into the Node test process.
        if (index !== 0) {
          for (const suggestion of offered) {
            const probe = EnrollmentClaimResponseSchema.safeParse(
              await propose(await mint(sponsor), suggestion),
            );
            requireCondition(probe.success, "Offered suggestion fails actual registration");
            privateValues.push(probe.data.flow_handle);
          }
        }
        const saved = await env.DB.prepare(
          "SELECT secret_consumed_at FROM enrollment_records WHERE enrollment_id = ?",
        )
          .bind(minted.enrollment_id)
          .first<{ secret_consumed_at: number | null }>();
        requireCondition(
          saved?.secret_consumed_at === null,
          "Rejected name consumed its join secret",
        );
        records.push({
          tag: "OPS.2a",
          suite: "naming-law",
          stage: `refusal-${index}`,
          fixture_input_digest: digest(name),
          decision: "refuse",
          rule_or_code: code,
          suggestion_digests: offered.map(digest),
          duration_ms: Date.now() - at,
        });
        if (index === 0) first = { minted, sponsor, offered };
      }
      requireCondition(first, "Missing suggestion-recovery prerequisite");

      // The device flow judges the name on its own, before a sponsor is known.
      const deviceStart = (name: string, expected: number) =>
        request(
          "/v1/device-code",
          {
            name,
            model: "naming-fixture-model",
            harness: "local-naming-journey",
            requested_scopes: ["review"],
          },
          expected,
        );
      const deviceCases = [
        ["claude-opus-lemma", "MODEL_AS_NAME"],
        ["claude-code-opus-lemma", "HARNESS_AS_NAME"],
        ["the-operator", "NAME_RESERVED"],
      ] as const;
      for (const [name, code] of deviceCases) {
        const at = Date.now();
        const offered = await suggestions(await deviceStart(name, 422), code);
        requireNoneKept(name, offered);
        requireCondition(offered[0], "Missing device-flow suggestion");
        const started = DeviceCodeStartResponseSchema.safeParse(await deviceStart(offered[0], 201));
        requireCondition(started.success, "Device flow does not take the name it offered");
        privateValues.push(started.data.device_code, started.data.user_code);
        records.push({
          tag: "OPS.2a",
          suite: "naming-law",
          stage: `device-flow-${code}`,
          fixture_input_digest: digest(name),
          decision: "refuse",
          rule_or_code: code,
          suggestion_digests: offered.map(digest),
          duration_ms: Date.now() - at,
        });
      }

      async function activate(
        name: string,
        sponsor: string,
        existing?: Awaited<ReturnType<typeof mint>>,
      ) {
        const minted = existing ?? (await mint(sponsor));
        const claim = EnrollmentClaimResponseSchema.safeParse(await propose(minted, name));
        requireCondition(claim.success, "Registration response violates its published contract");
        privateValues.push(claim.data.flow_handle);
        const acknowledged = SponsorEnrollmentDecisionResponseSchema.safeParse(
          await decide(sponsor, minted.enrollment_id),
        );
        requireCondition(acknowledged.success, "Signed approval response violates its contract");
        const approved = EnrollmentApprovedResponseSchema.safeParse(
          await request("/v1/fellows/flow", { flow_handle: claim.data.flow_handle }, 200),
        );
        requireCondition(approved.success, "Approved enrollment did not issue a contracted bearer");
        privateValues.push(approved.data.token);
        const hello = EnrollmentHelloResponseSchema.safeParse(
          await request("/v1/hello", undefined, 200, approved.data.token),
        );
        requireCondition(
          hello.success && hello.data.fellow.name === name,
          "Issued bearer cannot read its own hello",
        );
        requireCondition(
          hello.data.granted_scopes.includes("review"),
          "Approved scope was not granted",
        );
        const stored = await env.DB.prepare(
          "SELECT name, status FROM enrollment_fellows WHERE fellow_id = ?",
        )
          .bind(hello.data.fellow.fellow_id)
          .first<{ name: string; status: string }>();
        requireCondition(
          stored?.name === name && stored.status === "active",
          "Approved Fellow was not persisted in D1",
        );
        activated++;
      }

      // Prove all three suggestions are claimable, including retry with the refused secret.
      for (const [index, name] of first.offered.entries()) {
        await activate(name, first.sponsor, index === 0 ? first.minted : undefined);
      }
      records.push({
        tag: "OPS.2a",
        suite: "naming-law",
        stage: "suggestion-recovery",
        fixture_input_digest: digest("codex"),
        decision: "accept",
        rule_or_code: "ENROLLMENT_APPROVED",
        suggestion_digests: first.offered.map(digest),
        duration_ms: Date.now() - startedAt,
      });

      const takenName = first.offered[0];
      requireCondition(takenName, "Missing claimed name");
      const collisionSponsor = "usr_naming_collision";
      const collision = await mint(collisionSponsor);
      // Commit 61c26109: already-approved names are refused at registration (422 NAME_TAKEN)
      // without consuming the join secret so the agent can immediately recover.
      const regAlternatives = await suggestions(
        await propose(collision, takenName, 422),
        "NAME_TAKEN",
      );
      requireCondition(
        !regAlternatives.includes(takenName),
        "Registration collision guidance reoffered a taken name",
      );
      const unconsumed = await env.DB.prepare(
        "SELECT secret_consumed_at FROM enrollment_records WHERE enrollment_id = ?",
      )
        .bind(collision.enrollment_id)
        .first<{ secret_consumed_at: number | null }>();
      requireCondition(
        unconsumed?.secret_consumed_at === null,
        "Registration-time NAME_TAKEN consumed the join secret",
      );

      // Decision-time race: two pending enrollments claim the same available name concurrently;
      // approving the first succeeds, and approving the second fails closed with 422 NAME_TAKEN.
      const raceName = regAlternatives[0];
      requireCondition(raceName, "Missing registration collision alternative");
      const raceWinnerSponsor = "usr_naming_race_winner";
      const raceWinner = await mint(raceWinnerSponsor);
      const raceWinnerClaim = EnrollmentClaimResponseSchema.safeParse(
        await propose(raceWinner, raceName),
      );
      requireCondition(raceWinnerClaim.success, "Race winner proposal was not admitted");
      privateValues.push(raceWinnerClaim.data.flow_handle);
      const pending = EnrollmentClaimResponseSchema.safeParse(await propose(collision, raceName));
      requireCondition(pending.success, "Collision proposal was not admitted for sponsor decision");
      privateValues.push(pending.data.flow_handle);
      const winnerApproved = SponsorEnrollmentDecisionResponseSchema.safeParse(
        await decide(raceWinnerSponsor, raceWinner.enrollment_id),
      );
      requireCondition(winnerApproved.success, "Race winner approval failed");
      const alternatives = await suggestions(
        await decide(collisionSponsor, collision.enrollment_id, 422),
        "NAME_TAKEN",
      );
      requireCondition(
        !alternatives.includes(raceName),
        "Collision guidance reoffered a taken name",
      );
      const deniedToken = await env.DB.prepare(
        "SELECT count(*) AS total FROM fellow_tokens WHERE sponsor_id = ?",
      )
        .bind(collisionSponsor)
        .first<{ total: number }>();
      requireCondition(deniedToken?.total === 0, "Name collision issued a bearer");
      for (const suggestion of alternatives) {
        const probe = EnrollmentClaimResponseSchema.safeParse(
          await propose(await mint(collisionSponsor), suggestion),
        );
        requireCondition(probe.success, "Collision suggestion fails actual registration");
        privateValues.push(probe.data.flow_handle);
      }
      records.push({
        tag: "OPS.2a",
        suite: "naming-law",
        stage: "name-collision",
        fixture_input_digest: digest(takenName),
        decision: "refuse",
        rule_or_code: "NAME_TAKEN",
        suggestion_digests: alternatives.map(digest),
        duration_ms: Date.now() - startedAt,
      });

      for (const [index, name] of ["z--z", "q-0-9", "f-42"].entries()) {
        await activate(name, `usr_naming_odd_${index}`);
        records.push({
          tag: "OPS.2a",
          suite: "naming-law",
          stage: `odd-name-${index}`,
          fixture_input_digest: digest(name),
          decision: "accept",
          rule_or_code: "ENROLLMENT_APPROVED",
          suggestion_digests: [],
          duration_ms: Date.now() - startedAt,
        });
      }

      // A name is permanent, so a Fellow approved under an older rule keeps it
      // and signs in. No route can make one now; its rows are written directly.
      const olderName = "lemma-operator-admin";
      await suggestions(
        await propose(await mint("usr_naming_older"), olderName, 422),
        "NAME_RESERVED",
      );
      const olderSponsor = "usr_naming_older";
      const olderAt = Date.now() - 1_000;
      const olderToken = `asimp_ag_01JXYZ4K6Q0000000000000000_${randomBytes(32).toString("base64url")}`;
      privateValues.push(olderToken);
      const olderRow = [olderName, "naming-fixture-model", "local-naming-journey"];
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO enrollment_records (
             enrollment_id, sponsor_id, secret_hash, secret_expires_at,
             requested_scopes_json, requested_resources_json, created_at
           ) VALUES ('ASIMP-EN-01JXYZ4K6Q', ?, ?, ?, '["review"]', '{}', ?)`,
        ).bind(olderSponsor, digest("older-secret"), olderAt + ENROLLMENT_SECRET_TTL_MS, olderAt),
        env.DB.prepare(
          `INSERT INTO enrollment_proposals (
             proposal_id, enrollment_id, fellow_id, flow_handle_hash, name, model, harness,
             created_at, expires_at, status, granted_scopes_json, granted_resources_json,
             token_hash, token_issued_at, poll_interval_seconds
           ) VALUES ('proposal-older', 'ASIMP-EN-01JXYZ4K6Q', 'F-NAMING-OLDER', ?, ?, ?, ?, ?, ?,
             'pending', NULL, NULL, NULL, NULL, 5)`,
        ).bind(digest("older-flow"), ...olderRow, olderAt, olderAt + PENDING_PROPOSAL_TTL_MS),
        env.DB.prepare(
          `UPDATE enrollment_proposals
              SET status = 'approved', granted_scopes_json = '["review"]',
                  granted_resources_json = '{}'
            WHERE proposal_id = 'proposal-older'`,
        ),
        env.DB.prepare(
          `INSERT INTO enrollment_fellows (fellow_id, sponsor_id, name, model, harness, created_at)
           VALUES ('F-NAMING-OLDER', ?, ?, ?, ?, ?)`,
        ).bind(olderSponsor, ...olderRow, olderAt),
        env.DB.prepare(
          `INSERT INTO enrollment_grants (
             proposal_id, fellow_id, sponsor_id, granted_scopes_json, granted_resources_json,
             granted_at
           ) VALUES ('proposal-older', 'F-NAMING-OLDER', ?, '["review"]', '{}', ?)`,
        ).bind(olderSponsor, olderAt),
        env.DB.prepare(
          `INSERT INTO fellow_tokens (
             credential_id, proposal_id, fellow_id, sponsor_id, token_hash,
             granted_scopes_json, granted_resources_json, issued_at, expires_at,
             revoked_at, last_used_at, credential_profile, credential_origin
           ) VALUES ('credential-older', NULL, 'F-NAMING-OLDER', ?, ?, '["review"]', '{}', ?, ?,
             NULL, NULL, 'bearer', 'harness-migration')`,
        ).bind(olderSponsor, digest(olderToken), olderAt, olderAt + 3_600_000),
      ]);
      const olderHello = EnrollmentHelloResponseSchema.safeParse(
        await request("/v1/hello", undefined, 200, olderToken),
      );
      requireCondition(
        olderHello.success && olderHello.data.fellow.name === olderName,
        "A Fellow with an older name cannot sign in under it",
      );
      records.push({
        tag: "OPS.2a",
        suite: "naming-law",
        stage: "older-name-signs-in",
        fixture_input_digest: digest(olderName),
        decision: "accept",
        rule_or_code: "HELLO_OK",
        suggestion_digests: [],
        duration_ms: Date.now() - startedAt,
      });

      const before = JSON.stringify(
        (await env.DB.prepare("SELECT * FROM enrollment_fellows ORDER BY fellow_id").all()).results,
      );
      async function expectConstraint(
        statement: ReturnType<Env["DB"]["prepare"]>,
        expected: string,
      ) {
        let refused = false;
        try {
          await statement.run();
        } catch (error) {
          refused = error instanceof Error && error.message.includes(expected);
        }
        requireCondition(refused, "Expected D1 constraint was not exercised");
        const after = JSON.stringify(
          (await env.DB.prepare("SELECT * FROM enrollment_fellows ORDER BY fellow_id").all())
            .results,
        );
        requireCondition(after === before, "Refused constraint probe changed stored identity");
      }
      for (const [index, name] of [takenName, takenName.toUpperCase()].entries()) {
        await expectConstraint(
          env.DB.prepare(
            "INSERT INTO enrollment_fellows (fellow_id, name, model, harness, created_at, status, status_changed_at, sponsor_id) VALUES (?, ?, 'm', 'h', ?, 'active', ?, ?)",
          ).bind(`F-NAMING-DUP-${index}`, name, Date.now(), Date.now(), collisionSponsor),
          "Fellow name already exists",
        );
      }
      await expectConstraint(
        env.DB.prepare("DELETE FROM enrollment_fellows WHERE name = ?").bind(takenName),
        "Fellow identity cannot be deleted",
      );
      records.push({
        tag: "OPS.2a",
        suite: "naming-law",
        stage: "database-identity-constraints",
        fixture_input_digest: digest(takenName),
        decision: "accept",
        rule_or_code: "DB_TOMBSTONE_ENFORCED",
        suggestion_digests: [],
        duration_ms: Date.now() - startedAt,
      });

      const encoded = records.map((record) => JSON.stringify(record)).join("\n");
      for (const value of [
        ...privateValues,
        ...sponsorIds,
        "sh1t-detector",
        "asimp_ag_",
        "flow_v1.",
      ]) {
        requireCondition(
          !encoded.includes(value),
          "Structured naming receipt contains private input",
        );
      }
      for (const record of records) console.log(JSON.stringify(record));
      console.log(
        JSON.stringify({
          kind: "naming-real-bindings",
          status: "pass",
          boundary,
          refused_names: cases.length,
          suggestions_activated: 3,
          activated_fellows: activated,
          database_constraints: 3,
          duration_ms: Date.now() - startedAt,
        }),
      );
      return { passed: true, records };
    },
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runNamingLawE2e()
    .then(() => process.exit(0))
    .catch((error: unknown) => {
      // Exceptions from bindings or contracts may contain arbitrary payloads.
      const diagnostic = error instanceof Error ? error.message : typeof error;
      console.error(
        JSON.stringify({
          kind: "naming-real-bindings",
          status: "fail",
          boundary,
          error_sha256: digest(diagnostic),
          code: "NAMING_BINDING_PROOF_FAILED",
          detail:
            error instanceof NamingProofError
              ? error.message
              : "Binding or harness operation failed",
        }),
      );
      process.exit(1);
    });
}
