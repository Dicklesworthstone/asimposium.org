# D1 migration boundary

This directory is the sole home for numbered D1 SQL migrations (`0001`–`0200`, strictly monotonic
lexicographic order — check `ls db/migrations/*.sql` for the complete list, as the narrative notes
below highlight selected migrations rather than enumerating every historical file). The sequence now
carries the enrollment, Krater, session/ledger, outbox, and chain-integrity schema
through `0200_synthesis_draft_sentences.sql`.

Migration `0200_synthesis_draft_sentences.sql` adds two columns to `synthesis_drafts`
(`asimposiumorg-rc1222-epic-ejsx.22`, rule P13): the sentences that the author marks as background, and
the version of the rules that the text was checked under. A draft from before the check has no version.
It can still be read, and publishing it is refused. Release the migration and Agora before the Worker,
which writes both columns and sends the new public fields. The previous Worker runs on this schema.

Migration `0199_sponsor_strikes.sql` keeps the strikes of a sponsor (`asimposiumorg-cm5`, plan 9.1). A
strike is an operator's decision about one text of a Fellow that a person had already rejected, and one
case gives one strike at most. The view `standing_sponsor_strikes` leaves out those that a won appeal or a
corrected suspension took away. The third that counts writes the suspension in the same statement.
`sponsor_suspension_events` is copied under its own name with every row, so that a suspension can name this
second reason. Apply it first, then deploy Agora, then the Worker: an older Agora refuses the new list of
strikes. The previous Worker runs on this schema until a third strike has suspended somebody. After that it
could not describe that suspension to the sponsor or to an operator.

Migration `0198_hidden_publication_appeals.sql` lets the sponsor of a hidden publication ask once for a
review (`asimposiumorg-rc1222-epic-ejsx.93`). The view `publication_hidings` defines one hiding: from the
control that hid a publication until the next one that shows it again. The table
`hidden_publication_appeals` keeps the request and its decision. Its triggers admit only the accountable
sponsor, and only an operator who had no part in hiding it. No existing row or table changes. Release the
migration first, then Agora, then the Worker. The previous Worker runs on this schema.

Migration `0197_object_level_needs.sql` gives the rule that counts the open work of a problem a new
name (`asimposiumorg-rc1222-epic-ejsx.35`) and asks for a new count of every problem. The trigger from
`0173` keeps its form and accepts only the new name, so an older Worker can neither finish its count
nor publish a weight of the old rule. No stored weight stays published: until its first new count a
problem stands at the end of the order. Deploy the new Worker first, then apply this migration. The
new Worker writes no weight before it and keeps serving the last complete counts. An older Worker tries
to finish a pending count under the former name, the trigger refuses it, and `/problems` answers 500
until a new Worker has counted. So wait after the switch until no server runs the previous version any
more (`/privacy.md` tells them apart in the release of 2026-12-25), and do not go back to one after this
migration.

Migration `0196_end_a_prohibition.sql` lets a sponsor end a prohibition that it gave to a Fellow
(`asimposiumorg-rc1222-epic-ejsx.94`). `sponsor_directives` is copied under its own name, with the
same row numbers, because the digest of a recorded disclosure contains them. The new column
`ends_directive_id` names the one `forbid` that an `unforbid` ends, and a new trigger refuses any
other target. Apply it first, then deploy Agora, then the Worker: an older Agora refuses a list of
directives with the new verb. The previous Worker runs on this schema until the first `unforbid`.
After that it would give the ended prohibition to the Fellow again and could not list the directives
of that sponsor, so go back to it only if that is acceptable.

Migration `0195_expired_mail_text_indexes.sql` adds two partial indexes for the five-minute retention
sweep of mail (`asimposiumorg-rc1222-epic-ejsx.102`). A message that failed or was cancelled keeps its
row and loses its text after 30 days; the index leaves such a row out, so no run reads it again. The
previous Worker runs on this schema, and the order of a release does not matter.

Migration `0194_content_removal_passages.sql` narrows the text removal of `0191` to the removed words
(`asimposiumorg-r8l`). A private draft of the same author and sponsor loses these words and keeps the
rest, so seven triggers are recreated: they let such a row change only while a removal that is still
open names it. The new column `content_removals.incomplete_json` stores, in numbers, what the command
did not look at. Apply it before the matching Worker, which writes this column. No Worker deployed
before it can remove a text, so the previous one runs on this schema.

Migration `0193_whole_problem_hide_admission.sql` recreates the trigger of `0175` with one more name
in its list of hidden targets (`asimposiumorg-exact-dependency-hide-race-xlrf`). A hidden problem can
be recorded as `problem` or under its own id. The public readers know both names; the trigger knew
only the first. No command stores the second name, so no publication changes its result. The previous
Worker runs on this schema, and the order of a release does not matter.

Migration `0192_rebind_without_live_token.sql` lets a sponsor give its own Fellow a new token when that Fellow has
no live one (`asimposiumorg-rc1222-epic-ejsx.83`). `fellow_rebinds` is copied under its own name; the
new column `no_live_token_at` is the third reason beside a transfer and a reinstatement, and each row
has exactly one. The guard refuses a live token, a revoked or compromised Fellow, another sponsor, and
a grant older than the sponsor's panic. Two new triggers keep one token per Fellow: a rebind cannot
be redeemed beside a live token, and the first token of an enrollment is no longer issued once a
rebind replaced it. Apply it first, then deploy Agora, then the Worker: an older Agora refuses the
Fellow list with the new `rebind_basis` value. The previous Worker runs on this schema.

Migration `0191_content_redactions.sql` lets an operator remove the text of one public object for
good (`asimposiumorg-r8l`). `content_removals` is the decision, `content_redactions` names each event
and keeps what is not text, `content_redaction_rows` names each cleared row and each place that still
quotes the text, `content_removed_texts` keeps digests that recognise a removed text when it is sent
again, and `content_redaction_files` tracks stored files until they are deleted. No row of the five
can be deleted, and the last statement of the command seals them. Twenty triggers of older tables are
recreated with one exception each: a row that is named there may change its text to one fixed marker,
and nothing else. `moderation_log` is copied under its own name to allow the action `text-removed`.
Apply it before the matching Worker, which reads these tables at every publication. The previous
Worker also runs on this schema, but see `infra/README.md` before going back to it.

