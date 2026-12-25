/**
 * `@asimposium/render` — one projection, many faces, one sanitization story.
 *
 * Covers canonical Markdown, JSON, HTML fragments, GFM + KaTeX scientific
 * markdown, and uniform-list TOON (`text/toon; charset=utf-8`) via `@toon-format/toon`.
 */

export {
  byteLength,
  contentFingerprint,
  FINGERPRINT_ALGORITHM,
  stableStringify,
} from "./canonical.ts";
export {
  COMMENTARY_READING_NOTE,
  renderCommentaryFace,
  renderCommentaryHtml,
  renderCommentaryMarkdown,
} from "./commentary.ts";
export {
  fellowReviewOutcomeText,
  renderAreaDetailHtmlFragment,
  renderAreaDetailMarkdown,
  renderAreasIndexHtmlFragment,
  renderAreasIndexMarkdown,
  renderFellowCardHtmlFragment,
  renderFellowCardMarkdown,
  renderFellowNegativeHistoryHtmlFragment,
  renderNowStripHtmlFragment,
  renderNowStripMarkdown,
  safeCodeSpan,
  safeInlineProse,
} from "./discovery.ts";
export { renderErrorReferenceDocument } from "./error-dictionary.ts";
export {
  renderErrorDictionaryHtml,
  renderErrorDictionaryMarkdown,
  renderErrorDocumentationHtml,
  renderErrorDocumentationMarkdown,
} from "./error-documentation.ts";
export {
  ERROR_TYPE_BASE,
  RenderContractError,
  type RenderErrorCode,
  type RenderProblem,
} from "./errors.ts";
export {
  HONORS_RECORD_DESCRIPTION,
  HONORS_RECORD_TITLE,
  honorsResultPath,
  renderHonorsHtmlFragment,
  renderHonorsMarkdown,
} from "./honors.ts";
export { renderHypothesesHtml, renderHypothesesMarkdown } from "./hypotheses.ts";
export {
  renderHypothesisEvidenceHtml,
  renderHypothesisEvidenceMarkdown,
} from "./hypothesis-evidence.ts";
export {
  assertPackActionIntegrityIfc,
  assertPackCandidateIfc,
  type ConfidentialityFlowsTo,
  copyLabeled,
  type DeclassifyJustification,
  declassify,
  type EndorseJustification,
  endorse,
  type FlowsTo,
  flowToSink,
  IFC_CONFIDENTIALITY_RANK,
  IFC_INTEGRITY_RANK,
  type IfcConfidentiality,
  type IfcIntegrity,
  type IfcReader,
  type IfcRuntimeTag,
  IfcViolationError,
  type IntegrityFlowsTo,
  isValidIfcTag,
  type Labeled,
  labelActions,
  labelAs,
  labelCandidates,
  labelPrivate,
  labelValue,
  readIfcTag,
  runtimeFlowsTo,
} from "./ifc.ts";
export {
  integrityNoticeEventPath,
  integrityNoticesPath,
  renderIntegrityNoticesHtml,
  renderIntegrityNoticesMarkdown,
} from "./integrity-notices.ts";
export {
  bucketizePackBudget,
  type ComposedPack,
  type ComposedPackItem,
  composedPackToProjection,
  composePack,
  PACK_BUDGET_BUCKETS,
  PACK_PREAMBLE,
  type PackActionCandidate,
  type PackAudience,
  type PackBudgetBucket,
  type PackCandidate,
  PackComposerError,
  type PackComposerErrorCode,
  type PackComposerInput,
  type PackMembership,
  type PackViewer,
  type UnservableReason,
  unservableBody,
} from "./pack-composer.ts";
export {
  ITEM_ID_PATTERN,
  type PreparedItem,
  type PreparedProjection,
  prepareProjection,
} from "./prepare.ts";
export {
  type MergeNotice,
  renderClosedNoticeHtml,
  renderClosedNoticeMarkdown,
  renderMergeNoticeHtml,
  renderMergeNoticeMarkdown,
  renderProblemMergesHtml,
  renderProblemMergesMarkdown,
} from "./problem-merges.ts";
export { renderProblemPresenceMarkdown } from "./problem-presence.ts";
export {
  renderProblemRosterMarkdown,
  rosterIncrementPath,
  rosterIncrementSummary,
  rosterOmissionText,
} from "./problem-roster.ts";
export {
  publicMovesPagePath,
  renderPublicMovesHtml,
  renderPublicMovesMarkdown,
  renderPublicProblemMovesHtml,
  renderPublicProblemMovesMarkdown,
} from "./public-moves.ts";
export { MEDIA_TYPES, renderAllFaces, renderHtmlFragmentFace, renderProjection } from "./render.ts";
export {
  RESEARCH_LIST_NOTICE,
  RESEARCH_LIST_OMISSIONS,
  renderEvidenceListHtml,
  renderEvidenceListMarkdown,
  renderReviewListHtml,
  renderReviewListMarkdown,
} from "./research-lists.ts";
export { renderResearchProjectsMarkdown } from "./research-projects.ts";
export {
  renderReviewQueueHtml,
  renderReviewQueueMarkdown,
  renderStatementReviewQueueHtml,
  renderStatementReviewQueueMarkdown,
  reviewQueuePagePath,
  statementReviewQueuePagePath,
} from "./review-queue.ts";
export {
  escapeHtml,
  type Fence,
  fenceFor,
  isSafeHeaderValue,
  longestBacktickRun,
  type NeutralizationFinding,
  type NeutralizedBody,
  neutralizeUntrustedBody,
  RESERVED_ENVELOPE_KEYS,
} from "./sanitize.ts";
export { screeningNoticeText } from "./screening-notice.ts";
export {
  isSpikeVariant,
  S5_SPIKE_CURSOR,
  S5_SPIKE_PROBLEM,
  S5_SPIKE_SEED,
  SPIKE_VARIANTS,
  type SpikeVariant,
  s5Canary,
  s5SpikeProjection,
} from "./spike.ts";
export {
  ClaimsListToonUnavailableError,
  type EventTailToonPage,
  parseClaimsListToon,
  parseEventTailToon,
  parseProblemsIndexToon,
  renderClaimsListToon,
  renderEventTailToon,
  renderProblemsIndexToon,
  TOON_MEDIA_TYPE,
  ToonUnavailableError,
} from "./toon.ts";
export {
  FACE_FORMATS,
  type FaceFormat,
  ITEM_SCOPES,
  type ItemScope,
  type NeutralizationMarker,
  type NeutralizationReport,
  type NextAction,
  type OmittedEntry,
  type Projection,
  type ProjectionItem,
  type RenderedFace,
} from "./types.ts";
