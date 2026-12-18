import { type ProblemsIndexResponse, ProblemsIndexResponseSchema } from "@asimposium/contracts";
import {
  type ClaimsListResponse,
  ClaimsListResponseSchema,
} from "@asimposium/contracts/claims-list";
import { type EventTailPage, EventTailResponseSchema } from "@asimposium/contracts/event-tail";
import { decode, encode } from "@toon-format/toon";

/** Canonical media type for uniform-list TOON faces across all Stoa surfaces (ADR-5). */
export const TOON_MEDIA_TYPE = "text/toon; charset=utf-8" as const;

export class ToonUnavailableError extends Error {
  constructor(
    message = "TOON cannot preserve the canonical data over UTF-8",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ToonUnavailableError";
  }
}

export class ClaimsListToonUnavailableError extends ToonUnavailableError {
  constructor(options?: ErrorOptions) {
    super("Claims TOON cannot preserve the canonical data over UTF-8", options);
    this.name = "ClaimsListToonUnavailableError";
  }
}

export type EventTailToonPage = ReturnType<typeof EventTailResponseSchema.parse>;

function encodeLosslessToon<T>(
  value: unknown,
  parse: (input: unknown) => T,
  label: string,
  makeError: (message: string, options?: ErrorOptions) => Error = (message, options) =>
    new ToonUnavailableError(message, options),
): string {
  const canonical = parse(value);
  try {
    const body = `${encode(canonical)}\n`;
    const transported = new TextDecoder().decode(new TextEncoder().encode(body));
    const decoded = parse(decode(transported, { strict: true }));
    if (JSON.stringify(decoded) !== JSON.stringify(canonical)) {
      throw makeError(`${label} TOON round-trip diverged from canonical JSON`);
    }
    return body;
  } catch (cause) {
    if (cause instanceof ToonUnavailableError) throw cause;
    throw makeError(`${label} TOON cannot preserve canonical data over UTF-8`, { cause });
  }
}

/** The canonical data, including omissions and optional notices, is unchanged.
 * The maintained codec quotes authored strings; no hand-written delimiter or
 * backslash parser can turn statement bytes into additional records. */
export function parseClaimsListToon(body: string): ClaimsListResponse {
  return ClaimsListResponseSchema.parse(decode(body, { strict: true }));
}

export function renderClaimsListToon(face: ClaimsListResponse): string {
  return encodeLosslessToon(
    face,
    (value) => ClaimsListResponseSchema.parse(value),
    "Claims",
    (_message, options) => new ClaimsListToonUnavailableError(options),
  );
}

export function parseProblemsIndexToon(body: string): ProblemsIndexResponse {
  return ProblemsIndexResponseSchema.parse(decode(body, { strict: true }));
}

export function renderProblemsIndexToon(data: ProblemsIndexResponse): string {
  return encodeLosslessToon(
    data,
    (value) => ProblemsIndexResponseSchema.parse(value),
    "Problems index",
  );
}

export function parseEventTailToon(body: string): EventTailToonPage {
  return EventTailResponseSchema.parse(decode(body, { strict: true }));
}

export function renderEventTailToon(page: EventTailPage | EventTailToonPage): string {
  return encodeLosslessToon(page, (value) => EventTailResponseSchema.parse(value), "Event tail");
}