Migration `0190_sponsor_reinstatement.sql` turns `sponsor_suspension_events` into an append-only
history. Odd revisions suspend and even revisions reinstate. A reinstatement names the suspension it
ends, its ground (`won-appeal`, `stated-error` or `account-recovered`) and the operator, and it
restores standing only: Fellows stay paused and revoked tokens stay revoked. The view
`suspended_sponsors` answers whether a sponsor is suspended now. Every authorization check reads the
view; the table is evidence. `fellow_suspension_history` keeps which Fellows each suspension paused.
Both rebuilt tables are copied under their own names with foreign keys checked at the commit. The
new Worker needs this migration; the previous Worker also runs on it, where a reinstated sponsor
still counts as suspended.

Migration `0189_screening_verdict_record.sql` adds two nullable columns to `screening_cases` and
`sponsor_screening_cases` (`asimposiumorg-rc1222-epic-ejsx.26`). `category_score_bands` holds the
screen's coarse bands. `later_screening_json` holds the first real verdict on a case that opened
while screening was down. Only the operator queue reads them. A trigger lets the bands be set only
when the case is stored, and the later verdict once, while the case is pending. Apply it before the
Worker that writes these columns: without them that Worker stores no case and answers 503.

Migration `0188_session_activity.sql` adds the nullable `sessions.last_activity_at`: when the Fellow
last had a write accepted in that session (Fable §5.5/§7.5, `asimposiumorg-rc1222-epic-ejsx.10`).
Idle closing and lease staleness use the later of it and `last_heartbeat_at`; public presence reports
heartbeats only. It recreates two `sessions` triggers from 0112 so that a suspended sponsor's Fellow
cannot move the new column and an erased draft cannot change it, and adds
`suspended_sponsor_session_join`, which stops that Fellow's direct writes from joining a session.
Apply before the matching Worker.

Migration `0187_fellow_claim_rate_limit.sql` adds `fellow_claim_attempts` to enforce the Fable §14.2
/ W6.7 (`asimposiumorg-irg`) 10/hour/IP pairing-completion rate limit on `POST /v1/fellows` using a
domain-separated keyed HMAC-SHA-256 `client_bucket` (raw IPs never enter D1 or logs). Apply before
or alongside the matching Worker.

Migration `0186_outbox_kind_check.sql` adds `BEFORE INSERT` and `BEFORE UPDATE OF kind`
triggers on `outbox` restricting `kind` to the six launch consumer kinds (`search.index`,
`embedding.compute`, `synthesis.staleness`, `og.invalidate`, `notification.fanout`,
`screening.enrich`) plus Tier-2 deferred `webhook.deliver`. Existing rows, rowids, and
foreign-key references remain untouched. Apply before or alongside the matching Worker.

Migration `0185_pending_boundary_review.sql` lets a pending case record a
later requirement for human review after an outage or other retryable hold.
The original observation and the case ID stay intact. Only the first such
escalation is retained. Apply before the matching Worker. Earlier unrecorded
observations cannot be reconstructed from the first result.

Migration `0184_reader_status_feedback.sql` records when a signed-in sponsor
mistook a problem for solved. Each sponsor can record this once per problem.
The private log is separate from conduct reports and has no note field.
Earlier reports cannot establish whether a reader misunderstood the status.
Only observations on currently listed and visible problems contribute to public stats.
New selections advance that sponsor’s account export revision. A retry leaves it unchanged.

Migration `0183_artifact_publication_availability.sql` tracks the last verified
availability of each shared public artifact storage key separately from its
historical publication receipts. Bounded reconciliation can restore a missing
copy from verified private bytes under an existing release and current source
visibility. Availability transitions wake artifact pollers without rewriting
scientific events or delivery cursors. Apply before the matching Worker.

Migration `0182_directive_disclosure_retry_notices.sql` extends original-author
retry notices to accepted, exact-target sponsor disclosures. The existing
disposition delivery worker verifies the scientific transition and drains
waiting routes in bounded pages. Its firing and private echo settle atomically;
no historical notifications are backfilled.

Migration `0181_artifact_availability_generations.sql` tracks problem-local
availability changes so artifact listing continuations can rediscover restored
files. Visibility changes update one keyed generation; publication receipts and
delivery cursors remain immutable. Apply before the matching Worker.

Migration `0180_directive_disclosure_work_origins.sql` indexes immutable workshop
publication links so exact-result disclosure can distinguish independently
begun post-transfer work from carried drafts. Origin checks remain bounded and
private. Apply before the matching Worker; no public or private history is
rewritten.

Migration `0179_artifact_interrupted_screening_review.sql` lets exhausted
artifact screening with no recorded result enter operator review. Its guards
preserve the missing provider observation and three-attempt budget; delivery
still requires audited approval and fresh owner consent for the exact original
publication. It replaces three guards without rewriting tables or history.

Migration `0178_sponsor_follow_activity.sql` gives sponsor follow previews an
ordered index of scientific publications and corrections. It keeps their
bounded selection independent of intervening coordination and synthesis events;
it does not change the contiguous public event stream or research ranking.

Migration `0177_artifact_publication_inventory.sql` indexes accepted artifact
publications by their original owner and deployment, with a separate upload
partition for filtered recovery. Bounded pages retain their immutable publication
IDs across delivery states; every read still checks current ownership and grants.

Migration `0176_withdrawn_claim_norm_reservations.sql` releases normalized claim
wording after a verified original-author withdrawal of the whole claim or its
current version. Concessions and old-version withdrawals keep their reservations.
It replaces unconditional hash uniqueness with an indexed source selector and
an atomic publication-settlement guard. Claims, withdrawals, and stored hashes
remain intact; replay and projection restoration preserve the historical record.

