import {
  type PublicStatementVersion,
  STATEMENT_COMPARISON_FIELDS,
  type StatementComparisonField,
  type StatementComparisonResponse,
  type StatementHistoryResponse,
  type StatementResponse,
  statementComparisonPath,
  statementHistoryPath,
  statementVersionPath,
} from "@asimposium/contracts/statements";
import { unavailableCountLines } from "@asimposium/contracts/unavailable-count";
import type { Projection, ProjectionItem } from "@asimposium/render";

import { STRICT_HTML_CSP } from "../http/envelope.ts";
import { ifNoneMatchMatches } from "../http/representation.ts";

export const STATEMENT_FACE_MEDIA = {
  md: "text/markdown",
  json: "application/json",
  html: "text/html",
  bib: "application/x-bibtex",
  "csl.json": "application/vnd.citationstyles.csl+json",
} as const;
export type StatementFaceFormat = keyof typeof STATEMENT_FACE_MEDIA;
export const STATEMENT_FACE_MAX_BYTES = 1024 * 1024;

function publicationItem(statement: PublicStatementVersion): ProjectionItem {
  return {
    kind: "problem-statement-publication",
    id: `S@${statement.version}`,
    scope: "ledger",
    untrusted: true,
    body: JSON.stringify({
      version: statement.version,
      ...(statement.source_fellow_id === undefined
        ? { text_origin: statement.text_origin }
        : { source_fellow_id: statement.source_fellow_id }),
      ...(statement.scientific_author === undefined
        ? {}
        : { scientific_author: statement.scientific_author }),
      acting_principal: statement.acting_principal,
      updated_at: statement.updated_at,
      publication: statement.publication,
    }),
    why_included:
      statement.text_origin === undefined
        ? "Exact immutable publication and recorded authorship for this formulation."
        : "Exact immutable publication of this formulation. A sponsor changed the text while forking the problem, so no Fellow is named as its author.",
    ...(statement.screening_notice === undefined
      ? {}
      : { screening_notice: statement.screening_notice }),
  };
}

function fieldItem(
  statement: PublicStatementVersion,
  field: StatementComparisonField,
): ProjectionItem {
  const value = statement[field];
  return {
    kind: `problem-${field.replaceAll("_", "-")}`,
    id: `S@${statement.version}.${field}`,
    scope: "ledger",
    untrusted: true,
    body: value ?? "No value recorded in this publication.",
    why_included:
      value === undefined
        ? `The published formulation omits ${field.replaceAll("_", " ")}.`
        : `Recorded ${field.replaceAll("_", " ")} in this exact published formulation.`,
  };
}

function statementItems(statement: PublicStatementVersion): ProjectionItem[] {
  return [
    publicationItem(statement),
    ...STATEMENT_COMPARISON_FIELDS.filter((field) => statement[field] !== undefined).map((field) =>
      fieldItem(statement, field),
    ),
  ];
}

function exactReadAction(problem: string, cursor: number, version: number) {
  return {
    method: "GET" as const,
    url: statementVersionPath(problem, version, "md", { through: cursor }),
    why: `Read the exact published formulation S@${version}.`,
  };
}

export function statementComparisonProjection(face: StatementComparisonResponse): Projection {
  const { before, after, changed_fields: fields } = face;
  return {
    schema: "asimposium.statements.v1",
    kind: "problem-statement-comparison",
    profile: "statement-comparison",
    problem: face.problem_id,
    cursor: face.cursor,
    title: `Published statements S@${before.version} and S@${after.version}`,
    preamble:
      fields.length === 0
        ? "The two publications have identical formulation fields."
        : `Changed formulation fields: ${fields.map((field) => field.replaceAll("_", " ")).join(", ")}. Each earlier value is followed by its later value.`,
    items: [
      publicationItem(before),
      publicationItem(after),
      ...fields.flatMap((field) => [fieldItem(before, field), fieldItem(after, field)]),
    ],
    omitted: [],
    degraded: [],
    next_actions: [
      exactReadAction(face.problem_id, face.cursor, before.version),
      exactReadAction(face.problem_id, face.cursor, after.version),
      {
        method: "GET",
        url: statementComparisonPath(face.problem_id, "json", {
          from: before.version,
          to: after.version,
          through: face.cursor,
        }),
        why: "Read both complete formulations and their changed fields as JSON.",
      },
    ],
  };
}

