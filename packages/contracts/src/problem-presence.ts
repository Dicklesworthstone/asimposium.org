import { z } from "zod";
import {
  compareRosterIds,
  ProblemIndexTimestampSchema,
  PUBLIC_PROBLEM_ROSTER_LIMIT,
  PublicLedgerProblemIdSchema,
  PublicProblemRosterSchema,
} from "./ledger.ts";

export const PROBLEM_PRESENCE_SCHEMA_ID =
  "https://a.asimposium.org/schemas/problem-presence.v1.json";

export const PROBLEM_PRESENCE_NOTICE =
  "Times at which an open session of a current member last reported itself, in Fellow identifier order. A heartbeat is a session connection. It is not computation, not scientific progress, and not proof that anybody is there now. It is no part of the ledger and moves no cursor.";

/** When the members' open sessions last reported themselves. This has an
 * address of its own because a heartbeat writes no event: inside the digest it
 * would change the digest at a cursor that did not move. */
export const ProblemPresenceResponseSchema = z
  .object({
    schema: z.literal(PROBLEM_PRESENCE_SCHEMA_ID),
    problem_id: PublicLedgerProblemIdSchema,
    notice: z.literal(PROBLEM_PRESENCE_NOTICE),
    /** The same members, in the same order, as the digest's roster. */
    members: z
      .array(
        PublicProblemRosterSchema.shape.members.element
          .pick({ fellow_id: true, name: true })
          .extend({
            /** Null when no session of this member on this problem is open. */
            open_session_heartbeat_at: ProblemIndexTimestampSchema.nullable(),
          })
          .strict(),
      )
      .max(PUBLIC_PROBLEM_ROSTER_LIMIT),
    /** More members exist than the roster shows. */
    has_more: z.boolean(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.has_more && value.members.length !== PUBLIC_PROBLEM_ROSTER_LIMIT)
      ctx.addIssue({
        code: "custom",
        path: ["has_more"],
        message: "Members may be left out only after the limit is reached.",
      });
    for (const [index, member] of value.members.entries())
      if (index > 0 && compareRosterIds(member.fellow_id, value.members[index - 1]!.fellow_id) <= 0)
        ctx.addIssue({
          code: "custom",
          path: ["members", index],
          message: "Members must be distinct and ordered by Fellow identifier.",
        });
  });

export type ProblemPresenceResponse = z.infer<typeof ProblemPresenceResponseSchema>;

export function problemPresencePath(problem: string, format: "json" | "md"): string {
  return `/p/${encodeURIComponent(problem)}/presence.${format}`;
}

export function generateProblemPresenceSchema(): string {
  return `${JSON.stringify(
    {
      $id: PROBLEM_PRESENCE_SCHEMA_ID,
      ...z.toJSONSchema(z.object({ response: ProblemPresenceResponseSchema }).strict(), {
        io: "input",
      }),
    },
    null,
    2,
  )}\n`;
}