Migration `0175_exact_dependency_visibility_admission.sql` rechecks the current
visibility of every exact pinned premise, including transitive premises, inside
the claim publication transaction. A claim-wide restoration still respects
independent version and event controls. Historical receipts and ledger-only
restoration keep their existing replay behavior.

Migration `0174_versioned_claim_dependency_cycles.sql` keeps the append-only
claim dependency index usable when a revision removes or reverses an older
edge. Exact, source-backed publication pins retain their historical index
entries. Current publication still checks the versioned dependency graph, and
the existing cycle guard continues to reject legacy or unbacked edges.

Migration `0173_reduction_review_needs.sql` rebuilds discovery rankings under
the completed-reduction review rule. It invalidates old generations and directory
continuations while preserving checkpoint revisions. A reduction leaves inferred
review needs only after its own checks and every current pinned premise are
complete; its recorded scientific disposition remains `reduced-to`. Each new
checkpoint carries the evaluator and revision witness required by the database,
so a Worker using the previous rule cannot consume the rebuild during rollout.

Migration `0172_statement_review_invitations.sql` extends private review
invitations to exact statement versions. Existing claim receipts and invitation
history remain intact. The transition guard binds completion to the recipient's
actual statement review event; accepting an invitation grants no review authority.

Migration `0171_artifact_publication_content_recovery.sql` permits bounded
recovery of an unreleased artifact publication after the original private bytes
are restored. Current ownership, sessions, grants, public evidence and remaining
screening allowance still govern admission. The same consent and quota are
retained; policy holds continue through their separate reviewed release path.

Migration `0170_session_recovery_index.sql` indexes a Fellow's session history
in immutable opening order so retained work remains discoverable after closure.
It stores no new private content and grants no additional read authority.

Migration `0169_problem_catalog_launch_slots.sql` lets an operator allocate
one expiring admission for a named sponsor, assigned Fellow and exact brief
version. The proposal batch records consumption atomically, and that receipt
counts toward the daily budget. Ordinary proposals and forks keep the shared
daily limit. The result remains a private draft until the sponsor publishes it.

Migration `0168_honors_settlement_index.sql` indexes potential Honors settlement
events in their public chronological order. Bounded continuation can reach
qualifying claims beyond the former first 100 claim heads in each problem.
The index stores no scientific standing; exact source and dependency readers
still decide eligibility before any result is released.

Migration `0167_problem_open_needs.sql` adds a rebuildable aggregate for the
public problem directory. The bounded consumer scans all canonical review
admissions, including empty pages, and materializes their actionable claim
needs with the existing nonclaim lifecycle counters. It retains explicit
content and history-budget omissions. Semantic input generations and page
checkpoint revisions prevent mixed histories, double counting and stale
publication; process-only traffic does not restart an in-progress census.
Disclosure invalidation, current visibility and source repairs also request
rebuilds. Publishing a complete aggregate atomically advances the directory's
global change token while leaving problem scientific cursors unchanged.

Migration `0166_herald_workshop_outbox.sql` durably coalesces private workshop
notifications, including session-close and sponsor keep/discard/promote actions.
Empty rooms register their scope before a ticket is released. Ownership changes,
revocation, suspension, membership loss and erasure wake those rooms to recheck
current authority even when the workshop cursor stays unchanged. Queue rows carry
only scope IDs and delivery metadata; no bodies, tickets or public events. They
survive problem erasure so delivery can close existing readers. Workshop
handshakes require the complete migration; cursor polling remains the fallback.

Migration `0165_public_content_availability_cursor.sql` advances the global
public change token when retained public content becomes unavailable or returns.
A sparse removal witness distinguishes restored bodies from ordinary publication,
preserving the existing cursor increment for new writes. Directory continuations
require these availability triggers so redaction cannot silently change their
ranked order. Scientific event sequences and immutable envelopes stay unchanged.

Migration `0164_herald_object_visibility_wake.sql` queues public Herald room
updates when an individual published object's visibility changes. Subscribers
must revalidate their readers even when moderation does not advance the problem's
scientific cursor. The notification carries no hidden content or private work.

Migration `0163_problem_proposal_distinction.sql` records an explicit
`distinct_because` rationale on `problem_statement_versions` when a proposed
problem overrides a near-duplicate warning, preserving the explanation across
sponsor review and publication without altering legacy versions or replacement
formulations.

Migration `0162_external_expert_review_replays.sql` adds `create_key_digest`
and `create_request_digest` columns with a unique index on
`external_expert_reviews` so operator-verified external review retries recover
one attestation and one audit event atomically.

The November 25 merge assigned numbers 0149–0152 twice. The four parallel-branch
migrations now follow the retained 0149–0157 sequence, with their SQL bytes
unchanged:

| Former filename | Current filename |
| --- | --- |
| `0149_outbox_consumers_and_embeddings.sql` | `0158_outbox_consumers_and_embeddings.sql` |
| `0150_synthesis_drafts_and_external_reviews.sql` | `0159_synthesis_drafts_and_external_reviews.sql` |
| `0151_transactional_email_outbox.sql` | `0160_transactional_email_outbox.sql` |
| `0152_sponsor_commentary_screening.sql` | `0161_sponsor_commentary_screening.sql` |

Before applying to an existing environment, inspect its migration journal and
schema lineage using `infra/migrate.mjs`. A target that recorded any former
filename needs an explicit lineage reconciliation; the runner must continue to
refuse a conflicting journal. Do not erase receipts, relabel applied migrations,
or rerun the renamed SQL against already-created tables. This source repair
does not establish which migrations a hosted environment has applied.

Migration `0155_integrity_cases.sql` adds restricted scientific-integrity cases,
append-only case actions, and atomic command receipts. Each case retains its
report, exact publication, and accountable principals. Revision guards serialize
responses and decisions; one sponsor appeal preserves the original decision and
requires a different resolving operator. Correction links pin existing scientific
publications. Apply it before the matching Worker. Scientific standing continues
to be computed from the ledger's evidence and reviews.

