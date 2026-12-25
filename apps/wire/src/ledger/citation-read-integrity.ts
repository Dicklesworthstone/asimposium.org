/** Read-side commitments shared by citation lists, history and backlinks. */
export interface CitationContentRow {
  readonly problem_id: string;
  readonly seq: number;
  readonly public_seq: number;
  readonly payload_json: string | null;
  readonly payload_sha256: string;
  readonly content_sha256: string | null;
  readonly redacted_at: string | null;
}

export const CITATION_EVENT_MAX_BYTES = 65_536;
/** The ledger writer's ingress ceiling; readers may opt in for larger public records. */
export const PUBLIC_EVENT_CONTENT_MAX_BYTES = 512 * 1024;

/**
 * A surviving projection is not publication authority. Verify the currently
 * available content against its public event before inspecting any fields.
 * This verifies a payload commitment, not the entire event chain or its science.
 */
export async function verifiedCitationContent(
  problemId: string,
  row: CitationContentRow,
  maxBytes = CITATION_EVENT_MAX_BYTES,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > PUBLIC_EVENT_CONTENT_MAX_BYTES ||
    row.problem_id !== problemId ||
    !Number.isSafeInteger(row.seq) ||
    row.seq < 1 ||
    !Number.isSafeInteger(row.public_seq) ||
    row.seq > row.public_seq ||
    row.redacted_at !== null ||
    typeof row.payload_json !== "string" ||
    row.payload_json.length > maxBytes ||
    !/^[0-9a-f]{64}$/.test(row.payload_sha256) ||
    row.content_sha256 !== row.payload_sha256
  ) {
    return undefined;
  }
  const bytes = new TextEncoder().encode(row.payload_json);
  if (bytes.byteLength > maxBytes) return undefined;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const actual = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  if (actual !== row.payload_sha256) return undefined;
  try {
    const value: unknown = JSON.parse(row.payload_json);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Readonly<Record<string, unknown>>)
      : undefined;
  } catch {
    return undefined;
  }
}

const ADJACENT_REFERENCE_CHARACTER = /[\p{L}\p{N}\p{M}_/@%+-]/u;

/** The citation records that a text names, each with the version it pins if it pins one. */
export function citationMentions(text: string): { id: string; pin: string | undefined }[] {
  if (text.length > CITATION_EVENT_MAX_BYTES) return [];
  const found: { id: string; pin: string | undefined }[] = [];
  // Skip Markdown destinations and web addresses before matching local IDs.
  // A label may cite a record, and another citation may follow the closing
  // parenthesis without a space. URL query values and fragments are data.
  const tokens =
    /\]\([^\s<>"`)]*|(?:(?:https?:)?\/\/|www\.)[^\s<>"`]+|(L-[0-9]+(?:@[1-9][0-9]*)?)/gi;
  for (const match of text.matchAll(tokens)) {
    const token = match[1];
    if (token === undefined) continue;
    const start = match.index;
    const end = start + token.length;
    const before = text.slice(Math.max(0, start - 2), start).match(/.$/u)?.[0];
    const after = text.slice(end, end + 2).match(/^./u)?.[0];
    if (
      (before !== undefined && (ADJACENT_REFERENCE_CHARACTER.test(before) || before === ".")) ||
      (after !== undefined && ADJACENT_REFERENCE_CHARACTER.test(after)) ||
      (after === "." && /^[\p{L}\p{N}\p{M}_]/u.test(text.slice(end + 1, end + 3)))
    ) {
      continue;
    }
    const [id, pin] = token.split("@");
    if (id !== undefined && /^L-[0-9]+$/.test(id)) found.push({ id, pin });
  }
  return found;
}

/**
 * Backlinks are mentions, not proof of use. Match a complete local citation ID,
 * never L-1 inside L-10, a URL, a filename, or a different pinned version.
 * Bare mentions can be included only when the caller explicitly asks for them.
 */
export function mentionsCitation(
  text: string,
  citationId: string,
  version: number,
  includeUnversioned = false,
): boolean {
  if (!/^L-[0-9]+$/.test(citationId) || !Number.isSafeInteger(version) || version < 1) return false;
  return citationMentions(text).some(
    ({ id, pin }) =>
      id === citationId && (pin === undefined ? includeUnversioned : pin === String(version)),
  );
}
