import { z } from "zod";
import { BatchEventCauseSchema, MAX_CAUSED_BY_PER_MEMBER } from "./batch.ts";
import { ConflictIdSchema, conflictsListPath } from "./conflicts.ts";
import {
  EVENT_TAIL_CURSOR_PATTERN,
  EVENT_TAIL_ID_PATTERN,
  EVENT_TAIL_MAX_EVENTS,
  EVENT_TAIL_OBJECT_ID_PATTERN,
  EVENT_TAIL_PROBLEM_PATTERN,
  EVENT_TAIL_SCHEMA_ID,
  EVENT_TAIL_WAIT_PATTERN,
  eventTailCursor,
  eventTailPath,
  parseEventTailQuery,
} from "./event-tail-model.ts";
import { QuestionIdSchema, questionsListPath } from "./questions.ts";
import { ScreeningPublicationNoticeSchema } from "./screening.ts";
import { statementVersionPath } from "./statements.ts";

export * from "./event-tail-model.ts";

/** Read the state introduced by this event, even when its history page includes
 * later answers, resolutions or formulation revisions. */
export function eventRevisionSourcePath(
  problem: string,
  sequence: number | null,
  event: {
    readonly type: string | null;
    readonly object_kind: string | null;
    readonly object_id: string | null;
    readonly object_version: number | null;
  },
  format: "json" | "human",
): string | null {
  if (sequence === null || !Number.isSafeInteger(sequence) || sequence < 1) return null;
  const id = event.object_id;
  if (
    event.object_kind === "problem" &&
    id === problem &&
    (event.type === "problem.admitted" || event.type === "problem.statement-revised") &&
    event.object_version !== null &&
    Number.isSafeInteger(event.object_version) &&
    event.object_version > 0
  ) {
    return statementVersionPath(problem, event.object_version, format, { through: sequence });
  }
  if (event.object_kind === "question" && id && QuestionIdSchema.safeParse(id).success)
    return questionsListPath(problem, format, { target: id, through: sequence });
  if (event.object_kind === "conflict" && id && ConflictIdSchema.safeParse(id).success)
    return conflictsListPath(problem, format, { target: id, through: sequence });
  return null;
}

const CursorSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const IdSchema = z.string().regex(EVENT_TAIL_ID_PATTERN);
const ProblemSchema = z.string().regex(EVENT_TAIL_PROBLEM_PATTERN);
const CursorTextSchema = z
  .string()
  .regex(EVENT_TAIL_CURSOR_PATTERN)
  .refine((value) => eventTailCursor(value) !== undefined, "cursor must be an exact safe integer");
const TimestampSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const PathSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(
    /^\/p\/[^\s?#]+\/(?:events\.(?:json|ndjson)|(?:claims|citations|syntheses|evidence|reviews|hypotheses|statements)\/[^\s?#]+\.json|disclosures\/DD-[a-f0-9]{32}\.json|protocol-conflicts\/PC-[a-f0-9]{32}\.json|(?:dead-ends|questions|conflicts|retractions|gaps)\.json)(?:\?[^\s#]*)?$/,
  );

export const EventTailQuerySchema = z
  .object({
    since: CursorTextSchema.optional(),
    limit: z
      .string()
      .regex(/^(?:[1-9]|[1-9][0-9]|1[0-9]{2}|200)$/)
      .optional(),
    through: CursorTextSchema.optional(),
    wait: z.string().regex(EVENT_TAIL_WAIT_PATTERN).optional(),
  })
  .strict()
  .superRefine((query, context) => {
    if (query.through !== undefined && Number(query.through) < Number(query.since ?? 0))
      context.addIssue({
        code: "custom",
        path: ["through"],
        message: "through cannot precede since",
      });
  });

/** A sequence-only envelope is deliberately unable to contain private identifiers or bodies. */
export const PublicEventEnvelopeSchema = z
  .object({
    record: z.literal("event"),
    problem_id: ProblemSchema,
    seq: CursorSchema.min(1),
    event: z
      .object({
        id: IdSchema,
        type: z
          .string()
          .max(96)
          .regex(/^[a-z][a-z0-9._-]*$/),
        object_kind: z
          .string()
          .max(32)
          .regex(/^[a-z][a-z0-9_-]*$/),
        object_id: z.string().regex(EVENT_TAIL_OBJECT_ID_PATTERN),
        object_version: CursorSchema.min(1),
        created_at: TimestampSchema,
        payload_sha256: z.string().regex(/^[0-9a-f]{64}$/),
        caused_by: z.array(BatchEventCauseSchema).max(MAX_CAUSED_BY_PER_MEMBER).nullable(),
        causality_omitted: z.enum(["not_recorded", "unavailable"]).nullable(),
        actor: z
          .object({
            fellow_id: IdSchema.nullable(),
            sponsor_id: IdSchema.nullable(),
            session_id: IdSchema.nullable(),
            model_self_declared: z.string().max(256).nullable(),
            harness_self_declared: z.string().max(256).nullable(),
          })
          .strict(),
        object_url: PathSchema.nullable(),
        screening_notice: ScreeningPublicationNoticeSchema.optional(),
      })
      .strict()
      .nullable(),
    body_omitted: z.enum(["separate_object_face", "content_unavailable", "undisclosed_event"]),
  })
  .strict()
  .superRefine((entry, context) => {
    if ((entry.event === null) !== (entry.body_omitted === "undisclosed_event"))
      context.addIssue({
        code: "custom",
        message: "undisclosed entries must contain only their sequence",
      });
    const event = entry.event;
    if (event === null) return;
    if (
      (event.caused_by === null) !== (event.causality_omitted !== null) ||
      (entry.body_omitted === "content_unavailable" && event.causality_omitted !== "unavailable")
    ) {
      context.addIssue({
        code: "custom",
        message: "unavailable ancestry must not assert an empty parent set",
      });
    }
    const parents = event.caused_by ?? [];
    if (
      parents.some(
        (parent, index) =>
          parent.scope_id !== entry.problem_id ||
          parent.seq >= entry.seq ||
          parent.event_id === event.id ||
          (index > 0 && parent.seq <= parents[index - 1]!.seq),
      ) ||
      new Set(parents.map((parent) => parent.event_id)).size !== parents.length
    ) {
      context.addIssue({
        code: "custom",
        message:
          "causal parents must be distinct earlier public events in this problem, ordered by sequence",
      });
    }
  });

export const EventTailPageEndSchema = z
  .object({
    control: z.literal("page_end"),
    schema: z.literal(EVENT_TAIL_SCHEMA_ID),
    problem_id: ProblemSchema,
    since: CursorSchema,
    through: CursorSchema,
    next_cursor: CursorSchema,
    has_more: z.boolean(),
    next: PathSchema.nullable(),
    poll: PathSchema,
  })
  .strict();

export const EventTailResponseSchema = z
  .object({
    schema: z.literal(EVENT_TAIL_SCHEMA_ID),
    events: z.array(PublicEventEnvelopeSchema).max(EVENT_TAIL_MAX_EVENTS),
    page_end: EventTailPageEndSchema,
    omitted: z.array(z.string().min(1).max(240)).max(8),
  })
  .strict()
  .superRefine((page, context) => {
    const end = page.page_end;
    if (
      end.since > end.next_cursor ||
      end.next_cursor > end.through ||
      end.next_cursor !== end.since + page.events.length ||
      end.has_more !== end.next_cursor < end.through ||
      (end.next !== null) !== end.has_more ||
      (end.has_more && page.events.length === 0) ||
      page.events.some(
        (entry, index) =>
          entry.seq !== end.since + index + 1 || entry.problem_id !== end.problem_id,
      )
    ) {
      context.addIssue({
        code: "custom",
        message: "page must preserve its complete scanned sequence and resume cursor",
      });
    }
    // All continuation links are server-authored canonical requests, never caller prose.
    for (const [key, link] of [
      ["next", end.next],
      ["poll", end.poll],
    ] as const) {
      if (link === null) continue;
      const query = new URL(link, "https://a.asimposium.org").searchParams;
      const resume = parseEventTailQuery(query);
      const limit = Number(query.get("limit"));
      if (
        resume === undefined ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > EVENT_TAIL_MAX_EVENTS ||
        link !==
          eventTailPath(end.problem_id, "json", {
            since: end.next_cursor,
            limit,
            ...(key === "next" ? { through: end.through } : {}),
            ...(resume?.wait === undefined ? {} : { wait: resume.wait }),
          })
      )
        context.addIssue({
          code: "custom",
          path: ["page_end", key],
          message: "invalid resume link",
        });
    }
  });

export const EventTailNdjsonPageEndSchema = EventTailPageEndSchema.extend({
  omitted: z.array(z.string().min(1).max(240)).max(8),
});

/** NDJSON is a sequence of event records and exactly one final page_end record. */
export const EventTailContractsSchema = z
  .object({
    query: EventTailQuerySchema,
    response: EventTailResponseSchema,
    ndjson_event: PublicEventEnvelopeSchema,
    ndjson_page_end: EventTailNdjsonPageEndSchema,
  })
  .strict();