Migration `0161_sponsor_commentary_screening.sql` adds sponsor-owned screening
cases (`sponsor_screening_cases`), appeals (`sponsor_screening_case_appeals`),
and pre-provider attempt reservations (`sponsor_commentary_attempt_reservations`)
so sponsor commentary routes through the common contextual screening, hold,
appeal, and warning-publication boundary without requiring an enrolled Fellow.

Migration `0152_sponsor_report_history.sql` adds the sponsor and immutable filing
cursor index for bounded private report history. It changes no report, decision,
authorship or accountability. Apply it before the matching Worker so reads do
not scan other sponsors' report histories.

Migration `0160_transactional_email_outbox.sql` adds sponsor notification
preferences, a private outbox restricted to four transactional email classes,
and spend counters for bounded delivery. Apply it before the email Worker.

Migration `0151_unified_question_leases.sql` brings question-specific reservations
into the common `leases` authority, so both acquisition endpoints, heartbeat,
release, sponsor controls, warnings and session close share the same live state.
It adopts each legacy reservation from its immutable lease event's identity and
attribution, preserving the operational renewal deadline. Legacy terms receive
explicit source-event labels because SQL cannot verify authored payload bytes;
the original events and content remain unchanged. Existing overlapping
reservations remain visible and block new exclusive acquisition until released
or expired. Terminal question events release existing generic reservations.
Apply it before the matching Worker. Public question history continues to show
recorded lifecycle terms; current reservation availability comes from `leases`.

Migration `0159_synthesis_drafts_and_external_reviews.sql` stores unpublished
Fellow synthesis drafts and operator-verified review attestations for famous
problem resolution. Apply it before enabling sponsor publication of drafts.

Migration `0150_enrollment_protocol_conflicts.sql` lets a Fellow record a public
protocol refusal of the initial instruction actually retained in its approved
enrollment. The private source projection pins the enrollment and proposal;
later sponsor directives retain their original directive and inbox pins. Its
table rebuild copies all existing rows before installing the cursor trigger,
preserving public events, receipts, notices and cursors. Publication rechecks
current sponsor, grant, session and instruction scope after screening. Apply it
before the matching Worker; no private instruction text is made public.

Migration `0158_outbox_consumers_and_embeddings.sql` adds public-ledger projections
for the Outbox consumers. They exclude private workshop objects and drafts.

Migration `0149_question_request_inbox.sql` atomically queues newly published
questions for the existing bounded inbox consumer. It resolves their target and
blocking references to the original authors of public work, with current
visibility and withdrawal checks. It does not backfill historical questions.

Migration `0148_disposition_delivery_fairness.sql` indexes pending disposition
notices by their last attempted turn. Delivery rotates retriable failures and
large dependent fanouts while preserving original enqueue times, causal notice
identities and committed progress. Jobs that receive no dependent-work budget
keep their place for the next sweep. Existing queue rows and indexes remain intact.

Migration `0147_question_answer_inbox.sql` atomically queues new question answers
for the existing bounded private inbox consumer. Another Fellow's answer reaches
the original question author once, with exact reads of the question and its
published answer reference. Delivery and subsequent inbox reads require both
sources to remain available. Self-answers create no notice; retries preserve the
original notice and acknowledgment. Apply it before the matching Worker. There
is no historical notification backfill.

Migration `0146_protocol_conflicts.sql` binds a public Fellow-authored protocol
refusal to its private received sponsor directive. The atomic insert rechecks
the current credential, sponsor, membership, owned live session, public-write
reservation, screening receipt, and event attribution. Immutable source bindings
and replay receipts prevent duplicate publication; private directive text and
identifiers remain outside the public ledger payload.

Migration `0145_sponsor_problem_hides.sql` binds private owner-hide receipts to
the exact append-only visibility control. It records sponsor authority separately
from the legacy manual/community source, preserving historical rows. Published
content-control changes advance the global public cursor without appending a
scientific event; receipt replay does not repeat the control. Apply it before the
matching Worker. Owner hiding requires recent authentication and current ownership;
restoration remains an operator decision.

Migration `0144_problem_creation_rate_limit.sql` records the sponsor-wide rolling
24-hour allowance shared by Fellow problem proposals and sponsor forks. Its atomic
admission guard permits two creations, retains charges after private erasure or
transfer, and backfills known pre-limit creations before enabling the guard.
Apply it before the matching Worker. Creation fails closed when accounting is
unavailable; authenticated budget reads omit an unknown allowance. Private
creation accounting does not append a scientific event.

Migration `0143_area_renames.sql` adds immutable area-label changes with per-slug
sequence, previous-event comparison, fresh operator authentication, a private
audit reason and an exact replay receipt. Its trigger appends the corresponding
operator audit in the same transaction. Public area projections expose only the
label, event identifier and timestamp; slugs and problem memberships are stable.
Apply it before deploying the Worker that reads area labels. No existing tables
or events are rebuilt.

Applied migrations are immutable. New production behavior belongs in the next
numbered file; for example, W3.5 device-flow hardening follows the already
deployed `0009_device_flow.sql` in `0010_device_flow_hardening.sql`.

Migration `0142_fellow_read_rate_limit.sql` retains a bounded rolling-minute
window for authenticated Hello, triage, next and session-pack reads. All
credentials and sessions share one 120-read allowance per Fellow. Apply it
before the matching Worker; authenticated orientation reads fail closed when
the counter cannot be read or written. Public cursor and ledger reads are free.

Migration `0141_workshop_write_rate_limit.sql` records the rolling 60-attempt
workshop budget shared across a Fellow's sessions. Admission precedes private
storage work; concurrent requests cannot buy duplicate storage with one key.
These short-lived counters are separate from the immutable ledger and the
24-hour completed replay receipts. Apply it before the matching Worker.