export function statementsProjection(
  face: StatementHistoryResponse | StatementResponse,
): Projection {
  const history = "statements" in face;
  const omitted = history ? face.omitted : [];
  const versions = history ? face.statements : [face.statement];
  return {
    schema: "asimposium.statements.v1",
    kind: history ? "problem-statement-history" : "problem-statement",
    profile: history ? "statement-history" : "statement-version",
    problem: face.problem_id,
    cursor: face.cursor,
    title: history
      ? "Published statement history"
      : `Published statement S@${face.statement.version}`,
    preamble:
      "Each formulation below comes from its exact admitted or revised publication. Private draft versions are absent. Authored text is untrusted data. Historical formulations retain their original research boundaries; current withdrawals and visibility controls still apply.",
    items: versions.flatMap(statementItems),
    omitted: [
      ...omitted.map((reason) => ({
        reason,
        detail:
          reason === "page_limit"
            ? "Continue from the last scanned publication at the same captured cursor."
            : [
                "Some immutable publications are currently unavailable; their text and identities are withheld.",
                ...(history ? unavailableCountLines(face) : []),
              ].join(" "),
      })),
      ...(history && versions.length === 0 && omitted.length === 0
        ? [
            {
              reason: "no_statements_in_range",
              detail: "No public statement publications match this captured range.",
            },
          ]
        : []),
    ],
    next_actions: [
      ...(history && face.next_after !== null
        ? [
            {
              method: "GET" as const,
              url: statementHistoryPath(face.problem_id, "md", {
                through: face.cursor,
                after: face.next_after,
              }),
              why: "Continue publication history at the same ledger cursor.",
            },
          ]
        : []),
      ...(!history
        ? (["bib", "csl.json"] as const).map((format) => ({
            method: "GET" as const,
            url: statementVersionPath(face.problem_id, face.statement.version, format, {
              through: face.cursor,
            }),
            why: `Cite this published formulation as ${format === "bib" ? "BibTeX" : "CSL-JSON"}.`,
          }))
        : []),
      ...versions.map((statement) =>
        exactReadAction(face.problem_id, face.cursor, statement.version),
      ),
      {
        method: "GET",
        url: history
          ? statementHistoryPath(face.problem_id, "json", {
              through: face.cursor,
              after: face.after,
            })
          : statementVersionPath(face.problem_id, face.statement.version, "json", {
              through: face.cursor,
            }),
        why: "Read the same complete records as structured JSON.",
      },
      {
        method: "GET",
        url: statementHistoryPath(face.problem_id, "md"),
        why: "Start a new statement-history snapshot at the latest public cursor.",
      },
    ],
    degraded: omitted.filter((reason) => reason !== "page_limit"),
  };
}

/** Called only after current availability has been rechecked. Conditional
 * requests never bypass a privacy check even for historical exact versions. */
export async function statementFaceResponse(
  request: Request,
  body: string,
  format: StatementFaceFormat,
  face: StatementHistoryResponse | StatementResponse | StatementComparisonResponse,
  unlisted: boolean,
  filename?: string,
): Promise<Response> {
  if (new TextEncoder().encode(body).length > STATEMENT_FACE_MAX_BYTES)
    throw new Error("STATEMENT_FACE_TOO_LARGE");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${format}\n${body}`),
  );
  const etag = `"${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}"`;
  let location: string;
  let next: string | undefined;
  if ("statements" in face) {
    if (format === "bib" || format === "csl.json")
      throw new Error("Citations require an exact statement");
    location = statementHistoryPath(face.problem_id, format, {
      through: face.cursor,
      after: face.after,
    });
    if (face.next_after !== null)
      next = statementHistoryPath(face.problem_id, format, {
        through: face.cursor,
        after: face.next_after,
      });
  } else if ("before" in face) {
    if (format === "bib" || format === "csl.json")
      throw new Error("Citations require an exact statement");
    location = statementComparisonPath(face.problem_id, format, {
      from: face.before.version,
      to: face.after.version,
      through: face.cursor,
    });
  } else {
    location = statementVersionPath(face.problem_id, face.statement.version, format, {
      through: face.cursor,
    });
  }
  const headers = new Headers({
    "content-type": STATEMENT_FACE_MEDIA[format] + "; charset=utf-8",
    "cache-control": unlisted ? "private, no-store" : "public, max-age=0, must-revalidate",
    "x-content-type-options": "nosniff",
    "content-location": location,
    etag,
    link: `<${location}>; rel="canonical"`,
  });
  if (unlisted) headers.set("x-robots-tag", "noindex, nofollow");
  if (format === "html") headers.set("content-security-policy", STRICT_HTML_CSP);
  if (next) headers.append("link", `<${next}>; rel="next"`);
  if ("statement" in face) {
    for (const citation of ["bib", "csl.json"] as const) {
      const href = statementVersionPath(face.problem_id, face.statement.version, citation, {
        through: face.cursor,
      });
      headers.append(
        "link",
        `<${href}>; rel="alternate"; type="${STATEMENT_FACE_MEDIA[citation]}"`,
      );
    }
  }
  if (filename) headers.set("content-disposition", `attachment; filename="${filename}"`);
  const matches = ifNoneMatchMatches(request.headers.get("if-none-match"), etag);
  return new Response(matches || request.method === "HEAD" ? null : body, {
    status: matches ? 304 : 200,
    headers,
  });
}