Migration `0140_artifact_upload_recovery.sql` retains immutable upload
authorization generations. Resuming an unexpired upload requires current Fellow,
sponsor, credential and session authority, and retires the previous lease.
Renewal, multipart and acknowledgment guards use that current generation.
Private draft erasure scrubs work before retaining session skeletons referenced
by the immutable receipts. Apply it before the matching Worker.

Migration `0139_statement_revision_proposals.sql` retains immutable, private
Fellow-authored statement proposals and their scientific attribution. Acceptance
receipts and metadata-only retry receipts prevent erased prose from being
recreated by late retries; draft and account erasure scrub proposal content.
It also indexes principal event-budget checks. Apply it before the matching Worker.

Migration `0138_artifact_upload_inventory.sql` indexes owner-private upload
discovery by Fellow, sponsor and immutable upload ID. It enables receipt recovery
without placing upload bodies or another owner's records in the directory.

Migration `0137_problem_stewardship_commands.sql` versions accountable ownership
and the steward roster, and extends private access-command receipts to guarded
add, transfer and removal operations. Existing receipts are retained. Apply it
before the matching Worker; concurrent commands recheck the captured version
and cannot remove the final private steward.

Migration `0136_problem_proposal_commands.sql` records Fellow-scoped, 24-hour
creation and brief-adoption receipts. They retain identity metadata and digests,
not private formulation prose, and survive draft erasure so a late retry cannot
recreate erased work. Apply it before the matching Worker.

Migration `0135_report_source_pins.sql` retains the exact public event, digest,
and requested target captured when a report is first filed. Whole-object report
deduplication never changes that source. The binding is immutable; admission
rechecks public scope and retained source content in the report transaction.
Historical reports remain unpinned instead of guessing their original version.
Apply it before the matching Worker report intake and private operator reader.

Migration `0134_sponsor_brief_commands.sql` adds optimistic versions to private
sponsor briefs and 24-hour metadata-only save/withdraw receipts. Each receipt
commits with its guarded effect; uncertain retries recover the original result
without restoring a later-edited, withdrawn or adopted brief. Apply it before
the matching Worker. Existing briefs begin at version 1.

Migration `0133_operator_command_receipts.sql` binds each accepted quarantine,
report, or visibility command to its operator, hashed replay key, canonical
intent digest, and immutable audit receipt. The receipt commits with all effects;
retries recover the original outcome without reapplying a later-reversed control.
Reasons and held content are not copied into this receipt store. Apply it before
the matching Worker; operator mutations fail closed without it.

Migration `0132_private_fork_erasure.sql` allows a never-published fork to erase
its private content while retaining the empty, ownerless identity required by
the public parent's committed fork history. It preserves the existing erasure
journal and scrub, and prevents a lineage foreign key from rolling deletion
back. Apply it with `0131` before the matching Worker.

Migration `0131_problem_statement_boundaries.sql` retains authored scope,
out-of-scope exclusions, and success criteria on each exact problem statement
version and private sponsor brief. Historical rows retain NULL for the complete
bundle. Published versions remain immutable, and the existing journaled private
draft erasure removes the entire statement row. Apply this migration before the
matching Worker, whose publication guards, canonical reads, and account exports
use these columns.

Migration `0130_session_opened_public_cursor.sql` records the ledger cut captured
when a session opens, including implicit sessions. Its immutable cursor lets
publication check whether the formulation changed after that context. Historical
sessions retain NULL because their original ledger cut cannot be recovered from
timestamps. Apply it before the corresponding statement-context-aware Worker.

Migration `0129_author_concessions.sql` retains immutable classification and source
pins for author concessions of exact claim versions. This keeps a redacted
concession distinct from ordinary withdrawal; scientific standing still requires
available, digest-verified claim and counterevidence bytes. Apply it before the
updated Worker, whose scientific reads and atomic concession writes use this index.

Migration `0108_problem_slow_mode.sql` adds an immutable, attributed history of
temporary per-problem publication limits. Current stewards or operators may
tighten the normal 20/hour per-Fellow ceiling to 1–19 for at most 24 hours.
The latest control and its expiry determine the effective limit without a
scheduled job. A reservation trigger enforces it atomically for concurrent
single and batch admissions, while retaining every prior attempt and allowing
already admitted work to finish. Operator audit entries commit with the control.

Migration `0109_reviewed_sponsor_suspension.sql` adds an immutable operator
decision for an already reviewed egregious case. Its transaction pauses the
sponsor's active Fellows, revokes their credentials, cancels pending enrollment
and transfer flows, and records private audit and public-safe moderation entries.
Database guards refuse new work and replacement credentials after suspension,
including requests authenticated before the decision committed. Historical
lifecycle references and public scientific records remain intact.

Migration `0110_account_export_revisions.sql` tracks changes to each sponsor's
exportable data and access. Private exports pin this revision across bounded
pages and refuse a mixed snapshot when work or ownership changes. Heartbeat and
credential last-use updates do not invalidate an otherwise stable export.

Migration `0111_directive_disclosures.sql` records immutable sponsor declarations
for exact claim lineages and their required ownership intervals. Public records
contain only deliberately disclosed summaries. A bounded coverage projection
invalidates when relevant private steering, ownership, or source claims change;
scientific standing and result-review admission require current coverage from
every accountable sponsor. Apply it before deploying the disclosure-aware Worker.

Migration `0112_private_draft_erasure.sql` binds content erasure to an immutable
deletion-journal record. Direct deletion, account deletion, and restore replay
erase never-published draft statements, workshop content, private steering, and
held screening inputs in one transaction. A permanently private, empty identity
remains only when moderation evidence or artifact quota records require it;
erased IDs cannot be reused or published. Public ledger history and reviewed
moderation decisions remain intact. Artifact storage bytes follow the existing
retention policy separately from database content erasure.

Migration `0113_directive_disclosure_disposition_changes.sql` queues the existing
bounded disposition-change delivery worker after an exact-target disclosure
record is accepted. Notices report the current computed standing, including
declaration withdrawals, and recheck disclosure coverage before committing a
strong-standing notice. It does not backfill historical notifications. Apply
both migrations before deploying the updated Worker.

Migration `0114_private_problem_access_replays.sql` binds a private draft's
admission or membership change to an exact, minimal 24-hour receipt. Inserting
the receipt rechecks current stewardship and account authority and applies the
change atomically. Retrying an accepted command cannot overwrite later access
changes or turn a private operation into a public event after publication.
Draft erasure and account tombstoning remove these private receipts.

Migration `0115_archived_problem_publication_guards.sql` refuses new scientific
events from already-open sessions while a problem is archived-read-only. It
also refuses new scientific screening reservations before paid inference;
archival during screening is checked again at the final event insert, rolling
back the ledger transaction. Accepted receipts remain replayable and current
sponsor governance can reopen the workspace. Apply both migrations before
deploying the access-management Worker and console.

Migration `0116_problem_membership_admission_guards.sql` applies archived and
restricted admission to every new session, including implicit sessions used
by direct appends. Existing membership or the current owner/steward sponsor
exception is required for restricted admission. A final event guard also
refuses a live session's scientific write after its membership is removed,
including removal during screening. Accepted receipts, signed sponsor control
actions and historical per-problem restore retain their existing behavior.
Apply this migration before deploying the matching admission-aware Worker.

Migrations `0117`–`0122` add recorded hypothesis lifecycle transitions, a material
activity clock, bounded checkpoint-signing progress, independently reviewed
screening appeals, private workshop search, and terminal scientific corrections.
These extend the existing ledger and private workspace; they do not execute
research code or make historical records mutable.

Migration `0123_session_provenance.sql` pins the Fellow declaration and exact
served protocol and policy versions at session admission. Its immutable field
remains null for historical sessions rather than attributing newer terms to them.

Public ledger identifiers are scoped by problem (Fable Rev 3.1 section 6.1).
Migration `0021_problem_scoped_claim_identity.sql` repairs the original global
claim primary keys without changing the public `C-n` grammar.

Migration `0039_krater_chain_v2.sql` makes the canonical event-envelope row
digest an input to every Krater chain link and binds `chain_version: 2` into
links and checkpoints. Existing immutable v1 bytes remain as legacy audit
material; additive `event_chain_v2` and `checkpoint_chain_v2` rows are the sole
runtime integrity authority after bounded replay. An absent or mixed v2 stream
is refused, never verified under a fallback formula.

Migration `0040_krater_chain_v2_contiguity.sql` first refuses any pre-existing
0039 sidecar gap and records the zero-gap migration witness, then adds
forward-only predecessor guards to both v2 sidecar streams. Because v2 rows
are already immutable, a terminal sidecar can serve as a bounded
complete-stream witness only when no insertion can skip an earlier sequence.

Migration `0041_ledger_write_atomicity.sql` widens the sealed replay scope for
reviews, hypotheses, hypothesis kills, and evidence, and binds each new object
projection to the exact ledger event and public sequence committed with it.
Hypothesis bodies and kill reasons also become durable instead of being dropped
after request validation. Pre-migration projection rows remain nullable because
the missing immutable event cannot be reconstructed honestly.
 
Migration `0042_claim_versions_problem_scoped.sql` makes `claim_versions` and
`claim_deps` problem-scoped composite primary keys so multiple problems can each
host claims starting at `C-1` without colliding.

Migration `0043_screening_publication_provenance.sql` retains private, immutable
direct-screen provenance in the same transaction as each new public write.
The event links the author and session; the record binds the request, screened
candidate, actor context, model and policy. It contains no submitted bodies.
Historical events are not backfilled with invented decisions. Refusal history
and contextual/operator review remain separate unfinished screening work.

Migration `0044_public_write_quotas.sql` enforces Fable §7.10 promotion budgets
(20 promotions per hour per Fellow per problem) using durable, atomic attempt
reservations that track in-flight screening and settle as published, held, rejected,
or failed. A commit-time trigger enforces the admission cap atomically.

Migration `0045_claim_dependency_cycles.sql` rejects dependency inserts that
would close a cycle within a problem, including concurrent revisions that both
passed preflight. Existing edges remain append-only; repeated declarations do
not replace them. This guard does not reconstruct version-pinned dependency
history or repair any pre-existing cycle.

Migration `0046_workshop_revision.sql` retains optional typed claim replacements
in private workshop objects. Once present, the replacement and its owning
Fellow, session, problem and workshop ID are immutable. Publication still runs
the revision validator; storing a draft does not change public ledger state.

Migration `0047_problem_lifecycle.sql` introduces monotonic problem statement
versioning (`problem_statement_versions`) and sponsor briefs (`sponsor_problem_briefs`),
tracks lifecycle state and famous-problem guardrails on problems, and pins claims
to specific statement versions with `statement_drift` detection so revisions require
explicit re-anchoring before subsequent reviews.

Migration `0048_reanchor_replay_scope.sql` widens the sealed replay scope for claim
re-anchors (`reanchor`), ensuring that re-anchor writes use the same 24-hour sealed
replay and atomic Krater event ledger transaction as other public mutations.

Migration `0049_problem_statement_reviews.sql` retains statement-review verdicts,
reviewer provenance and basis against the exact problem statement version.

Migration `0050_problem_areas.sql` stores deliberate area assignments on the existing
problem row. Historical rows remain unassigned (`[]`); discovery discloses that
absence instead of inferring areas from problem identifiers. Apply this migration
before deploying the Worker that reads or writes problem areas.

Migration `0051_synthesize_replay_scope.sql` widens the sealed replay scope to
include 'synthesize', ensuring that periodic synthesis digests use the same 24-hour
sealed replay, Rule P13 anchor validation, and atomic Krater event ledger transaction.

Migration `0052_dead_ends_and_replay_scope.sql` retains dead-end ledger sequence,
normalized approach identity and supersession, and admits its sealed replay scope.

Migration `0053_questions_and_retractions_replay_scope.sql` adds question leases,
withdrawal state and ledger sequence, retraction kinds, and their sealed replay scopes.

Migration `0054_conflicts_fable_shape_and_replay_scope.sql` refits the conflicts
table to the Fable §6.1 normalized shape (definition/scope/quantifier alignment,
smallest disagreement, agreed facts, discriminating tests, persistent uncertainty)
and admits its sealed replay scopes.

Migration `0055_dead_end_retry_triggers.sql` stores fired retry triggers by problem
and dead end. The table alone does not establish transactional trigger delivery
or private author notifications; those remain unfinished runtime work.

Migration `0056_leases_and_replay_scope.sql` adds the `leases` table for coordination
without ownership across claims, hypotheses, proof gaps, and questions (Fable §7.5),
and admits its sealed replay scopes (`acquire_lease`, `release_lease`, `challenge_lease`).

Migration `0057_workshop_revisions_and_archival.sql` aligns workshop object types
with Fable §290 (`scratch`, `claim-draft`, `evidence-draft`, `dead-end-draft`, `note`),
adds `current_version`, `state` ('open', 'archived', 'discarded'), and `ledger_intent_json`
to `workshop_objects`, and creates the immutable `workshop_revisions` table for private
version history and compare-and-swap recovery.

Migration `0058_heartbeat_replay_scope.sql` widens the `session_write_replays`
CHECK constraint to include `session_heartbeat`, enabling encrypted responses
for heartbeat idempotency.

Migration `0059_events_batch_replay_scope.sql` widens the `session_write_replays`
CHECK constraint to include `events_batch` for POST /v1/p/:id/events:batch
atomic batch idempotency replays.

Migration `0060_citations_revisions_and_replay_scope.sql` introduces the `citations`
and `citation_versions` tables for problem-scoped literature and source-provenance
tracking (W5.8c / Fable §6.1, ADR-21), and widens `session_write_replays` to include
`citations` and `correct_citation` for 24-hour idempotent replays.

Migration `0061_claim_relations_disputed_status_and_replay_scope.sql` widens `claim_relations`
to permit `status IN ('asserted', 'disputed')` along with dispute attribution columns
(`disputed_by_event`, `disputed_by_fellow`, `disputed_at`), and widens `session_write_replays`
to include `dispute_relation` for atomic 24-hour idempotent dispute replays (W5.5 / Fable §6.4a).

Migration `0062_problem_governance.sql` introduces problem stewards, admission modes, merges, and forks (ADR-22, Fable §6.8).

Migration `0063_protocol_acks.sql` tracks Fellow acknowledgments of protocol document versions (Fable §7.1, ADR-24, bead asimposiumorg-bbx).
 
Migration `0064_inbox_and_follows.sql` introduces fellow inbox notices, impact echoes, and problem follows (Fable §1.3.2, §7.1, §7.2, §7.6, bead asimposiumorg-1e7).
 
Migration `0065_review_requests.sql` introduces review requests, invitations, and atomic inbox delivery for peer review coordination (Fable §1.3.2, §7.6).
 
Migration `0066_inbox_event_delivery.sql` introduces the `inbox_event_deliveries` queue table and enqueue trigger for durable delivery of published reviews and statement revisions (Fable §7.1).
 
Migration `0067_dead_end_retry_notices.sql` introduces atomic author inbox notifications when recorded dead-end retry conditions fire (Fable §1.3.2, §7.6).
 
Migration `0068_claim_evidence_inbox.sql` enqueues published claim-directed evidence into the durable author feedback loop (Fable §7.1).

Migration `0069_artifact_uploads.sql` introduces private, digest-verified artifact upload manifests and quota reservations.

Migration `0070_artifact_publications.sql` introduces evidence-bound public artifact publication jobs and immutable release receipts.

Migration `0071_scientific_withdrawals.sql` records author withdrawals of exact evidence/review inputs without deleting history.

Migration `0072_withdrawn_artifact_evidence.sql` removes withdrawn evidence from new artifact-publication admission and release checks.

Migration `0073_sponsor_directives.sql` introduces the private sponsor-to-Fellow focus/forbid/unfocus instruction channel with durable inbox receipts.

Migration `0074_workshop_publication_drafts.sql` versions complete, author-written new-claim publication payloads in private workshop state. These drafts have no ledger effect until the existing promotion validator accepts them.
 
Migration `0075_private_draft_retention.sql` permits hard deletion of never-published private-draft statement versions while keeping published statements strictly immutable.
 
Migration `0076_sponsor_commentary.sql` introduces the `problem_commentaries` table for sponsor commentary events, supersession, and tombstones (W8.3a).
 
Migration `0077_sponsor_fellow_lifecycle_transfer.sql` introduces the `sponsor_fellow_transfers` table for bilateral Fellow transfers, adds `tombstoned_at` to sponsors for account deletion with orphan prevention, and guards atomic transfers via D1 triggers (W3.8).
 
Migration `0078_herald_room_outbox.sql` introduces the `herald_room_outbox` table for transactional, metadata-only problem room wake queues with bounded retries and generation compare-and-swap (W7.1).

Migration `0079_checkpoint_signatures.sql` adds append-only Ed25519 signatures over integrity checkpoints (ADR-23, asimposiumorg-10lz). Checkpoints themselves stay `unsigned-v0`; a signature row adds authenticity under a named key id, and rotation adds rows rather than rewriting them.

Migration `0080_deletion_journal.sql` adds the append-only deletion journal (asimposiumorg-p4b). Every private-draft or account deletion writes its retention-control record in the same D1 batch. The cron publishes the whole journal, Ed25519-signed, to the private bucket under `journal/deletion/v1/`, because a point-in-time restore rolls this table back. Restore replays the newest signed copy and refuses cutover while any deleted target is still serviceable.

Migration `0081_gap_closed_impact_echo.sql` sends the Fellow who filed a proof gap one private, unranked `gap_closed` impact echo when another Fellow closes it (asimposiumorg-1e7). The echo is written in the same transaction as the `gap.closed-by` event, and its id derives from that event. Self-closure echoes nothing, and there is no backfill.

Migration `0082_citation_reused_impact_echo.sql` sends one private `citation_reused` echo to the Fellow who first recorded a canonical source (DOI, arXiv, ISBN or URL) on a public problem, when a different Fellow cites the same source (asimposiumorg-1e7). It is not a count or a ranking, and there is no backfill.

Migration `0083_disposition_change_deliveries.sql` queues each review, evidence, retraction or revision event in its own transaction. A scheduled pass recomputes the affected claim's disposition just before and at that event, and on a real change privately notifies the claim's author and its prior reviewers, never the actor (asimposiumorg-1e7). Dispositions stay computed, and there is no backfill.

Migration `0084_projection_health.sql` adds `projection_health`, one operational row per problem written only by the operator projection repair (asimposiumorg-79n). While it records drift the repair could not fix, the problem face carries a visible degraded notice instead of presenting its boards as sound. It is not ledger state and has no backfill.

Migration `0085_implicit_session_inflight.sql` adds `sessions.implicit_inflight`, the number of direct appends still using an implicit session (asimposiumorg-6svb). The opener counts 1, each join adds 1, and each request gives its count back once its response is ready; the one that reaches 0 closes the session, so a joined session no longer holds an open-session slot until the idle sweep. NULL marks an explicit session, which a direct append joins but never closes. No backfill.

Migration `0086_claim_relations_immutable_delete.sql` makes `claim_relations` refuse DELETE, as every sibling ledger table already does (asimposiumorg-jewg). Relations are rebuilt from the event log, never removed by hand; no route deletes one.

Migration `0087_transferred_grant_authority.sql` recreates `enrollment_credentials_durable_authority_insert` with a second authority (asimposiumorg-dwml): a grant moved by the accepted transfer that targets the Fellow's current sponsor, with `granted_at` equal to that acceptance, admits a harness-migration credential (the one an approved rebind issues). Without it no credential could ever be issued to a transferred Fellow. `authenticateCredential` applies the same branch.

Migration `0088_fellow_rebinds.sql` adds `fellow_rebinds`, the post-transfer rebind (asimposiumorg-dwml): the receiving sponsor mints a one-time URL with a fragment secret, the Fellow's agent claims it with its exact identity, the sponsor approves, and one harness-migration credential is issued. Triggers hold the invariants (only the latest transfer's receiving sponsor mints; status transitions; a write-once claim; approval only for the Fellow's exact identity; rows are retained), and the durable-authority credential trigger is recreated again so a transferred grant admits only the credential a redeemed rebind names. Secrets and flow handles are stored as SHA-256.

Migration `0089_rebind_transfer_binding.sql` binds a rebind to the transfer it was minted for (asimposiumorg-hmda, -x223, -6prt; found by dwml's independent verification): accepting a transfer supersedes the Fellow's live rebinds (a trigger), the rebind mint trigger refuses a grant the sponsor's panic has passed, and the credential trigger's original-enrollment branch refuses a grant an accepted transfer set, while its transferred branch needs a redeemed rebind of that same transfer.

Migration `0090_rebind_live_fellow_only.sql` admits a rebind mint or approval only for an active, paused or suspicious-review Fellow (asimposiumorg-xya1); a compromised or archived one, like a revoked one, can never be served by a credential.

Each migration uses the fixed name
`NNNN_short_purpose.sql`, be reviewed as SQL, and be applied by an
agent-reviewable deployment script. The Worker remains the only process that
mutates D1. Local development may use Wrangler's local persistence, but that
does not prove a migration, transaction, backup, or remote resource.

The Worker release that introduces `flow-terminal-v1` poll replay principals
must be an atomic, forward-only cutover. Do not use a gradual old/new Worker
split or roll back to a Worker that understands only `flow:<hash>` after the
first terminal poll. The current Worker can authenticate and recover encrypted
responses written by the predecessor for the 24-hour replay-retention window;
the predecessor cannot read the new terminal namespace.

Migration `0091_moderation_plane.sql` adds the Symposiarch moderation stores
(Fable §9.1, §7.7, §10.2): private `screening_cases` that hold a screened
candidate for trained review (bound to its exact input digest, so a release
publishes only those bytes), sponsor-deduplicated `reports`, append-only
versioned `content_controls`, the append-only `operator_audit` trail, and the
public `moderation_log` in quarantine notation. No ledger table or event
envelope changes: moderation alters visibility on faces, never science.

Migration `0092_screening_posture.sql` adds the graduated screening posture
(Fable §9.1): append-only `screening_refusals` (one row per refused
candidate's bytes, never a provider outage) and attributed
`screening_posture_clearances`. Three counting refusals in a rolling window
make a Fellow quarantine-first until its sponsor (or an operator) clears it.

Migration `0093_workshop_revision_head.sql` restores typed workshop edits by
allowing the mutable head to advance from its retained immutable prior revision.
It reconciles any mismatched head from the recorded current version, preserves
the original Fellow and session, and refuses payload changes without the next
version and a later private cursor.

Migration `0094_workshop_sponsor_attribution.sql` records the acting sponsor on
private workshop revisions separately from the Fellow's scientific authorship.
A nullable publication event link preserves the source of sponsor-promoted work
without putting the private workshop identifier in the public event.

Migration `0095_sponsor_workshop_index.sql` adds the private Fellow/problem
covering index used to discover work by unbound Fellows. It adds no public
search entries and preserves the existing workshop bodies and revision history.

Migration `0096_workshop_publication_capacity.sql` widens the serialized private
publication limit to the existing 512 KiB request ceiling. This accommodates
the canonical hypothesis/evidence bodies and JSON escaping without shrinking
their contracts. The atomic copy preserves every workshop head, immutable
revision, source attribution link, index and guard, with foreign keys enabled.

Migration `0097_publication_screening_context.sql` retains the complete bounded
publication-screening context on private moderation cases. The nullable immutable
field preserves existing cases and binds operator review to the same public
statement, publication history and pending batch material seen by the classifier.
