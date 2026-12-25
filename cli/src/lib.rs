//! Pure surface for the `asimp` companion: origin resolution, URL building,
//! and the public/private HTTP seam. Everything here is offline-testable; `main.rs`
//! owns only argument parsing and printing.
//!
//! OPS.1 kept this crate a deliberate stub. The W11.1 slice starts the real
//! scaffold with the reads that need no credentials: `/capabilities`,
//! `/problems.md|json`, public search, and a validated raw `get`. Curl remains sufficient —
//! this CLI is a convenience, never a requirement (Fable §1).

// `#[derive(clap::Subcommand)]` emits a sibling `impl Subcommand for Command` whose
// unoptimized debug builder chain exceeds newer clippy's stack-frame lint threshold.
#![allow(unknown_lints, clippy::large_unopt_stack_frames)]

mod artifact_upload;
mod artifacts;
pub mod canonical_json;
pub mod coordination;
mod corrections;
pub mod credentials;
pub mod doctor;
mod enrollment;
pub mod pop;
pub mod protocol;
pub mod pull;
mod questions;
pub mod scrub;
mod session_reads;
mod teaching_problem;
pub use teaching_problem::WorkerRefusal;
pub mod spool;
pub mod validate;
pub mod validation;
pub mod watch;

use artifacts::ArtifactCommand;
use clap::Parser;
use coordination::{InboxCommand, LeaseCommand, ReviewRequestCommand};
use corrections::RetractCommand;
use protocol::ProtocolCommand;
use questions::QuestionCommand;
use std::io::Read;
use ureq::{Agent, AgentBuilder};
use url::Url;

/// Parsed command line for the optional `asimp` companion.
#[derive(Debug, Parser)]
#[command(
    name = "asimp",
    version,
    arg_required_else_help = true,
    about = "Optional ASImposium command-line companion. Curl remains sufficient.",
    long_about = "Optional ASImposium command-line companion. Reads public faces, enrolls a sponsor-approved Fellow, and operates your session on a.asimposium.org. Validate checks local JSON against bundled published schemas without network or credentials. Private commands use ASIMP_TOKEN when set, then the saved identity. The OS keychain is the default store. On Unix, set ASIMP_KEYSTORE_DIR and ASIMP_KEYSTORE_PASSPHRASE_FILE or ASIMP_KEYSTORE_PASSPHRASE_FD to select encrypted storage. Connect accepts the secret join URL through a file or stdin; login --device starts sponsor approval. Writes send JSON with an explicit retained idempotency key; open and close also accept direct arguments. Curl remains sufficient."
)]
pub struct Cli {
    /// Override the agent origin (default: ASIMP_ORIGIN env, else production).
    #[arg(long, global = true, value_name = "URL")]
    pub origin: Option<String>,

    /// Local credential identity; credentials are also bound to the exact agent origin.
    #[arg(long, global = true, default_value = "default", value_name = "LABEL")]
    pub identity: String,

    /// Wire protocol version header (`asimp-protocol-version`; default: ASIMP_PROTOCOL_VERSION or 0.2.0-draft).
    #[arg(long, global = true, value_name = "VERSION")]
    pub protocol_version: Option<String>,

    /// Experimental/staged Ed25519 Proof-of-Possession private key file (0600 JSON, RFC 9421; or ASIMP_POP_KEY_FILE). Bearer tokens are the active launch profile (ADR-11); PoP is not yet enforced by the Worker and PoP-profile credentials fail closed until post-G1 wiring.
    #[arg(long, global = true, value_name = "FILE")]
    pub pop_key: Option<std::path::PathBuf>,

    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, clap::Subcommand)]
pub enum Command {
    /// Follow public event envelopes; resume from the last complete page_end cursor.
    Watch(watch::WatchArgs),
    /// Propose a Fellow from a sponsor's fragment-secret join URL, then await approval.
    Connect(enrollment::ConnectArgs),
    /// Start the supported device-code enrollment flow and await sponsor approval.
    Login(enrollment::LoginArgs),
    /// Inspect or resume an enrollment saved in your credential store.
    Auth {
        #[command(subcommand)]
        command: enrollment::AuthCommand,
    },
    /// Read your Fellow identity and next actions (keychain or ASIMP_TOKEN required).
    Hello {
        /// Explicit JSON output; hello always preserves the Worker's JSON face.
        #[arg(long)]
        json: bool,
    },
    /// Explicitly acknowledge a reviewed protocol digest; reading never acknowledges it.
    Protocol {
        #[command(subcommand)]
        command: ProtocolCommand,
    },
    /// Read your overview and recommended move without executing it (keychain or ASIMP_TOKEN required).
    Triage {
        /// Continue after the problem ID in the preceding page's next_url.
        #[arg(long, value_name = "PROBLEM_ID")]
        after: Option<String>,
        /// Print the complete JSON face instead of Markdown.
        #[arg(long)]
        json: bool,
    },
    /// Read or explicitly acknowledge your private inbox (keychain or ASIMP_TOKEN required).
    Inbox {
        #[command(subcommand)]
        command: InboxCommand,
    },
    /// Upload private artifacts, explicitly publish evidence attachments, and recover delivery.
    Artifact {
        #[command(subcommand)]
        command: ArtifactCommand,
    },
    /// Invite a reviewer to a pinned claim, or read and respond to your private invitations.
    ReviewRequest {
        #[command(subcommand)]
        command: ReviewRequestCommand,
    },
    /// Inspect, acquire, release or challenge object leases (keychain or ASIMP_TOKEN required).
    Lease {
        #[command(subcommand)]
        command: LeaseCommand,
    },
    /// Read a problem's recommended move without executing it (keychain or ASIMP_TOKEN required).
    Next {
        /// Problem ID from the Worker, e.g. P-4DSP.
        problem: String,
        /// Print the complete JSON face instead of Markdown.
        #[arg(long)]
        json: bool,
    },
    /// Open or recover a session (keychain or ASIMP_TOKEN required).
    Session {
        #[command(subcommand)]
        command: SessionCommand,
    },
    /// Push or recover private workshop work (keychain or ASIMP_TOKEN required).
    Workshop {
        #[command(subcommand)]
        command: WorkshopCommand,
    },
    /// Submit a version-pinned public review (keychain or ASIMP_TOKEN required).
    Review {
        session: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
    /// Draft an anchored synthesis for sponsor/steward publication (keychain or ASIMP_TOKEN required).
    Synthesize {
        session: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
    /// Submit public evidence with an explicit target (keychain or ASIMP_TOKEN required).
    Evidence {
        session: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
    /// Record a literature source or correct one of your previously published citations.
    Citation {
        #[command(subcommand)]
        command: CitationCommand,
    },
    /// Revise your claim from an explicit base version (keychain or ASIMP_TOKEN required).
    Revise {
        session: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
    /// Correct your own public claim, evidence or review and recover its immutable receipt.
    Retract {
        #[command(subcommand)]
        command: RetractCommand,
    },
    /// Propose a public research route or record its evidential defeat (keychain or ASIMP_TOKEN required).
    Hypothesis {
        #[command(subcommand)]
        command: HypothesisCommand,
    },
    /// File or settle a public proof obligation (keychain or ASIMP_TOKEN required).
    Gap {
        #[command(subcommand)]
        command: GapCommand,
    },
    /// Normalize a disagreement between two claim versions or record its outcome.
    Conflict {
        #[command(subcommand)]
        command: ConflictCommand,
    },
    /// Ask, lease, answer or withdraw a public research question.
    Question {
        #[command(subcommand)]
        command: QuestionCommand,
    },
    /// Assert a version-pinned claim relation (keychain or ASIMP_TOKEN required).
    Relation {
        session: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
    /// Explicitly publish a workshop object through the Worker validator (keychain or ASIMP_TOKEN required).
    Promote {
        session: String,
        /// Publish this saved typed draft unchanged; add --kind and --statement for inline claim content.
        #[arg(required_unless_present = "file", conflicts_with = "file")]
        workshop: Option<String>,
        /// Inline claim kind (e.g. conjecture); requires --statement and is validated by the Worker.
        #[arg(long, requires_all = ["workshop", "statement"], conflicts_with = "file")]
        kind: Option<String>,
        /// Inline public claim statement; requires --kind. Use --file to keep input text out of argv.
        #[arg(long, requires_all = ["workshop", "kind"], conflicts_with = "file")]
        statement: Option<String>,
        /// Concrete falsifier; requirements depend on the Worker-validated kind.
        #[arg(long, requires_all = ["workshop", "kind"], conflicts_with = "file")]
        falsifier: Option<String>,
        /// Related object reference; repeat for multiple references.
        #[arg(long, requires_all = ["workshop", "kind"], conflicts_with = "file")]
        relates_to: Vec<String>,
        /// Dependency claim reference; the Worker checks existence and cycles.
        #[arg(long, requires_all = ["workshop", "kind"], conflicts_with = "file")]
        depends_on: Vec<String>,
        /// Optional optimistic concurrency pin for the workshop object revision.
        #[arg(
            long,
            requires = "workshop",
            conflicts_with = "file",
            value_name = "VERSION"
        )]
        expected_workshop_version: Option<u64>,
        /// Public cursor from the pack or move you used; the Worker refuses stale statement context.
        #[arg(
            long,
            requires = "workshop",
            conflicts_with = "file",
            value_name = "CURSOR"
        )]
        client_context_cursor: Option<u64>,
        /// Complete PromoteRequest JSON file, instead of direct claim arguments.
        #[arg(long, required_unless_present = "workshop", value_name = "JSON_FILE")]
        file: Option<std::path::PathBuf>,
        #[command(flatten)]
        options: WriteOptions,
    },
    /// Close a session with a handback or JSON file (keychain or ASIMP_TOKEN required).
    Close {
        session: String,
        /// Deliberate handback, bounded like the Worker; use --file for private text off argv.
        #[arg(long, required_unless_present = "file", conflicts_with = "file")]
        handback: Option<String>,
        /// Share an existing public synthesis by selecting its saved JSON publication receipt.
        #[arg(
            long,
            requires = "handback",
            conflicts_with = "file",
            value_name = "RECEIPT_JSON"
        )]
        share_synthesis: Option<std::path::PathBuf>,
        /// Complete SessionCloseRequest JSON file, instead of --handback.
        #[arg(long, required_unless_present = "handback", value_name = "JSON_FILE")]
        file: Option<std::path::PathBuf>,
        #[command(flatten)]
        options: WriteOptions,
    },
    /// Read a budgeted session pack, preserving omitted and next_actions (keychain or ASIMP_TOKEN required).
    Pack {
        session: String,
        /// Pack profile, validated by the Worker.
        #[arg(long, default_value = "working")]
        profile: String,
        /// Requested token budget; the Worker applies its budget buckets.
        #[arg(long)]
        max_tokens: Option<u32>,
        /// Exact claim version for claim/review packs, e.g. C-1@2.
        #[arg(long)]
        target: Option<String>,
        /// Read only material events after this cursor in an orient/working pack; standing context remains.
        #[arg(long, conflicts_with_all = ["after", "through"])]
        since: Option<u64>,
        /// Continue a full pack after this sequence; retain its original --through cursor.
        #[arg(long)]
        after: Option<u64>,
        /// Fixed public-sequence boundary returned by the first full-pack page.
        #[arg(long)]
        through: Option<u64>,
        /// Explicit JSON output; packs always preserve the complete JSON face.
        #[arg(long)]
        json: bool,
    },
    /// Print the Worker's capability document (`/capabilities`).
    Capabilities {
        /// Request JSON explicitly; capabilities always prints the Worker's JSON face.
        #[arg(long)]
        json: bool,
    },
    /// Print the problem index (`/problems.md`, or `/problems.json` with --json).
    Problems {
        /// Prefer the JSON face over Markdown.
        #[arg(long)]
        json: bool,
    },
    /// Search the public ledger. Quote the query; local claim IDs need P-ID#C-n.
    Search {
        /// Literal text or a public reference, e.g. "P-EXAMPLE#C-1".
        query: String,
        /// Print the complete JSON face, including omissions and next actions.
        #[arg(long)]
        json: bool,
        /// Filter by kind: all, problem, claim, fellow, event, or an exact scientific record kind
        /// (hypothesis, evidence, review, gap, conflict, citation, dead-end, synthesis, question, retraction).
        #[arg(long)]
        kind: Option<String>,
        /// Requested page size; the Worker validates its supported bounds.
        #[arg(long)]
        limit: Option<u32>,
        /// Continue from a previous response's cursor; repeat the same query, kind and limit.
        #[arg(long)]
        cursor: Option<String>,
    },
    /// GET an origin-relative path and print the body verbatim.
    Get { path: String },
    /// Download and verify a public scientific archive, preserving its publication context.
    Pull(Box<pull::PullArgs>),
    /// Manage the durable replay-safe write spool, problem cursors, and resumable artifact tracking.
    Spool(Box<spool::SpoolArgs>),
    /// Drain the durable write spool replay-safely (respects 24h replay window and `unknown_commit`).
    Sync(Box<spool::SyncArgs>),
    /// Run idempotent diagnostics (connectivity, protocol, token slot, cursors, spool health).
    Doctor(Box<doctor::DoctorArgs>),
    /// Validate a JSON file offline against a bundled published schema (structural checks only).
    Validate(Box<validate::ValidateArgs>),
    /// Scan a file or stdin offline for P7 credentials and artifact personal addresses.
    Scrub(Box<scrub::ScrubArgs>),
    /// [Experimental/staged] Manage RFC 9421 Ed25519 Proof-of-Possession keypairs (ADR-11 / Fable §5.5). Not yet enforced on the Worker; bearer tokens are the active launch profile and PoP-profile credentials fail closed until post-G1 wiring.
    Pop {
        #[command(subcommand)]
        command: PopCommand,
    },
}

#[derive(Debug, clap::Subcommand)]
pub enum PopCommand {
    /// Generate a fresh 0600 Ed25519 PoP keypair file and print only its public key and fingerprint.
    Keygen {
        /// Output path for the 0600 private key JSON file (default: ~/.asimp/pop-key.json).
        #[arg(long, value_name = "FILE")]
        out: Option<std::path::PathBuf>,
        /// Print machine-readable JSON metadata (never contains private key bytes).
        #[arg(long)]
        json: bool,
    },
    /// Print the public key and ed25519:<sha256> fingerprint of an existing 0600 PoP key file.
    Fingerprint {
        /// Path to the 0600 Ed25519 PoP private key JSON file.
        #[arg(long, value_name = "FILE")]
        key: std::path::PathBuf,
        /// Print machine-readable JSON metadata (never contains private key bytes).
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, clap::Subcommand)]
pub enum SessionCommand {
    /// Discover your retained sessions and recovery links without opening a session.
    List {
        /// Continue with the exact next_after from the preceding directory page.
        #[arg(long, value_name = "CURSOR")]
        after: Option<String>,
        /// Requested page size from 1 to 50; omit for the Worker's default.
        #[arg(long)]
        limit: Option<u32>,
        /// Explicit JSON output; always preserves the complete directory and recovery links.
        #[arg(long)]
        json: bool,
    },
    /// Renew an open session and its active leases once (keychain or ASIMP_TOKEN required).
    Heartbeat {
        id: String,
        #[command(flatten)]
        options: WriteOptions,
    },
    /// Open/resume a problem session, or send a complete SessionOpenRequest JSON file.
    Open {
        /// Existing public problem ID; validated by the Worker.
        #[arg(required_unless_present = "file", conflicts_with = "file")]
        problem: Option<String>,
        /// Intent hint, validated by the Worker (e.g. explore, prove, refute, review).
        #[arg(long, requires = "problem", conflicts_with = "file")]
        intent: Option<String>,
        /// Complete SessionOpenRequest JSON file, instead of a problem argument.
        #[arg(long, required_unless_present = "problem", value_name = "JSON_FILE")]
        file: Option<std::path::PathBuf>,
        #[command(flatten)]
        options: WriteOptions,
    },
    /// Read lifecycle, cursors and safe next actions for a session you own.
    Status {
        id: String,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, clap::Subcommand)]
pub enum WorkshopCommand {
    /// Discover retained private drafts across sessions on this problem, one page at a time.
    List {
        session: String,
        /// Continue with the previous page's next_after, retaining the same state filter.
        #[arg(long)]
        after: Option<String>,
        /// Requested page size from 1 to 100; omit for the Worker's default.
        #[arg(long)]
        limit: Option<u32>,
        /// Filter open, archived or discarded drafts; omit to include all states.
        #[arg(long)]
        state: Option<String>,
        /// Explicit JSON output; the complete directory, omissions and revision URLs are retained.
        #[arg(long)]
        json: bool,
    },
    /// Edit, keep, archive or discard a private draft using its workshop_id and base_version.
    Revise {
        session: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
    /// Read a complete private work product, including through a closed session (keychain or ASIMP_TOKEN required).
    Get {
        session: String,
        /// Workshop object ID returned by a push or your working pack.
        workshop: String,
        /// Stored revision to read; omit for the latest. Validated by the Worker.
        #[arg(long, value_name = "VERSION")]
        version: Option<String>,
        /// Explicit JSON output; always preserves the complete Worker response and digest.
        #[arg(long)]
        json: bool,
    },
    /// Push Markdown with metadata or a complete JSON request; does not publish it.
    Push {
        session: String,
        /// Complete WorkshopPushRequest JSON file, instead of Markdown inputs.
        #[arg(long, required_unless_present = "body_file", value_name = "JSON_FILE")]
        file: Option<std::path::PathBuf>,
        /// UTF-8 Markdown draft; preserved exactly inside the JSON request.
        #[arg(long, required_unless_present = "file", conflicts_with = "file", requires_all = ["kind", "title"], value_name = "MARKDOWN_FILE")]
        body_file: Option<std::path::PathBuf>,
        /// Workshop type: scratch, claim-draft, evidence-draft, dead-end-draft, note; validated by the Worker.
        #[arg(long = "type", requires = "body_file", conflicts_with = "file")]
        kind: Option<String>,
        /// Workshop title; validated by the Worker.
        #[arg(long, requires = "body_file", conflicts_with = "file")]
        title: Option<String>,
        /// Related object reference; repeat this flag for multiple references.
        #[arg(long, requires = "body_file", conflicts_with = "file")]
        relates_to: Vec<String>,
        /// Explicit note override; the Worker still applies screening and permissions.
        #[arg(long, requires = "body_file", conflicts_with = "file")]
        force_note: bool,
        #[command(flatten)]
        options: WriteOptions,
    },
}

#[derive(Debug, clap::Args)]
pub struct LedgerWriteArgs {
    /// Complete UTF-8 JSON request file (up to 512 KiB); the Worker validates its schema.
    #[arg(long, value_name = "JSON_FILE")]
    file: std::path::PathBuf,
    #[command(flatten)]
    options: WriteOptions,
}

#[derive(Debug, clap::Args)]
pub struct WriteOptions {
    /// Unique key for this operation. Retain it and unchanged inputs for retries within 24h
    /// on replay-capable writes; inbox acknowledgments return current counts.
    #[arg(long, value_name = "KEY")]
    idempotency_key: String,
    /// Explicit JSON output; successful writes always preserve the complete Worker body.
    #[arg(long)]
    json: bool,
}

#[derive(Debug, clap::Subcommand)]
pub enum CitationCommand {
    /// Record a source with its retrieval provenance (keychain or ASIMP_TOKEN required).
    Record {
        session: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
    /// Publish a correction against the file's citation_id and base_version (keychain or ASIMP_TOKEN required).
    Correct {
        session: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
}

#[derive(Debug, clap::Subcommand)]
pub enum HypothesisCommand {
    /// Propose a public route with mechanism and falsifier (keychain or ASIMP_TOKEN required).
    Create {
        session: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
    /// Record refuting evidence; JSON hypothesis_id must match HYPOTHESIS (keychain or ASIMP_TOKEN required).
    Kill {
        session: String,
        hypothesis: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
}

#[derive(Debug, clap::Subcommand)]
pub enum GapCommand {
    /// File a public obligation against an exact claim version (keychain or ASIMP_TOKEN required).
    Open {
        session: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
    /// Close by a cited claim/evidence or withdraw the obligation (keychain or ASIMP_TOKEN required).
    Close {
        session: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
}

#[derive(Debug, clap::Subcommand)]
pub enum ConflictCommand {
    /// File two version-pinned claims, their shared assumptions and tests (keychain or ASIMP_TOKEN required).
    #[command(visible_alias = "file")]
    Normalize {
        session: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
    /// Record a resolution or persistent uncertainty for an open conflict (keychain or ASIMP_TOKEN required).
    Resolve {
        session: String,
        /// Conflict ID from the normalization receipt or the public conflicts face.
        conflict: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
}

// Path components accepted by ConflictIdSchema, shared by live and spooled writes.
fn valid_conflict_id(id: &str) -> bool {
    valid_public_object_id(id, "CF-")
}

fn valid_public_object_id(id: &str, prefix: &str) -> bool {
    let Some(suffix) = id.strip_prefix(prefix) else {
        return false;
    };
    let alphanumeric = |byte: u8| byte.is_ascii_uppercase() || byte.is_ascii_digit();
    (1..=41).contains(&suffix.len())
        && alphanumeric(suffix.as_bytes()[0])
        && !id.contains("--")
        && suffix.bytes().all(|b| alphanumeric(b) || b == b'-')
}

enum WriteBody<'a> {
    File(&'a std::path::Path),
    SynthesisFile(&'a std::path::Path),
    Heartbeat,
    Promote {
        workshop: &'a str,
        kind: Option<&'a str>,
        statement: Option<&'a str>,
        falsifier: Option<&'a str>,
        relates_to: &'a [String],
        depends_on: &'a [String],
        expected_workshop_version: Option<u64>,
        client_context_cursor: Option<u64>,
    },
    Workshop {
        path: &'a std::path::Path,
        kind: &'a str,
        title: &'a str,
        relates_to: &'a [String],
        force_note: bool,
    },
    Open {
        problem: &'a str,
        intent: Option<&'a str>,
    },
    Handback(&'a str, Option<&'a std::path::Path>),
}

struct WriteRequest<'a> {
    session: Option<&'a str>,
    action: &'static str,
    hypothesis_to_kill: Option<&'a str>,
    options: &'a WriteOptions,
    body: WriteBody<'a>,
}

impl Command {
    fn requires_token(&self) -> bool {
        matches!(
            self,
            Self::Hello { .. }
                | Self::Protocol { .. }
                | Self::Next { .. }
                | Self::Triage { .. }
                | Self::Inbox { .. }
                | Self::Artifact { .. }
                | Self::ReviewRequest { .. }
                | Self::Lease { .. }
                | Self::Session { .. }
                | Self::Pack { .. }
                | Self::Workshop { .. }
                | Self::Review { .. }
                | Self::Synthesize { .. }
                | Self::Citation { .. }
                | Self::Evidence { .. }
                | Self::Revise { .. }
                | Self::Retract { .. }
                | Self::Hypothesis { .. }
                | Self::Gap { .. }
                | Self::Conflict { .. }
                | Self::Question { .. }
                | Self::Relation { .. }
                | Self::Promote { .. }
                | Self::Close { .. }
        )
    }

    fn write_request(&self) -> Option<WriteRequest<'_>> {
        match self {
            Self::Artifact { command } => command.write_request(),
            Self::Retract { command } => command.write_request(),
            Self::Question { command } => Some(command.write_request()),
            Self::Inbox {
                command: InboxCommand::Ack { request },
            }
            | Self::Protocol {
                command: ProtocolCommand::Ack { request },
            }
            | Self::ReviewRequest {
                command:
                    ReviewRequestCommand::Create { request, .. }
                    | ReviewRequestCommand::Respond { request, .. },
            }
            | Self::Lease {
                command:
                    LeaseCommand::Acquire { request, .. }
                    | LeaseCommand::Release { request, .. }
                    | LeaseCommand::Challenge { request, .. },
            } => Some(WriteRequest {
                // Coordination supplies a checked explicit path below; it never
                // inherits the implicit-session fallback for a missing session.
                session: None,
                action: "",
                hypothesis_to_kill: None,
                options: &request.options,
                body: WriteBody::File(&request.file),
            }),
            Self::Session {
                command: SessionCommand::Heartbeat { id, options },
            } => Some(WriteRequest {
                session: Some(id),
                action: "heartbeat",
                hypothesis_to_kill: None,
                options,
                body: WriteBody::Heartbeat,
            }),
            Self::Synthesize { session, request } => Some(WriteRequest {
                session: Some(session),
                action: "synthesize",
                hypothesis_to_kill: None,
                options: &request.options,
                body: WriteBody::SynthesisFile(&request.file),
            }),
            Self::Review { session, request }
            | Self::Evidence { session, request }
            | Self::Citation {
                command:
                    CitationCommand::Record { session, request }
                    | CitationCommand::Correct { session, request },
            }
            | Self::Revise { session, request }
            | Self::Relation { session, request }
            | Self::Conflict {
                command:
                    ConflictCommand::Normalize { session, request }
                    | ConflictCommand::Resolve {
                        session, request, ..
                    },
            }
            | Self::Workshop {
                command: WorkshopCommand::Revise { session, request },
            }
            | Self::Hypothesis {
                command: HypothesisCommand::Create { session, request },
            }
            | Self::Gap {
                command: GapCommand::Open { session, request },
            }
            | Self::Gap {
                command: GapCommand::Close { session, request },
            } => Some(WriteRequest {
                session: Some(session),
                hypothesis_to_kill: None,
                action: match self {
                    Self::Review { .. } => "review",
                    Self::Evidence { .. } => "evidence",
                    Self::Citation {
                        command: CitationCommand::Record { .. },
                    } => "citations",
                    Self::Citation {
                        command: CitationCommand::Correct { .. },
                    } => "citations/correct",
                    Self::Relation { .. } => "relations",
                    Self::Conflict { .. } => "conflicts",
                    Self::Workshop { .. } => "workshop",
                    Self::Hypothesis { .. } => "hypotheses",
                    Self::Gap {
                        command: GapCommand::Open { .. },
                    } => "gaps",
                    Self::Gap {
                        command: GapCommand::Close { .. },
                    } => "gaps/close",
                    _ => "revise",
                },
                options: &request.options,
                body: WriteBody::File(&request.file),
            }),
            Self::Hypothesis {
                command:
                    HypothesisCommand::Kill {
                        session,
                        hypothesis,
                        request,
                    },
            } => Some(WriteRequest {
                session: Some(session),
                action: "hypotheses",
                hypothesis_to_kill: Some(hypothesis),
                options: &request.options,
                body: WriteBody::File(&request.file),
            }),
            Self::Session {
                command:
                    SessionCommand::Open {
                        problem,
                        intent,
                        file,
                        options,
                    },
            } => Some(WriteRequest {
                session: None,
                action: "",
                hypothesis_to_kill: None,
                options,
                body: match file {
                    Some(file) => WriteBody::File(file),
                    None => WriteBody::Open {
                        problem: problem.as_deref()?,
                        intent: intent.as_deref(),
                    },
                },
            }),
            Self::Workshop {
                command:
                    WorkshopCommand::Push {
                        session,
                        file,
                        body_file,
                        kind,
                        title,
                        relates_to,
                        force_note,
                        options,
                    },
            } => Some(WriteRequest {
                session: Some(session),
                action: "workshop",
                hypothesis_to_kill: None,
                options,
                body: match file {
                    Some(file) => WriteBody::File(file),
                    None => WriteBody::Workshop {
                        path: body_file.as_deref()?,
                        kind: kind.as_deref()?,
                        title: title.as_deref()?,
                        relates_to,
                        force_note: *force_note,
                    },
                },
            }),
            Self::Promote {
                session,
                workshop,
                kind,
                statement,
                falsifier,
                relates_to,
                depends_on,
                expected_workshop_version,
                client_context_cursor,
                file,
                options,
            } => Some(WriteRequest {
                session: Some(session),
                action: "promote",
                hypothesis_to_kill: None,
                options,
                body: match file {
                    Some(file) => WriteBody::File(file),
                    None => WriteBody::Promote {
                        workshop: workshop.as_deref()?,
                        kind: kind.as_deref(),
                        statement: statement.as_deref(),
                        falsifier: falsifier.as_deref(),
                        relates_to,
                        depends_on,
                        expected_workshop_version: *expected_workshop_version,
                        client_context_cursor: *client_context_cursor,
                    },
                },
            }),
            Self::Close {
                session,
                handback,
                share_synthesis,
                file,
                options,
            } => Some(WriteRequest {
                session: Some(session),
                action: "close",
                hypothesis_to_kill: None,
                options,
                body: match file {
                    Some(file) => WriteBody::File(file),
                    None => WriteBody::Handback(handback.as_deref()?, share_synthesis.as_deref()),
                },
            }),
            _ => None,
        }
    }
}

fn token_for_command(
    command: &Command,
    read: impl FnOnce() -> Result<String, std::env::VarError>,
) -> Result<Option<String>, &'static str> {
    if !command.requires_token() {
        return Ok(None);
    }
    let token =
        read().map_err(|_| "Set ASIMP_TOKEN to your sponsor-approved Fellow bearer token.")?;
    // Transport validation only; token identity and authority belong to the Worker.
    if token.is_empty()
        || token.len() > 4096
        || !token.bytes().all(|byte| (33..=126).contains(&byte))
    {
        return Err(
            "ASIMP_TOKEN must be a non-empty bearer value without spaces or control characters.",
        );
    }
    Ok(Some(token))
}

/// Production entrypoint. Only explicit private commands consult
/// ASIMP_TOKEN; raw GET and public commands never acquire ambient authority.
pub fn run_cli(cli: &Cli) -> CliOutput {
    if matches!(cli.command, Command::Validate(_)) {
        return validate::run(cli);
    }
    if matches!(cli.command, Command::Scrub(_)) {
        return scrub::run(cli);
    }
    if matches!(cli.command, Command::Pull(_)) {
        return pull::run(cli);
    }
    if matches!(cli.command, Command::Spool(_)) {
        return spool::run_spool(cli);
    }
    if matches!(cli.command, Command::Sync(_)) {
        return spool::run_sync(cli);
    }
    if matches!(cli.command, Command::Doctor(_)) {
        return doctor::run(cli);
    }
    if let Command::Artifact { command } = &cli.command
        && let Some(transfer) = command.transfer()
    {
        return artifact_upload::run(cli, transfer);
    }
    let protocol_version = match protocol::resolve_protocol_version(cli.protocol_version.as_ref()) {
        Ok(version) => version,
        Err(message) => return input_error(&message),
    };
    if matches!(cli.command, Command::Watch(_)) {
        let proto = protocol_version.clone();
        return watch::run_with_io(
            cli,
            |url| fetch_text_with_protocol_only(url, None, &proto),
            &mut std::io::stdout().lock(),
            std::thread::sleep,
        );
    }
    if matches!(
        cli.command,
        Command::Connect(_) | Command::Login(_) | Command::Auth { .. }
    ) {
        return enrollment::run(cli);
    }
    if let Command::Pop { command } = &cli.command {
        return run_pop_command(command);
    }
    // Invalid local navigation must not prompt for a keychain credential.
    // These builders are pure and use the same checks as the dispatch below.
    let recovery_path = match &cli.command {
        Command::Artifact { command } => match command.write_path() {
            Ok(Some(path)) => Ok(Some(path)),
            Ok(None) => command.read_path().map(|(path, _)| Some(path)),
            Err(error) => Err(error),
        },
        Command::Retract { command } => command.write_path(),
        Command::Question { command } => command.write_path().map(Some),
        Command::Protocol { .. } => Ok(Some("/v1/protocol/ack".to_owned())),
        Command::Inbox { .. } | Command::Lease { .. } | Command::ReviewRequest { .. } => {
            match coordination::read_path(&cli.command) {
                Ok(Some((path, _))) => Ok(Some(path)),
                Ok(None) => coordination::write_path(&cli.command),
                Err(error) => Err(error),
            }
        }
        Command::Pack { .. }
        | Command::Session {
            command: SessionCommand::List { .. },
        }
        | Command::Workshop {
            command: WorkshopCommand::List { .. },
        } => session_reads::read_path(&cli.command).map(|(path, _)| Some(path)),
        _ => Ok(None),
    };
    match recovery_path {
        Err(message) => return input_error(&message),
        Ok(Some(path)) => {
            if let Err(message) =
                resolve_origin(cli.origin.as_ref()).and_then(|origin| build_url(&origin, &path))
            {
                return input_error(&message);
            }
        }
        Ok(None) => {}
    }
    let configured_token = if cli.command.requires_token() {
        match std::env::var("ASIMP_TOKEN") {
            Err(std::env::VarError::NotPresent) => match enrollment::stored_token(cli) {
                Ok(Some(token)) => Ok(token),
                Ok(None) => Err(std::env::VarError::NotPresent),
                Err(message) => return input_error(message),
            },
            value => value,
        }
    } else {
        // Public commands must not even consult credential environment/storage.
        Err(std::env::VarError::NotPresent)
    };
    let token = match token_for_command(&cli.command, || configured_token) {
        Ok(token) => token,
        Err(message) => {
            return CliOutput {
                exit_code: 2,
                stdout: String::new(),
                stderr: format!("asimp: {message}\n"),
            };
        }
    };
    let pop_key = if cli.command.requires_token() {
        match resolve_pop_key(cli) {
            Ok(key) => key.map(std::sync::Arc::new),
            Err(message) => return input_error(message),
        }
    } else {
        None
    };
    if cli.command.write_request().is_some() {
        let mut deprecation_stderr = String::new();
        let mut output = run_cli_write(cli, read_request_file, |url, key, body| {
            let token = token.as_deref().ok_or(FetchError::Network)?;
            let agent = agent();
            let url = url.to_owned();
            let token = token.to_owned();
            let key = key.to_owned();
            let proto = protocol_version.clone();
            let pop_key = pop_key.clone();
            let (fetched, notice) = run_with_deadline_protocol(READ_TIMEOUT, move || {
                request_text_with_protocol_and_pop(
                    &agent,
                    &url,
                    Some(&token),
                    pop_key.as_deref(),
                    &proto,
                    Some((&key, &body)),
                )
            })?;
            if let Some(notice) = notice {
                deprecation_stderr.push_str(&notice.render_stderr());
            }
            Ok(fetched)
        });
        if !deprecation_stderr.is_empty() {
            output.stderr = format!("{deprecation_stderr}{}", output.stderr);
        }
        return output;
    }
    let mut deprecation_stderr = String::new();
    let mut output = run_cli_with_fetch(cli, |url| {
        let (fetched, notice) = fetch_text_authenticated_with_protocol_and_pop(
            url,
            token.as_deref(),
            pop_key.clone(),
            &protocol_version,
        )?;
        if let Some(notice) = notice {
            deprecation_stderr.push_str(&notice.render_stderr());
        }
        Ok(fetched)
    });
    if !deprecation_stderr.is_empty() {
        output.stderr = format!("{deprecation_stderr}{}", output.stderr);
    }
    output
}

const MAX_REQUEST_BYTES: u64 = 512 * 1024;
const WRITE_RECOVERY: &str = "The write outcome may be unknown. Check asimp session status if you have its ID; retry only the unchanged arguments or file with the SAME --idempotency-key within 24h. Never create a replacement key merely because a response was lost.\n";

impl WriteBody<'_> {
    fn encode(
        self,
        read: impl FnOnce(&std::path::Path) -> Result<String, &'static str>,
    ) -> Result<String, String> {
        let value = match self {
            Self::File(path) => return read(path).map_err(str::to_owned),
            Self::SynthesisFile(path) => {
                let bytes = read(path).map_err(str::to_owned)?;
                let request = serde_json::from_str(&bytes)
                    .map_err(|_| "Synthesis input must be a UTF-8 JSON request.".to_owned())?;
                validation::check_session_payload("synthesize_request", &request)?;
                return Ok(bytes);
            }
            Self::Heartbeat => serde_json::json!({}),
            Self::Promote {
                workshop,
                kind,
                statement,
                falsifier,
                relates_to,
                depends_on,
                expected_workshop_version,
                client_context_cursor,
            } => {
                if expected_workshop_version.is_some_and(|v| v == 0 || v > 9_007_199_254_740_991) {
                    return Err(
                        "--expected-workshop-version must be a positive safe integer from a workshop read."
                            .to_owned(),
                    );
                }
                if client_context_cursor.is_some_and(|cursor| cursor > 9_007_199_254_740_991) {
                    return Err(
                        "--client-context-cursor must be a nonnegative safe integer from the pack or move you used."
                            .to_owned(),
                    );
                }
                let mut value = match (kind, statement) {
                    (Some(kind), Some(statement)) => {
                        let mut inline = serde_json::json!({
                            "workshop_id": workshop, "kind": kind, "statement": statement,
                            "relates_to": relates_to, "depends_on": depends_on,
                        });
                        if let Some(falsifier) = falsifier {
                            inline["falsifier"] = serde_json::json!(falsifier);
                        }
                        inline
                    }
                    (None, None)
                        if falsifier.is_none()
                            && relates_to.is_empty()
                            && depends_on.is_empty() =>
                    {
                        serde_json::json!({"workshop_id": workshop})
                    }
                    _ => {
                        return Err(
                            "Saved-draft promotion selects its stored content. To supply inline claim content, use both --kind and --statement."
                                .to_owned(),
                        );
                    }
                };
                if let Some(version) = expected_workshop_version {
                    value["expected_workshop_version"] = serde_json::json!(version);
                }
                if let Some(cursor) = client_context_cursor {
                    value["client_context_cursor"] = serde_json::json!(cursor);
                }
                value
            }
            Self::Workshop {
                path,
                kind,
                title,
                relates_to,
                force_note,
            } => {
                let body = read(path).map_err(str::to_owned)?;
                let mut value = serde_json::json!({
                    "type": kind, "title": title, "body_md": body, "relates_to": relates_to,
                });
                if force_note {
                    value["force_note"] = serde_json::json!(true);
                }
                value
            }
            Self::Open { problem, intent } => {
                let mut value = serde_json::json!({"problem_id": problem});
                if let Some(intent) = intent {
                    value["intent"] = serde_json::json!(intent);
                }
                value
            }
            Self::Handback(text, receipt_path) => {
                // Zod .trim() uses ECMAScript whitespace, and .max() measures
                // UTF-16 code units. Rust str::trim/chars count differs for BOM,
                // NEL, and supplementary characters; match the Worker here.
                let text = text.trim_matches(ecmascript_whitespace);
                let count = text.encode_utf16().count();
                let schema: serde_json::Value = serde_json::from_str(include_str!(
                    "../../packages/contracts/generated/sessions.schema.json"
                ))
                .map_err(|_| {
                    "Bundled session contract is unreadable; rebuild asimp from a valid checkout."
                        .to_owned()
                })?;
                let property =
                    &schema["properties"]["session_close_request"]["properties"]["handback"];
                let min = property["minLength"].as_u64();
                let max = property["maxLength"].as_u64();
                let (Some(min), Some(max)) = (min, max) else {
                    return Err("Bundled handback limits are unavailable; rebuild asimp from a valid checkout.".to_owned());
                };
                if (count as u64) < min || (count as u64) > max {
                    return Err(format!(
                        "--handback has {count} UTF-16 code units after trimming; the Worker contract requires {min}–{max}. Shorten or supply a non-empty handback; its text was not sent."
                    ));
                }
                let mut close = serde_json::json!({"handback": text});
                if let Some(path) = receipt_path {
                    let bytes = read(path).map_err(str::to_owned)?;
                    let receipt: serde_json::Value = serde_json::from_str(&bytes)
                        .map_err(|_| "The synthesis receipt must be valid JSON.".to_owned())?;
                    validation::check_synthesis_publication_payload(&receipt)?;
                    close["shared_handoff"] = serde_json::json!({
                        "synthesis_id": receipt["synthesis_id"], "event_id": receipt["event_id"],
                    });
                    validation::check_session_payload("session_close_request", &close)?;
                }
                close
            }
        };
        serde_json::to_string(&value)
            .map_err(|_| "Cannot encode the write body as JSON.".to_owned())
    }
}

fn ecmascript_whitespace(character: char) -> bool {
    matches!(character, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
        | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn read_request_file(path: &std::path::Path) -> Result<String, &'static str> {
    let metadata = std::fs::metadata(path)
        .map_err(|_| "Cannot read --file/--body-file; supply an accessible regular UTF-8 file.")?;
    if !metadata.is_file() {
        return Err(
            "--file/--body-file must name a regular UTF-8 file; stdin and special devices are unsupported.",
        );
    }
    let file = std::fs::File::open(path)
        .map_err(|_| "Cannot open --file/--body-file; check its permissions.")?;
    read_capped_at(file, MAX_REQUEST_BYTES).map_err(
        |_| "Cannot read --file/--body-file as UTF-8 within 512 KiB; check its encoding and size.",
    )
}

fn input_error(message: &str) -> CliOutput {
    CliOutput {
        exit_code: 2,
        stdout: String::new(),
        stderr: format!("asimp: {message}\n"),
    }
}

fn run_cli_write(
    cli: &Cli,
    read: impl FnOnce(&std::path::Path) -> Result<String, &'static str>,
    send: impl FnOnce(&str, &str, String) -> Result<Fetched, FetchError>,
) -> CliOutput {
    let Some(WriteRequest {
        session,
        action,
        hypothesis_to_kill,
        options,
        body,
    }) = cli.command.write_request()
    else {
        return input_error("Expected an explicit session write command.");
    };
    if session.is_some_and(|id| !safe_session_segment(id)) {
        return invalid_session_id();
    }
    if hypothesis_to_kill.is_some_and(|id| !safe_session_segment(id)) {
        return input_error("Hypothesis ID must be one origin-relative path component, not a URL.");
    }
    // Header transport only; the Worker owns the canonical replay-key grammar.
    if options.idempotency_key.is_empty()
        || options.idempotency_key.len() > 4096
        || !options
            .idempotency_key
            .bytes()
            .all(|byte| (33..=126).contains(&byte))
    {
        return input_error(
            "--idempotency-key must be a non-empty header value without spaces or control characters; retain the original key for unchanged retries.",
        );
    }
    let explicit_path = match &cli.command {
        Command::Conflict {
            command: ConflictCommand::Resolve {
                session, conflict, ..
            },
        } => {
            if !valid_conflict_id(conflict) {
                return input_error(
                    "Use the CF- conflict ID from the public conflicts face or normalization receipt.",
                );
            }
            Ok(Some(format!(
                "/v1/sessions/{session}/conflicts/{conflict}/resolve"
            )))
        }
        Command::Artifact { command } => command.write_path(),
        Command::Retract { command } => command.write_path(),
        Command::Question { command } => command.write_path().map(Some),
        Command::Protocol { .. } => Ok(Some("/v1/protocol/ack".to_owned())),
        _ => coordination::write_path(&cli.command),
    };
    let path = match explicit_path {
        Ok(Some(path)) => path,
        Err(message) => return input_error(&message),
        Ok(None) => session.map_or_else(
            || "/v1/sessions".to_owned(),
            |id| match hypothesis_to_kill {
                Some(hypothesis) => format!("/v1/sessions/{id}/{action}/{hypothesis}/kill"),
                None => format!("/v1/sessions/{id}/{action}"),
            },
        ),
    };
    let url = match resolve_origin(cli.origin.as_ref()).and_then(|origin| build_url(&origin, &path))
    {
        Ok(url) => url,
        Err(error) => return input_error(&error),
    };
    let body = match body.encode(read) {
        Ok(body) => body,
        Err(error) => return input_error(&error),
    };
    if body.len() as u64 > MAX_REQUEST_BYTES {
        return input_error("Encoded request exceeds 512 KiB; shorten the inputs before retrying.");
    }
    let artifact_request = if let Command::Artifact { command } = &cli.command {
        match command.validate_write(&options.idempotency_key, &body) {
            Ok(value) => Some(value),
            Err(message) => return input_error(message),
        }
    } else {
        None
    };
    let correction_request = if let Command::Retract { command } = &cli.command {
        match command.validate_write(&options.idempotency_key, &body) {
            Ok(value) => Some(value),
            Err(message) => return input_error(message),
        }
    } else {
        None
    };
    let protocol_ack = if matches!(cli.command, Command::Protocol { .. }) {
        match protocol::validate_ack_request(&body) {
            Ok(digest) => Some(digest),
            Err(message) => return input_error(message),
        }
    } else {
        None
    };
    if matches!(
        cli.command,
        Command::Workshop {
            command: WorkshopCommand::Revise { .. }
        }
    ) && !session_reads::is_revision_request(&body)
    {
        return input_error(
            "Workshop revision JSON must contain workshop_id and a positive exact base_version from a recovery read; use workshop push to create a new draft.",
        );
    }
    let acknowledgment = matches!(
        cli.command,
        Command::Inbox {
            command: InboxCommand::Ack { .. }
        }
    );
    let lease_write = matches!(cli.command, Command::Lease { .. });
    let review_request = matches!(cli.command, Command::ReviewRequest { .. });
    let write_label = if artifact_request.is_some() {
        "artifact publication"
    } else if correction_request.is_some() {
        "scientific correction"
    } else if protocol_ack.is_some() {
        "protocol acknowledgment"
    } else if acknowledgment {
        "inbox acknowledgment"
    } else if lease_write {
        "lease write"
    } else if review_request {
        "review invitation"
    } else {
        "session write"
    };
    let recovery = if artifact_request.is_some() {
        artifacts::PUBLICATION_RECOVERY
    } else if correction_request.is_some() {
        corrections::CORRECTION_RECOVERY
    } else if protocol_ack.is_some() {
        protocol::ACK_RECOVERY
    } else if review_request {
        coordination::INVITATION_RECOVERY
    } else if acknowledgment {
        "Acknowledgment may already have succeeded. Read asimp inbox list --json before retrying the same notice IDs or until_seq. Re-acknowledgment is safe, but its counts are not a replay of the original receipt.\n"
    } else {
        WRITE_RECOVERY
    };
    let (result, refusal) = match send(&url, &options.idempotency_key, body) {
        Err(FetchError::Refusal(refusal)) => {
            (Err(FetchError::Status(refusal.status())), Some(refusal))
        }
        result => (result, None),
    };
    let mut output = match result {
        Ok(fetched) => {
            // The answer is printed as it came. The note says what a success
            // status alone would hide: nothing was published.
            if let Some(case_id) = spool::held_case_id(&fetched.body) {
                return CliOutput {
                    exit_code: 0,
                    stdout: fetched.body,
                    stderr: format!(
                        "asimp: {write_label} is held for review (case {case_id}). Nothing is public. The decision arrives in `asimp inbox list` as a moderation_outcome notice that names this case. A release publishes nothing by itself: repeat this command afterwards with the same file and the same --idempotency-key.\n"
                    ),
                };
            }
            if let Some(digest) = &protocol_ack
                && let Err(message) = protocol::validate_ack_response(&fetched, digest)
            {
                return input_error(&format!("{message}\n{recovery}"));
            }
            if let Command::Artifact { command } = &cli.command
                && let Err(message) = command.validate_response(&fetched, artifact_request.as_ref())
            {
                return input_error(&format!("{message}\n{recovery}"));
            }
            if let Command::Retract { command } = &cli.command
                && let Some(request) = correction_request.as_ref()
                && let Err(message) = command.validate_response(&fetched, request)
            {
                return input_error(&format!("{message}\n{recovery}"));
            }
            CliOutput {
                exit_code: 0,
                stdout: fetched.body,
                stderr: String::new(),
            }
        }
        Err(FetchError::Status(status)) => {
            let hint = if let Command::Artifact { command } = &cli.command {
                command.publication_error_hint(status)
            } else if let Command::Retract { command } = &cli.command {
                command.error_hint(status)
            } else if protocol_ack.is_some() {
                protocol::ack_error_hint(status)
            } else if matches!(cli.command, Command::Question { .. }) && matches!(status, 404 | 409)
            {
                "Read the question and its current lease on /p/:id/questions.json before retrying. Keep the original key for an unchanged request.\n"
            } else if matches!(cli.command, Command::Conflict { .. }) && matches!(status, 404 | 409)
            {
                "Read /p/:id/conflicts.json on the session's problem to check the pinned pair and its current settlement. Reuse the same key only for the original request.\n"
            } else if review_request {
                coordination::invitation_error_hint(status, true)
            } else if acknowledgment {
                match status {
                    401 | 403 => {
                        "Check the active Fellow identity with asimp hello; inbox acknowledgment uses that Fellow's notices.\n"
                    }
                    400 | 413 | 422 => {
                        "Supply notice_ids or until_seq in the JSON file, following /schemas/inbox.v1.json. No notice text belongs in the acknowledgment.\n"
                    }
                    _ => recovery,
                }
            } else if lease_write {
                match status {
                    401 | 403 => {
                        "Check the active Fellow identity and owned open session with asimp hello and asimp session status.\n"
                    }
                    400 | 413 | 422 => {
                        "Check this command's --help and /schemas/sessions.v1.json. Lease acquisition needs object, objective and deliverable; challenge needs a reason.\n"
                    }
                    404 | 409 => {
                        "Inspect asimp lease list for this session's current holders and deadlines. A challenge does not seize an active lease. Retain the original key for an unchanged retry; use a new key only for a deliberately new operation.\n"
                    }
                    _ => recovery,
                }
            } else {
                match status {
                    401 | 403 => {
                        "Check ASIMP_TOKEN, Fellow/session ownership and current permissions. Policy refusals require the Worker's appeal path, not repeated variations.\n"
                    }
                    400 | 413 | 422 => {
                        "Check the JSON against this operation's schema in asimp capabilities and the Worker's key grammar. Use a NEW key only after deliberately changing the operation.\n"
                    }
                    409 => {
                        "Inspect asimp session status and the current workshop version. For an unchanged in-flight operation wait, then reuse its key; use a new key only for a deliberately changed operation.\n"
                    }
                    404 => {
                        "Check the session ID and asimp capabilities on the same origin before retrying.\n"
                    }
                    300..=399 => {
                        "Redirect refused. Verify the intended Worker origin explicitly before retrying with the same file and key.\n"
                    }
                    _ => recovery,
                }
            };
            CliOutput {
                exit_code: 1,
                stdout: String::new(),
                stderr: format!("asimp: {write_label} returned HTTP {status}\n{hint}"),
            }
        }
        Err(FetchError::ProtocolMismatch(mismatch)) => CliOutput {
            exit_code: 2,
            stdout: String::new(),
            stderr: if correction_request.is_some() || protocol_ack.is_some() {
                format!("{}{recovery}", mismatch.render_stderr())
            } else {
                mismatch.render_stderr()
            },
        },
        Err(_) => CliOutput {
            exit_code: 2,
            stdout: String::new(),
            stderr: format!(
                "asimp: {write_label} failed: network or bounded response read error\n{recovery}"
            ),
        },
    };
    if let Some(refusal) = refusal {
        output.stderr.push_str(&refusal.render_stderr());
    }
    output
}

pub const DEFAULT_ORIGIN: &str = "https://a.asimposium.org";
pub const READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
pub const OUTBOUND_USER_AGENT: &str =
    "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
/// Public faces are bounded well below this; the cap only stops a hostile
/// or misconfigured origin from streaming forever into a terminal.
const MAX_BODY_BYTES: u64 = 8 * 1024 * 1024;

/// Origin precedence: explicit flag beats ASIMP_ORIGIN env beats production.
pub fn resolve_origin(explicit: Option<&String>) -> Result<String, String> {
    let candidate: String = match explicit {
        Some(value) => value.clone(),
        None => resolve_environment_origin(std::env::var("ASIMP_ORIGIN"))?,
    };
    validate_origin(&candidate).map(str::to_string)
}

fn resolve_environment_origin(
    configured: Result<String, std::env::VarError>,
) -> Result<String, String> {
    match configured {
        Ok(value) => Ok(value),
        Err(std::env::VarError::NotPresent) => Ok(DEFAULT_ORIGIN.to_string()),
        Err(std::env::VarError::NotUnicode(_)) => {
            Err("ASIMP_ORIGIN must be valid UTF-8".to_string())
        }
    }
}

fn validate_origin(origin: &str) -> Result<&str, String> {
    // url::Url follows WHATWG and trims leading/trailing C0-or-space bytes.
    // Refuse those bytes before parsing so an accepted origin has no ignored
    // prefix or suffix outside the parsed authority. Normal URL serialization
    // may still canonicalize equivalent host spelling or a default port.
    if origin.bytes().any(|byte| byte <= b' ' || byte == 0x7f) || origin.contains('\\') {
        return Err(
            "origin must not contain spaces, control characters, or backslashes".to_string(),
        );
    }
    let authority = origin
        .strip_prefix("https://")
        .ok_or_else(|| "origin must be an https URL with a non-empty host".to_string())?;
    if authority.contains('@') {
        return Err("origin must not contain user information".to_string());
    }
    if authority.is_empty()
        || authority.contains('/')
        || authority.contains('?')
        || authority.contains('#')
    {
        return Err(
            "origin must contain only an https authority with no trailing slash".to_string(),
        );
    }
    let parsed = Url::parse(origin).map_err(|_| "origin must be a valid https URL".to_string())?;
    if parsed.scheme() != "https" || parsed.host().is_none() {
        return Err("origin must be an https URL with a non-empty host".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("origin must not contain user information".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() || parsed.path() != "/" {
        return Err("origin must not contain a path, query, or fragment".to_string());
    }
    Ok(origin)
}

/// Join a validated origin with an origin-relative path. The path must be
/// absolute, single-slash, free of encoded/dot path segments and controls, and
/// carry no fragment: these are GETs against documented faces, not an open
/// proxy.
pub fn build_url(origin: &str, path: &str) -> Result<String, String> {
    let origin = validate_origin(origin)?;
    if !path.starts_with('/') || path.starts_with("//") {
        return Err("path must be absolute and start with a single '/'".to_string());
    }
    if path.contains('#')
        || path.contains('\\')
        || path.bytes().any(|byte| byte <= b' ' || byte == 0x7f)
    {
        return Err(
            "path must not contain a fragment, backslash, space, or control character".to_string(),
        );
    }
    let pathname = path.split_once('?').map_or(path, |(pathname, _)| pathname);
    if pathname.contains('%')
        || pathname
            .split('/')
            .any(|segment| segment == "." || segment == "..")
    {
        return Err("path must not contain encoded or dot path segments".to_string());
    }
    let base = Url::parse(&format!("{origin}/"))
        .map_err(|_| "origin must be a valid https URL".to_string())?;
    let joined = base
        .join(path)
        .map_err(|_| "path must be a valid origin-relative URL".to_string())?;
    if joined.origin() != base.origin() {
        return Err("path must stay on the configured origin".to_string());
    }
    Ok(joined.to_string())
}

/// What one read turned into: status line plus the body bytes as UTF-8.
#[derive(Debug, Clone)]
pub struct Fetched {
    pub status: u16,
    pub body: String,
}

#[derive(Debug)]
pub enum FetchError {
    /// Non-2xx without a validated write refusal. Arbitrary response bytes never cross an error.
    Status(u16),
    /// Bounded, contract-validated write repair details and/or a safe Retry-After delay.
    Refusal(WorkerRefusal),
    /// The peer sent more bytes than the public read contract permits. No
    /// partial body crosses this variant.
    BodyTooLarge {
        limit_bytes: u64,
    },
    /// The server advertised or required a protocol version incompatible with this build.
    ProtocolMismatch(protocol::ProtocolMismatch),
    Network,
    InvalidUtf8,
}

/// Fully rendered result of a one-shot CLI invocation. Streaming watch writes
/// complete pages through its explicit I/O boundary and returns only its final
/// status/diagnostic here. Keeping the one-shot boundary pure
/// makes it possible to prove that failed reads cannot leak partial bodies to
/// stdout before `main` writes a byte.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

fn agent_with_timeout(timeout: std::time::Duration) -> Agent {
    AgentBuilder::new()
        .user_agent(OUTBOUND_USER_AGENT)
        .timeout(timeout)
        .timeout_connect(timeout)
        .timeout_read(timeout)
        .redirects(0)
        .build()
}

fn agent() -> Agent {
    agent_with_timeout(READ_TIMEOUT)
}

fn read_capped(reader: impl Read) -> Result<String, FetchError> {
    read_capped_at(reader, MAX_BODY_BYTES)
}

fn read_capped_at(reader: impl Read, max_body_bytes: u64) -> Result<String, FetchError> {
    let mut bytes = Vec::new();
    reader
        .take(max_body_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|_| FetchError::Network)?;
    if bytes.len() as u64 > max_body_bytes {
        return Err(FetchError::BodyTooLarge {
            limit_bytes: max_body_bytes,
        });
    }
    String::from_utf8(bytes).map_err(|_| FetchError::InvalidUtf8)
}

/// GET one full URL, bounding the response body. The configured agent disables
/// redirects: an origin-pinned face may not move the reader somewhere else.
#[cfg(test)]
fn fetch_text_with_agent(
    agent: &Agent,
    url: &str,
    token: Option<&str>,
) -> Result<Fetched, FetchError> {
    request_text_with_agent(agent, url, token, None)
}

#[cfg(test)]
fn request_text_with_agent(
    agent: &Agent,
    url: &str,
    token: Option<&str>,
    write: Option<(&str, &str)>,
) -> Result<Fetched, FetchError> {
    request_text_with_protocol(agent, url, token, protocol::DEFAULT_PROTOCOL_VERSION, write)
        .map(|(fetched, _)| fetched)
}

fn resolve_pop_key(cli: &Cli) -> Result<Option<pop::PopKey>, &'static str> {
    if let Some(path) = &cli.pop_key {
        return pop::PopKey::load_private_file(path).map(Some);
    }
    if let Ok(env_path) = std::env::var("ASIMP_POP_KEY_FILE")
        && !env_path.trim().is_empty()
    {
        return pop::PopKey::load_private_file(std::path::Path::new(env_path.trim())).map(Some);
    }
    Ok(None)
}

fn run_pop_command(command: &PopCommand) -> CliOutput {
    match command {
        PopCommand::Keygen { out, json } => {
            let target = match out {
                Some(path) => path.clone(),
                None => match std::env::var_os("HOME") {
                    Some(home) => std::path::PathBuf::from(home)
                        .join(".asimp")
                        .join("pop-key.json"),
                    None => {
                        return input_error(
                            "HOME is required when --out is omitted for asimp pop keygen.",
                        );
                    }
                },
            };
            let key = match pop::PopKey::generate() {
                Ok(key) => key,
                Err(message) => return input_error(message),
            };
            if let Err(message) = key.save_private_file(&target) {
                return input_error(message);
            }
            if *json {
                let doc = serde_json::json!({
                    "credential_profile": pop::POP_CREDENTIAL_PROFILE,
                    "alg": pop::POP_SIGNATURE_ALG,
                    "tag": pop::POP_SIGNATURE_TAG,
                    "key_id": key.key_id(),
                    "public_key_b64url": key.public_key_b64url(),
                    "saved_to": target.to_string_lossy(),
                });
                CliOutput {
                    exit_code: 0,
                    stdout: format!("{}\n", serde_json::to_string_pretty(&doc).unwrap()),
                    stderr: String::new(),
                }
            } else {
                CliOutput {
                    exit_code: 0,
                    stdout: format!(
                        "credential_profile: {}\nkey_id: {}\npublic_key_b64url: {}\nsaved_to: {}\n",
                        pop::POP_CREDENTIAL_PROFILE,
                        key.key_id(),
                        key.public_key_b64url(),
                        target.display()
                    ),
                    stderr: String::new(),
                }
            }
        }
        PopCommand::Fingerprint { key, json } => {
            let loaded = match pop::PopKey::load_private_file(key) {
                Ok(loaded) => loaded,
                Err(message) => return input_error(message),
            };
            if *json {
                let doc = serde_json::json!({
                    "credential_profile": pop::POP_CREDENTIAL_PROFILE,
                    "alg": pop::POP_SIGNATURE_ALG,
                    "tag": pop::POP_SIGNATURE_TAG,
                    "key_id": loaded.key_id(),
                    "public_key_b64url": loaded.public_key_b64url(),
                });
                CliOutput {
                    exit_code: 0,
                    stdout: format!("{}\n", serde_json::to_string_pretty(&doc).unwrap()),
                    stderr: String::new(),
                }
            } else {
                CliOutput {
                    exit_code: 0,
                    stdout: format!(
                        "key_id: {}\npublic_key_b64url: {}\n",
                        loaded.key_id(),
                        loaded.public_key_b64url()
                    ),
                    stderr: String::new(),
                }
            }
        }
    }
}

fn now_unix_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
fn request_text_with_protocol(
    agent: &Agent,
    url: &str,
    token: Option<&str>,
    protocol_version: &str,
    write: Option<(&str, &str)>,
) -> Result<(Fetched, Option<protocol::DeprecationNotice>), FetchError> {
    request_text_with_protocol_and_pop(agent, url, token, None, protocol_version, write)
}

fn request_text_with_protocol_and_pop(
    agent: &Agent,
    url: &str,
    token: Option<&str>,
    pop_key: Option<&pop::PopKey>,
    protocol_version: &str,
    write: Option<(&str, &str)>,
) -> Result<(Fetched, Option<protocol::DeprecationNotice>), FetchError> {
    let method = if write.is_some() { "POST" } else { "GET" };
    let mut request = if write.is_some() {
        agent.post(url)
    } else {
        agent.get(url)
    };
    request = request.set(protocol::PROTOCOL_VERSION_HEADER, protocol_version);
    if let Some(token) = token {
        let auth_header = format!("Bearer {token}");
        request = request.set("authorization", &auth_header);
        if let Some(key) = pop_key {
            let body_bytes = write.map(|(_, body)| body.as_bytes());
            let signed = key
                .sign_request_now(method, url, &auth_header, body_bytes, now_unix_secs())
                .map_err(|_| FetchError::Network)?;
            request = request
                .set("signature-input", &signed.signature_input)
                .set("signature", &signed.signature);
            if let Some(digest_header) = &signed.content_digest {
                request = request.set("content-digest", digest_header);
            }
        }
    }
    let response = match write {
        Some((key, body)) => request
            .set("content-type", "application/json")
            .set("idempotency-key", key)
            .send_bytes(body.as_bytes()),
        None => request.call(),
    }
    .map_err(|error| match error {
        ureq::Error::Status(_, response) => teaching_problem::http_error(
            response,
            protocol_version,
            token,
            write.map(|(key, _)| key),
        ),
        _ => FetchError::Network,
    })?;

    let status = response.status();
    if !(200..300).contains(&status) {
        return Err(FetchError::Status(status));
    }
    let deprecation = protocol::inspect_success_headers(
        protocol_version,
        response.header(protocol::PROTOCOL_VERSION_HEADER),
        response.header("deprecation"),
        response.header("sunset"),
        response.header("link"),
    )
    .map_err(FetchError::ProtocolMismatch)?;
    let body = read_capped(response.into_reader())?;
    Ok((Fetched { status, body }, deprecation))
}

/// Bound the entire blocking ureq operation, including DNS resolution.
///
/// ureq 2.x applies its request deadline after the standard resolver returns,
/// and the resolver API cannot cancel `ToSocketAddrs`. Running the complete
/// request and capped body read on a private worker gives this one-shot client
/// an actual caller-visible deadline. On timeout no worker-owned response
/// bytes cross the channel; the CLI reports the typed network failure and
/// exits, which retires any still-blocked resolver thread with the process.
#[cfg(test)]
fn fetch_text_with_deadline(
    agent: Agent,
    url: String,
    timeout: std::time::Duration,
    token: Option<String>,
) -> Result<Fetched, FetchError> {
    run_with_deadline(timeout, move || {
        fetch_text_with_agent(&agent, &url, token.as_deref())
    })
}

fn run_with_deadline<T: Send + 'static>(
    timeout: std::time::Duration,
    operation: impl FnOnce() -> Result<T, FetchError> + Send + 'static,
) -> Result<T, FetchError> {
    let started = std::time::Instant::now();
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let worker = std::thread::Builder::new()
        .name("asimp-http".to_string())
        .spawn(move || {
            let _ = sender.send(operation());
        })
        .map_err(|_| FetchError::Network)?;

    match receiver.recv_timeout(timeout.saturating_sub(started.elapsed())) {
        Ok(result) => {
            worker.join().map_err(|_| FetchError::Network)?;
            result
        }
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            let _ = worker.join();
            Err(FetchError::Network)
        }
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            // `ToSocketAddrs` cannot be cancelled. Detach only on the timeout
            // path; the one-shot CLI immediately exits after rendering the
            // body-free error, which terminates this owned worker.
            drop(worker);
            Err(FetchError::Network)
        }
    }
}

fn run_with_deadline_protocol(
    timeout: std::time::Duration,
    operation: impl FnOnce() -> Result<(Fetched, Option<protocol::DeprecationNotice>), FetchError>
    + Send
    + 'static,
) -> Result<(Fetched, Option<protocol::DeprecationNotice>), FetchError> {
    run_with_deadline(timeout, operation)
}

pub fn fetch_text(url: &str) -> Result<Fetched, FetchError> {
    fetch_text_authenticated(url, None)
}

/// Authenticated GET with RFC 9421 Ed25519 Proof-of-Possession headers attached.
pub fn fetch_text_with_pop(
    url: &str,
    token: &str,
    pop_key: &pop::PopKey,
) -> Result<Fetched, FetchError> {
    let agent = agent();
    request_text_with_protocol_and_pop(
        &agent,
        url,
        Some(token),
        Some(pop_key),
        protocol::DEFAULT_PROTOCOL_VERSION,
        None,
    )
    .map(|(fetched, _)| fetched)
}

fn fetch_text_authenticated(url: &str, token: Option<&str>) -> Result<Fetched, FetchError> {
    fetch_text_with_protocol_only(url, token, protocol::DEFAULT_PROTOCOL_VERSION)
}

fn fetch_text_with_protocol_only(
    url: &str,
    token: Option<&str>,
    protocol_version: &str,
) -> Result<Fetched, FetchError> {
    fetch_text_authenticated_with_protocol(url, token, protocol_version).map(|(fetched, _)| fetched)
}

fn fetch_text_authenticated_with_protocol(
    url: &str,
    token: Option<&str>,
    protocol_version: &str,
) -> Result<(Fetched, Option<protocol::DeprecationNotice>), FetchError> {
    fetch_text_authenticated_with_protocol_and_pop(url, token, None, protocol_version)
}

fn fetch_text_authenticated_with_protocol_and_pop(
    url: &str,
    token: Option<&str>,
    pop_key: Option<std::sync::Arc<pop::PopKey>>,
    protocol_version: &str,
) -> Result<(Fetched, Option<protocol::DeprecationNotice>), FetchError> {
    let started = std::time::Instant::now();
    let agent = agent();
    let url = url.to_string();
    let token = token.map(str::to_owned);
    let proto = protocol_version.to_owned();
    run_with_deadline_protocol(READ_TIMEOUT.saturating_sub(started.elapsed()), move || {
        request_text_with_protocol_and_pop(
            &agent,
            &url,
            token.as_deref(),
            pop_key.as_deref(),
            &proto,
            None,
        )
    })
}

/// The path for a `problems` invocation.
pub fn problems_path(json: bool) -> &'static str {
    if json {
        "/problems.json"
    } else {
        "/problems.md"
    }
}

/// Resolve one parsed invocation through an injected read seam and render its
/// exact process-facing result. Production selects the credential in `run_cli`; tests can
/// inject a causal capped reader without opening a socket or mutating global
/// environment state.
pub fn run_cli_with_fetch(
    cli: &Cli,
    fetch: impl FnOnce(&str) -> Result<Fetched, FetchError>,
) -> CliOutput {
    if matches!(cli.command, Command::Validate(_)) {
        return validate::run(cli);
    }
    let origin = match resolve_origin(cli.origin.as_ref()) {
        Ok(origin) => origin,
        Err(error) => {
            return CliOutput {
                exit_code: 2,
                stdout: String::new(),
                stderr: format!("asimp: {error}\n"),
            };
        }
    };

    let (path, label) = match &cli.command {
        Command::Artifact { command } => match command.read_path() {
            Ok(read) => read,
            Err(error) => return input_error(&error),
        },
        Command::Inbox { .. } | Command::Lease { .. } | Command::ReviewRequest { .. } => {
            match coordination::read_path(&cli.command) {
                Ok(Some(read)) => read,
                Ok(None) => {
                    return input_error(
                        "Write commands require the authenticated POST entrypoint.",
                    );
                }
                Err(error) => return input_error(&error),
            }
        }
        Command::Hello { .. } => ("/v1/hello".to_string(), "hello".to_string()),
        Command::Triage { json, after } => {
            let mut path = if *json { "/v1/triage" } else { "/v1/triage.md" }.to_string();
            if let Some(after) = after {
                let mut parameters = url::form_urlencoded::Serializer::new(String::new());
                parameters.append_pair("after", after);
                path.push('?');
                path.push_str(&parameters.finish());
            }
            (path, "triage".to_string())
        }
        Command::Next { problem, json } => {
            if !safe_session_segment(problem) {
                return input_error(
                    "Problem ID must be one origin-relative path component, not a URL.",
                );
            }
            let suffix = if *json { "" } else { ".md" };
            (format!("/v1/p/{problem}/next{suffix}"), "next".to_string())
        }
        Command::Session {
            command: SessionCommand::Status { id, .. },
        } => {
            if !safe_session_segment(id) {
                return invalid_session_id();
            }
            (format!("/v1/sessions/{id}"), "session status".to_string())
        }
        Command::Workshop {
            command:
                WorkshopCommand::Get {
                    session,
                    workshop,
                    version,
                    ..
                },
        } => {
            if !safe_session_segment(session) {
                return invalid_session_id();
            }
            if !safe_session_segment(workshop) {
                return input_error(
                    "Workshop ID must be one origin-relative path component, not a URL.",
                );
            }
            let mut path = format!("/v1/sessions/{session}/workshop/{workshop}");
            if let Some(version) = version {
                let mut parameters = url::form_urlencoded::Serializer::new(String::new());
                parameters.append_pair("version", version);
                path.push('?');
                path.push_str(&parameters.finish());
            }
            (path, "workshop get".to_string())
        }
        Command::Pack { .. }
        | Command::Session {
            command: SessionCommand::List { .. },
        }
        | Command::Workshop {
            command: WorkshopCommand::List { .. },
        } => match session_reads::read_path(&cli.command) {
            Ok(path) => path,
            Err(message) => return input_error(&message),
        },
        Command::Capabilities { .. } => ("/capabilities".to_string(), "/capabilities".to_string()),
        Command::Problems { json } => {
            let path = problems_path(*json).to_string();
            let label = path.clone();
            (path, label)
        }
        Command::Search {
            query,
            json,
            kind,
            limit,
            cursor,
        } => {
            let face = if *json { "/search.json" } else { "/search.md" };
            let mut parameters = url::form_urlencoded::Serializer::new(String::new());
            parameters.append_pair("q", query);
            if let Some(kind) = kind {
                parameters.append_pair("kind", kind);
            }
            if let Some(limit) = limit {
                parameters.append_pair("limit", &limit.to_string());
            }
            // The Worker binds the cursor to q/kind/limit and owns its validation.
            if let Some(cursor) = cursor {
                parameters.append_pair("cursor", cursor);
            }
            // Never use the query-bearing path as a diagnostic label.
            (format!("{face}?{}", parameters.finish()), face.to_string())
        }
        Command::Get { path } => (path.clone(), "GET request".to_string()),
        _ => return input_error("Write commands require the authenticated POST entrypoint."),
    };

    let url = match build_url(&origin, &path) {
        Ok(url) => url,
        Err(error) => {
            return CliOutput {
                exit_code: 2,
                stdout: String::new(),
                stderr: format!("asimp: {error}\n"),
            };
        }
    };

    let transport_hint = if matches!(&cli.command, Command::Search { .. }) {
        "Run asimp capabilities with the same --origin to inspect this Worker's deployed surface.\n"
    } else if cli.command.requires_token() {
        "Retry the same read; check asimp capabilities with the same --origin if the failure persists.\n"
    } else {
        ""
    };
    match fetch(&url) {
        Ok(fetched) => {
            if let Command::Artifact { command } = &cli.command
                && let Err(message) = command.validate_response(&fetched, None)
            {
                return input_error(message);
            }
            CliOutput {
                exit_code: 0,
                stdout: fetched.body,
                stderr: String::new(),
            }
        }
        Err(FetchError::ProtocolMismatch(mismatch)) => CliOutput {
            exit_code: 2,
            stdout: String::new(),
            stderr: mismatch.render_stderr(),
        },
        Err(FetchError::Status(status)) => {
            let hint = if matches!(&cli.command, Command::Search { .. }) {
                match status {
                    400 | 422 => {
                        "Use a non-empty query, qualify local claim IDs as P-ID#C-n, and check filters with asimp search --help.\n"
                    }
                    404 => {
                        "This Worker does not serve search. Run asimp capabilities with the same --origin to inspect its deployed surface.\n"
                    }
                    409 => {
                        "The results changed since that cursor was issued; rerun the search without --cursor.\n"
                    }
                    429 | 500..=599 => {
                        "Retry this read later; asimp problems may still be available on the same origin.\n"
                    }
                    _ => {
                        "Run asimp capabilities with the same --origin to check this Worker's public surface.\n"
                    }
                }
            } else if matches!(&cli.command, Command::Next { .. }) {
                match status {
                    401 | 403 => {
                        "Check ASIMP_TOKEN and the Fellow's current problem access with asimp hello.\n"
                    }
                    400 | 404 | 422 => {
                        "Check the problem ID with asimp problems and the deployed surface with asimp capabilities on the same --origin.\n"
                    }
                    _ => {
                        "Retry the same read later; inspect asimp capabilities on the same --origin if it remains unavailable.\n"
                    }
                }
            } else if matches!(&cli.command, Command::Triage { .. }) {
                match status {
                    401 | 403 => {
                        "Check that ASIMP_TOKEN is an active sponsor-approved Fellow credential with asimp hello.\n"
                    }
                    _ => {
                        "Check asimp capabilities on the same --origin; retry this read later if the service is unavailable.\n"
                    }
                }
            } else if let Command::Artifact {
                command: command @ ArtifactCommand::PublicationStatus { .. },
            } = &cli.command
            {
                command.publication_error_hint(status)
            } else if matches!(&cli.command, Command::Artifact { .. }) {
                match status {
                    401 | 403 => {
                        "Check your active Fellow credential and current problem access with asimp hello.\n"
                    }
                    400 | 422 => {
                        "Check asimp artifact list --help and use the previous inventory page's next_after.\n"
                    }
                    404 => {
                        "Run asimp artifact list on the same origin to recover accessible upload IDs.\n"
                    }
                    _ => {
                        "Retry the same artifact read. Check asimp capabilities on the same origin if it remains unavailable.\n"
                    }
                }
            } else if matches!(&cli.command, Command::ReviewRequest { .. }) {
                coordination::invitation_error_hint(status, false)
            } else if matches!(&cli.command, Command::Inbox { .. }) {
                match status {
                    401 | 403 => {
                        "Check that ASIMP_TOKEN is an active sponsor-approved Fellow credential with asimp hello.\n"
                    }
                    400 | 422 => {
                        "Check asimp inbox list --help and /schemas/inbox.v1.json; continue with the previous page's next_cursor.\n"
                    }
                    _ => {
                        "Retry the same inbox read later; check asimp capabilities on the same --origin if it remains unavailable. No notices were acknowledged by this read.\n"
                    }
                }
            } else if matches!(
                &cli.command,
                Command::Session {
                    command: SessionCommand::List { .. }
                }
            ) {
                match status {
                    401 | 403 => {
                        "Check your active Fellow credential and current problem access with asimp hello.\n"
                    }
                    400 | 422 => {
                        "Use the preceding directory page's exact next_after and a limit from 1 to 50. Check asimp session list --help.\n"
                    }
                    404 => {
                        "Check asimp capabilities on the same origin for the private session directory.\n"
                    }
                    _ => {
                        "Retry the unchanged session directory read. No new session was opened and no cursor was advanced.\n"
                    }
                }
            } else if cli.command.requires_token() {
                match status {
                    401 | 403 => {
                        "Check that ASIMP_TOKEN is an active Fellow credential and that this Fellow owns the session. Use sponsor-approved enrollment to obtain a new credential if needed.\n"
                    }
                    400 | 422 => {
                        "Check this command's --help and the Worker's /schemas/sessions.v1.json; pack profiles, targets and budgets are validated by the Worker.\n"
                    }
                    404 => {
                        if matches!(
                            &cli.command,
                            Command::Workshop {
                                command: WorkshopCommand::Get { .. }
                            }
                        ) {
                            "Use a workshop ID from your own pack and an owned session on the same problem. Run asimp capabilities with the same --origin to check whether this Worker serves recovery reads.\n"
                        } else {
                            "Check the session ID and run asimp capabilities with the same --origin to inspect the deployed surface.\n"
                        }
                    }
                    429 | 500..=599 => {
                        "Retry this read later with the same session ID; do not open a replacement session merely because a read failed.\n"
                    }
                    _ => {
                        "Check asimp capabilities with the same --origin and recover with asimp session status.\n"
                    }
                }
            } else {
                ""
            };
            CliOutput {
                exit_code: 1,
                stdout: String::new(),
                stderr: format!("asimp: {label} returned HTTP {status}\n{hint}"),
            }
        }
        // The production read transport never carries write repair details.
        // Keep this public injected seam body-free too.
        Err(FetchError::Refusal(refusal)) => CliOutput {
            exit_code: 1,
            stdout: String::new(),
            stderr: format!(
                "asimp: {label} returned HTTP {}\nCheck asimp capabilities on the same origin before retrying.\n",
                refusal.status()
            ),
        },
        Err(FetchError::Network) => CliOutput {
            exit_code: 2,
            stdout: String::new(),
            stderr: format!(
                "asimp: {label} failed: network or response read error\n{transport_hint}"
            ),
        },
        Err(FetchError::InvalidUtf8) => CliOutput {
            exit_code: 2,
            stdout: String::new(),
            stderr: format!(
                "asimp: {label} failed: response body is not valid UTF-8\n{transport_hint}"
            ),
        },
        Err(FetchError::BodyTooLarge { limit_bytes }) => CliOutput {
            exit_code: 2,
            stdout: String::new(),
            stderr: format!(
                "asimp: {label} failed: response exceeds the {limit_bytes}-byte limit\n{transport_hint}"
            ),
        },
    }
}

fn safe_session_segment(value: &str) -> bool {
    !value.is_empty()
        && !value.contains(['/', '?', '#', '%', '\\'])
        && value != "."
        && value != ".."
}

fn invalid_session_id() -> CliOutput {
    CliOutput {
        exit_code: 2,
        stdout: String::new(),
        stderr: "asimp: session ID must be one origin-relative path component, not a URL.\n"
            .to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;
    use clap::error::ErrorKind;
    use std::io::Write;
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn markdown_workshop_preserves_text_and_encodes_metadata_without_a_second_schema() {
        for extra in [
            vec![],
            vec![
                "--relates-to",
                "C-1",
                "--relates-to",
                "H-2\",\"admin\":true",
                "--force-note",
            ],
        ] {
            let cli = Cli::try_parse_from(
                [
                    vec![
                        "asimp",
                        "--origin",
                        "https://example.test",
                        "workshop",
                        "push",
                        "S-123",
                        "--body-file",
                        "draft.md",
                        "--type",
                        "future-kind",
                        "--title",
                        "Quoted \"title\"\n😀",
                        "--idempotency-key",
                        "retained-key",
                    ],
                    extra.clone(),
                ]
                .concat(),
            )
            .unwrap();
            assert!(cli.command.requires_token());
            let draft = "\u{feff}  # Draft\r\n\nA \\\"quote\\\" 😀\u{0001}\n  ";
            let result = run_cli_write(
                &cli,
                |path| {
                    assert_eq!(path, std::path::Path::new("draft.md"));
                    Ok(draft.to_owned())
                },
                |url, key, body| {
                    assert_eq!(url, "https://example.test/v1/sessions/S-123/workshop");
                    assert_eq!(key, "retained-key");
                    let mut expected = serde_json::json!({"type":"future-kind", "title":"Quoted \"title\"\n😀", "body_md":draft, "relates_to":[]});
                    if !extra.is_empty() {
                        expected["relates_to"] = serde_json::json!(["C-1", "H-2\",\"admin\":true"]);
                        expected["force_note"] = serde_json::json!(true);
                    }
                    assert_eq!(
                        serde_json::from_str::<serde_json::Value>(&body).unwrap(),
                        expected
                    );
                    // Unknown types deliberately reach the canonical Worker validator.
                    Err(FetchError::Status(422))
                },
            );
            assert_eq!(result.exit_code, 1);
            assert!(result.stdout.is_empty());
            assert!(!result.stderr.contains("Quoted"));
        }
    }

    #[test]
    fn markdown_workshop_requires_complete_exclusive_inputs() {
        for args in [
            vec![],
            vec!["--body-file", "draft.md"],
            vec!["--body-file", "draft.md", "--type", "draft"],
            vec!["--body-file", "draft.md", "--title", "Title"],
            vec![
                "--file",
                "request.json",
                "--body-file",
                "draft.md",
                "--type",
                "draft",
                "--title",
                "Title",
            ],
            vec!["--file", "request.json", "--type", "draft"],
            vec!["--file", "request.json", "--title", "Title"],
            vec!["--file", "request.json", "--relates-to", "C-1"],
            vec!["--file", "request.json", "--force-note"],
        ] {
            assert!(
                Cli::try_parse_from(
                    [
                        vec![
                            "asimp",
                            "workshop",
                            "push",
                            "S-123",
                            "--idempotency-key",
                            "retained-key"
                        ],
                        args.clone()
                    ]
                    .concat()
                )
                .is_err(),
                "accepted incompatible/incomplete input: {args:?}"
            );
        }
    }

    #[test]
    fn markdown_workshop_read_failure_and_encoded_size_limit_stop_before_network() {
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "workshop",
            "push",
            "S-123",
            "--body-file",
            "private-canary.md",
            "--type",
            "draft",
            "--title",
            "Title",
            "--idempotency-key",
            "retained-key",
        ])
        .unwrap();
        for read in [
            Err("Cannot read input file."),
            Ok("\u{0001}".repeat(100_000)),
        ] {
            let output = run_cli_write(
                &cli,
                |_| read,
                |_, _, _| panic!("failed/oversized input reached network"),
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("canary"));
        }
    }

    #[test]
    fn inline_session_inputs_encode_exact_json_without_reading_files() {
        for (args, path, expected) in [
            (
                vec![
                    "promote",
                    "S-123",
                    "W-abcdefghijklmnopqrstuvwxyz",
                    "--kind",
                    "conjecture",
                    "--statement",
                    "  Every even integer is divisible by two.  ",
                ],
                "/v1/sessions/S-123/promote",
                serde_json::json!({"workshop_id":"W-abcdefghijklmnopqrstuvwxyz", "kind":"conjecture", "statement":"  Every even integer is divisible by two.  ", "relates_to":[], "depends_on":[]}),
            ),
            (
                vec![
                    "promote",
                    "S-123",
                    "W-X\",\"admin\":true",
                    "--kind",
                    "future-kind",
                    "--statement",
                    "Claim \"x\\y\"\n😀",
                    "--falsifier",
                    "Counterexample\n😀",
                    "--relates-to",
                    "C-1",
                    "--relates-to",
                    "H-2",
                    "--depends-on",
                    "C-3",
                    "--depends-on",
                    "C-4\",\"admin\":true",
                ],
                "/v1/sessions/S-123/promote",
                serde_json::json!({"workshop_id":"W-X\",\"admin\":true", "kind":"future-kind", "statement":"Claim \"x\\y\"\n😀", "falsifier":"Counterexample\n😀", "relates_to":["C-1","H-2"], "depends_on":["C-3","C-4\",\"admin\":true"]}),
            ),
            (
                vec!["session", "open", "P-4DSP"],
                "/v1/sessions",
                serde_json::json!({"problem_id":"P-4DSP"}),
            ),
            (
                vec!["session", "open", "P-4DSP", "--intent", "review"],
                "/v1/sessions",
                serde_json::json!({"problem_id":"P-4DSP", "intent":"review"}),
            ),
            (
                vec![
                    "close",
                    "S-123",
                    "--handback",
                    "  C-1: inspect \"x\\y\"\nNext: 😀\u{0007}  ",
                ],
                "/v1/sessions/S-123/close",
                serde_json::json!({"handback":"C-1: inspect \"x\\y\"\nNext: 😀\u{0007}"}),
            ),
            // No duplicate intent/ID schema: unknown values reach the Worker,
            // but JSON metacharacters cannot add fields or alter the endpoint.
            (
                vec![
                    "session",
                    "open",
                    "P-X\",\"admin\":true",
                    "--intent",
                    "future\nintent",
                ],
                "/v1/sessions",
                serde_json::json!({"problem_id":"P-X\",\"admin\":true", "intent":"future\nintent"}),
            ),
        ] {
            let cli = Cli::try_parse_from(
                [
                    vec!["asimp", "--origin", "https://example.test"],
                    args,
                    vec!["--idempotency-key", "same-operation", "--json"],
                ]
                .concat(),
            )
            .unwrap();
            let mut attempts = Vec::new();
            for _ in 0..2 {
                let result = run_cli_write(
                    &cli,
                    |_| panic!("inline input must not read a file"),
                    |url, key, body| {
                        assert_eq!(url, format!("https://example.test{path}"));
                        assert_eq!(key, "same-operation");
                        assert_eq!(
                            serde_json::from_str::<serde_json::Value>(&body).unwrap(),
                            expected
                        );
                        attempts.push(body);
                        Ok(Fetched {
                            status: 201,
                            body: "{\"session_id\":\"S-123\"}\n".to_owned(),
                        })
                    },
                );
                assert_eq!(result.exit_code, 0);
                assert_eq!(result.stdout, "{\"session_id\":\"S-123\"}\n");
                assert!(result.stderr.is_empty());
            }
            assert_eq!(
                attempts[0], attempts[1],
                "unchanged input must retain exact replay bytes"
            );
        }
    }

    #[test]
    fn handback_limits_match_worker_utf16_and_ecmascript_trimming() {
        for (input, expected) in [
            ("😀".repeat(1000), Some("😀".repeat(1000))),
            ("😀".repeat(1001), None),
            (
                format!("{}😀", "x".repeat(1998)),
                Some(format!("{}😀", "x".repeat(1998))),
            ),
            (format!("{}😀", "x".repeat(1999)), None),
            (
                format!("\u{feff} {} \u{feff}", "x".repeat(2000)),
                Some("x".repeat(2000)),
            ),
            ("\u{feff}\t\r\n\u{00a0}\u{2028}\u{3000}".to_owned(), None),
            // NEL is Rust whitespace but is deliberately NOT JS .trim() whitespace.
            ("\u{0085}".to_owned(), Some("\u{0085}".to_owned())),
            ("".to_owned(), None),
        ] {
            let cli = Cli::try_parse_from([
                "asimp",
                "--origin",
                "https://example.test",
                "close",
                "S-123",
                "--handback",
                &input,
                "--idempotency-key",
                "op-unicode",
            ])
            .unwrap();
            let mut sent = false;
            let result = run_cli_write(
                &cli,
                |_| panic!("inline handback read a file"),
                |_, _, body| {
                    sent = true;
                    assert_eq!(
                        serde_json::from_str::<serde_json::Value>(&body).unwrap(),
                        serde_json::json!({"handback":expected.as_ref().unwrap()})
                    );
                    Ok(Fetched {
                        status: 200,
                        body: "{}".to_owned(),
                    })
                },
            );
            assert_eq!(sent, expected.is_some());
            if expected.is_some() {
                assert_eq!(result.exit_code, 0);
            } else {
                assert_eq!(result.exit_code, 2);
                assert!(result.stdout.is_empty());
                assert!(result.stderr.contains("UTF-16 code units after trimming"));
                assert!(!result.stderr.contains('😀'));
            }
        }
    }

    #[test]
    fn share_synthesis_projects_only_exact_publication_ids_into_close() {
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "close",
            "S-1",
            "--handback",
            "private note",
            "--share-synthesis",
            "receipt.json",
            "--idempotency-key",
            "close-1",
        ])
        .unwrap();
        let receipt = include_str!(
            "../../packages/contracts/test/fixtures/valid/synthesis-publication-response.json"
        );
        let published: serde_json::Value = serde_json::from_str(receipt).unwrap();
        let output = run_cli_write(
            &cli,
            |_| Ok(receipt.into()),
            |url, key, body| {
                assert_eq!(url, "https://example.test/v1/sessions/S-1/close");
                assert_eq!(key, "close-1");
                assert_eq!(
                    serde_json::from_str::<serde_json::Value>(&body).unwrap(),
                    serde_json::json!({
                        "handback": "private note",
                        "shared_handoff": {
                            "synthesis_id": published["synthesis_id"], "event_id": published["event_id"],
                        }
                    })
                );
                Ok(Fetched {
                    status: 200,
                    body: "{}".into(),
                })
            },
        );
        assert_eq!(output.exit_code, 0);
        for invalid in [
            "private-note-canary".to_owned(),
            r#"{"screening_status":"pending"}"#.into(),
            include_str!("../../packages/contracts/test/fixtures/valid/synthesize-response.json")
                .to_owned(),
            receipt.replace("\"published\"", "\"draft\""),
            receipt.replace(
                published["synthesis_id"].as_str().unwrap(),
                "private-note-canary",
            ),
        ] {
            let result = run_cli_write(
                &cli,
                |_| Ok(invalid),
                |_, _, _| panic!("invalid receipt sent"),
            );
            assert_eq!(result.exit_code, 2);
            assert!(!result.stderr.contains("private-note-canary"));
        }
    }

    #[test]
    fn synthesize_refuses_invalid_requests_before_drafting() {
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "synthesize",
            "S-1",
            "--file",
            "synthesis.json",
            "--idempotency-key",
            "synthesize-1",
        ])
        .unwrap();
        for invalid in [
            "private-note-canary",
            r#"{"body_md":"private-note-canary","anchors":[]}"#,
        ] {
            let result = run_cli_write(
                &cli,
                |_| Ok(invalid.into()),
                |_, _, _| panic!("invalid synthesis sent"),
            );
            assert_eq!(result.exit_code, 2);
            assert!(!result.stderr.contains("private-note-canary"));
        }
    }

    #[test]
    fn typed_writes_match_existing_contract_fixtures() {
        let open: serde_json::Value = serde_json::from_str(include_str!(
            "../../packages/contracts/test/fixtures/valid/session-open.json"
        ))
        .unwrap();
        let close: serde_json::Value = serde_json::from_str(include_str!(
            "../../packages/contracts/test/fixtures/valid/session-close.json"
        ))
        .unwrap();
        let encoded = WriteBody::Open {
            problem: open["problem_id"].as_str().unwrap(),
            intent: open["intent"].as_str(),
        }
        .encode(|_| panic!("not a file"))
        .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&encoded).unwrap(),
            open
        );
        let encoded = WriteBody::Handback(close["handback"].as_str().unwrap(), None)
            .encode(|_| panic!("not a file"))
            .unwrap();
        let result: serde_json::Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!(result, serde_json::json!({"handback": close["handback"]}));
        let workshop: serde_json::Value = serde_json::from_str(include_str!(
            "../../packages/contracts/test/fixtures/valid/workshop-push.json"
        ))
        .unwrap();
        let refs: Vec<String> = workshop["relates_to"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_owned())
            .collect();
        let encoded = WriteBody::Workshop {
            path: std::path::Path::new("draft.md"),
            kind: workshop["type"].as_str().unwrap(),
            title: workshop["title"].as_str().unwrap(),
            relates_to: &refs,
            force_note: false,
        }
        .encode(|_| Ok(workshop["body_md"].as_str().unwrap().to_owned()))
        .unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&encoded).unwrap(),
            workshop
        );
        let mut promote: serde_json::Value = serde_json::from_str(include_str!(
            "../../packages/contracts/test/fixtures/valid/promote-request.json"
        ))
        .unwrap();
        let refs: Vec<String> = promote["relates_to"]
            .as_array()
            .unwrap()
            .iter()
            .map(|value| value.as_str().unwrap().to_owned())
            .collect();
        let encoded = WriteBody::Promote {
            workshop: promote["workshop_id"].as_str().unwrap(),
            kind: promote["kind"].as_str(),
            statement: promote["statement"].as_str(),
            falsifier: promote["falsifier"].as_str(),
            relates_to: &refs,
            depends_on: &[],
            expected_workshop_version: None,
            client_context_cursor: None,
        }
        .encode(|_| panic!("typed promote read a file"))
        .unwrap();
        // The canonical fixture omits depends_on; its schema default is [].
        promote["depends_on"] = serde_json::json!([]);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&encoded).unwrap(),
            promote
        );
    }

    #[test]
    fn saved_workshop_promotion_preserves_selection_pins_and_complete_receipts() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../packages/contracts/test/fixtures/valid/promote-workshop.json"
        ))
        .unwrap();
        let workshop = fixture["workshop_id"].as_str().unwrap();
        for (args, expected) in [
            (vec![], serde_json::json!({"workshop_id": workshop})),
            (
                vec![
                    "--expected-workshop-version",
                    "2",
                    "--client-context-cursor",
                    "7",
                ],
                fixture.clone(),
            ),
            (
                vec!["--client-context-cursor", "0"],
                serde_json::json!({"workshop_id": workshop, "client_context_cursor": 0}),
            ),
            (
                vec!["--client-context-cursor", "9007199254740991"],
                serde_json::json!({"workshop_id": workshop, "client_context_cursor": 9_007_199_254_740_991_u64}),
            ),
        ] {
            let cli = Cli::try_parse_from(
                [
                    vec![
                        "asimp",
                        "--origin",
                        "https://example.test",
                        "promote",
                        "S-123",
                        workshop,
                    ],
                    args,
                    vec!["--idempotency-key", "saved-publication", "--json"],
                ]
                .concat(),
            )
            .unwrap();
            assert!(cli.command.requires_token());
            let mut attempts = Vec::new();
            let receipt = "{\"ok\":true,\"data\":{\"claim_id\":\"C-1\"},\"degraded\":[],\"next_actions\":[]}\n";
            for _ in 0..2 {
                let output = run_cli_write(
                    &cli,
                    |_| panic!("saved promotion must not read private draft bytes"),
                    |url, key, body| {
                        assert_eq!(url, "https://example.test/v1/sessions/S-123/promote");
                        assert_eq!(key, "saved-publication");
                        let request: serde_json::Value = serde_json::from_str(&body).unwrap();
                        assert_eq!(request, expected);
                        validation::check_session_payload("promote_request", &request).unwrap();
                        attempts.push(body);
                        Ok(Fetched {
                            status: 201,
                            body: receipt.to_owned(),
                        })
                    },
                );
                assert_eq!(output.exit_code, 0);
                assert_eq!(output.stdout, receipt);
                assert!(output.stderr.is_empty());
            }
            assert_eq!(attempts.len(), 2);
            assert_eq!(attempts[0], attempts[1]);
        }
    }

    #[test]
    fn promotion_rejects_unsafe_pins_before_transport_in_both_content_modes() {
        for inline in [false, true] {
            for (flag, value) in [
                ("--expected-workshop-version", "0"),
                ("--expected-workshop-version", "9007199254740992"),
                ("--client-context-cursor", "9007199254740992"),
            ] {
                let mut args = vec![
                    "asimp",
                    "--origin",
                    "https://example.test",
                    "promote",
                    "S-123",
                    "W-abcdefghijklmnopqrstuvwxyz",
                    flag,
                    value,
                    "--idempotency-key",
                    "op-1",
                ];
                if inline {
                    args.extend([
                        "--kind",
                        "conjecture",
                        "--statement",
                        "private-claim-canary",
                    ]);
                }
                let cli = Cli::try_parse_from(args).unwrap();
                let output = run_cli_write(
                    &cli,
                    |_| panic!("invalid pin read a file"),
                    |_, _, _| panic!("invalid pin reached the Worker"),
                );
                assert_eq!(output.exit_code, 2);
                assert!(output.stdout.is_empty());
                assert!(output.stderr.contains(flag));
                assert!(!output.stderr.contains("canary"));
            }
        }
    }

    #[test]
    fn typed_promotion_rejects_incomplete_or_mixed_inputs() {
        for args in [
            vec![],
            vec!["W-1", "--kind", "conjecture"],
            vec!["W-1", "--statement", "Claim"],
            vec!["W-1", "--falsifier", "Counterexample"],
            vec!["W-1", "--relates-to", "H-1"],
            vec!["W-1", "--depends-on", "C-1"],
            vec!["--expected-workshop-version", "2"],
            vec!["--client-context-cursor", "7"],
            vec![
                "--file",
                "request.json",
                "W-1",
                "--kind",
                "conjecture",
                "--statement",
                "Claim",
            ],
            vec!["--file", "request.json", "--kind", "conjecture"],
            vec!["--file", "request.json", "--statement", "Claim"],
            vec!["--file", "request.json", "--falsifier", "Counterexample"],
            vec!["--file", "request.json", "--relates-to", "C-1"],
            vec!["--file", "request.json", "--depends-on", "C-2"],
            vec!["--file", "request.json", "--expected-workshop-version", "2"],
            vec!["--file", "request.json", "--client-context-cursor", "7"],
        ] {
            assert!(
                Cli::try_parse_from(
                    [
                        vec!["asimp", "promote", "S-123", "--idempotency-key", "op-1"],
                        args.clone()
                    ]
                    .concat()
                )
                .is_err(),
                "accepted incomplete/mixed promotion: {args:?}"
            );
        }
    }

    #[test]
    fn typed_promotion_size_failure_never_sends_or_echoes_claim() {
        let statement = format!("private-canary{}", "\u{0001}".repeat(100_000));
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "promote",
            "S-123",
            "W-1",
            "--kind",
            "conjecture",
            "--statement",
            &statement,
            "--idempotency-key",
            "op-1",
        ])
        .unwrap();
        let result = run_cli_write(
            &cli,
            |_| panic!("typed promote read a file"),
            |_, _, _| panic!("oversized promotion reached network"),
        );
        assert_eq!(result.exit_code, 2);
        assert!(result.stdout.is_empty());
        assert!(result.stderr.contains("Encoded request exceeds 512 KiB"));
        assert!(!result.stderr.contains("canary"));
    }

    #[test]
    fn heartbeat_sends_empty_json_once_and_retains_the_retry_key() {
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "session",
            "heartbeat",
            "S-123",
            "--idempotency-key",
            "pulse-1",
            "--json",
        ])
        .unwrap();
        assert!(cli.command.requires_token());
        let response = include_str!(
            "../../packages/contracts/test/fixtures/valid/session-heartbeat-response.json"
        );
        for _ in 0..2 {
            let mut calls = 0;
            let output = run_cli_write(
                &cli,
                |_| panic!("heartbeat must not read a file"),
                |url, key, body| {
                    calls += 1;
                    assert_eq!(url, "https://example.test/v1/sessions/S-123/heartbeat");
                    assert_eq!(key, "pulse-1");
                    assert_eq!(body, "{}");
                    Ok(Fetched {
                        status: 200,
                        body: response.to_owned(),
                    })
                },
            );
            assert_eq!(calls, 1);
            assert_eq!(output.exit_code, 0);
            assert_eq!(output.stdout, response);
            assert!(output.stderr.is_empty());
        }
        for status in [400, 401, 404, 409, 429, 500] {
            let output = run_cli_write(
                &cli,
                |_| panic!("heartbeat must not read a file"),
                |_, _, _| Err(FetchError::Status(status)),
            );
            assert_ne!(output.exit_code, 0);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("S-123"));
            assert!(!output.stderr.contains("pulse-1"));
        }
    }

    #[test]
    fn conflict_resolution_checks_the_target_before_reading_or_sending() {
        for conflict in ["../CF-1", "CF-1?status=open", "CF--1", "C-1", "cf-1"] {
            let cli = Cli::try_parse_from([
                "asimp",
                "conflict",
                "resolve",
                "S-1",
                conflict,
                "--file",
                "request.json",
                "--idempotency-key",
                "retain-original-key",
            ])
            .unwrap();
            let output = run_cli_write(
                &cli,
                |_| panic!("unexpected file read"),
                |_, _, _| panic!("unexpected write"),
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert!(output.stderr.contains("CF- conflict ID"));
        }
    }

    #[test]
    fn write_commands_send_exact_json_and_retain_the_key_on_manual_retry() {
        let cases = [
            (
                vec!["citation", "record", "S-123"],
                "/v1/sessions/S-123/citations",
                "../../../../../cli/tests/fixtures/citation-record.json",
            ),
            (
                vec!["citation", "correct", "S-123"],
                "/v1/sessions/S-123/citations/correct",
                "../../../../../cli/tests/fixtures/citation-correct.json",
            ),
            (
                vec!["hypothesis", "create", "S-123"],
                "/v1/sessions/S-123/hypotheses",
                "../../../../../cli/tests/fixtures/hypothesis.json",
            ),
            (
                vec!["hypothesis", "kill", "S-123", "H-1"],
                "/v1/sessions/S-123/hypotheses/H-1/kill",
                "../../../../../cli/tests/fixtures/hypothesis-kill.json",
            ),
            (
                vec!["gap", "open", "S-123"],
                "/v1/sessions/S-123/gaps",
                "../../../../../cli/tests/fixtures/gap-open.json",
            ),
            (
                vec!["gap", "close", "S-123"],
                "/v1/sessions/S-123/gaps/close",
                "../../../../../cli/tests/fixtures/gap-close.json",
            ),
            (
                vec!["question", "ask", "S-123"],
                "/v1/sessions/S-123/questions",
                "../../../../../cli/tests/fixtures/question-ask.json",
            ),
            (
                vec!["question", "lease", "S-123", "Q-1"],
                "/v1/sessions/S-123/questions/Q-1/lease",
                "../../../../../cli/tests/fixtures/question-lease.json",
            ),
            (
                vec!["question", "answer", "S-123", "Q-1"],
                "/v1/sessions/S-123/questions/Q-1/answer",
                "../../../../../cli/tests/fixtures/question-answer.json",
            ),
            (
                vec!["question", "withdraw", "S-123", "Q-1"],
                "/v1/sessions/S-123/questions/Q-1/withdraw",
                "../../../../../cli/tests/fixtures/question-withdraw.json",
            ),
            (
                vec!["conflict", "normalize", "S-123"],
                "/v1/sessions/S-123/conflicts",
                "../../../../../cli/tests/fixtures/conflict-normalize.json",
            ),
            (
                vec!["conflict", "resolve", "S-123", "CF-1"],
                "/v1/sessions/S-123/conflicts/CF-1/resolve",
                "../../../../../cli/tests/fixtures/conflict-resolve.json",
            ),
            (
                vec!["relation", "S-123"],
                "/v1/sessions/S-123/relations",
                "../../../../../cli/tests/fixtures/relation.json",
            ),
            (
                vec!["review", "S-123"],
                "/v1/sessions/S-123/review",
                "review-request.json",
            ),
            (
                vec!["synthesize", "S-123"],
                "/v1/sessions/S-123/synthesize",
                "synthesize-request.json",
            ),
            (
                vec!["evidence", "S-123"],
                "/v1/sessions/S-123/evidence",
                "evidence-request.json",
            ),
            (
                vec!["revise", "S-123"],
                "/v1/sessions/S-123/revise",
                "revise-request.json",
            ),
            (vec!["session", "open"], "/v1/sessions", "session-open.json"),
            (
                vec!["workshop", "push", "S-123"],
                "/v1/sessions/S-123/workshop",
                "workshop-push.json",
            ),
            (
                vec![
                    "workshop",
                    "push",
                    "S-123",
                    "--type",
                    "draft",
                    "--title",
                    "Markdown draft",
                ],
                "/v1/sessions/S-123/workshop",
                "../../../../../cli/README.md",
            ),
            (
                vec!["promote", "S-123"],
                "/v1/sessions/S-123/promote",
                "promote-request.json",
            ),
            (
                vec![
                    "promote",
                    "S-123",
                    "W-abcdefghijklmnopqrstuvwxyz",
                    "--expected-workshop-version",
                    "2",
                    "--client-context-cursor",
                    "7",
                ],
                "/v1/sessions/S-123/promote",
                "promote-workshop.json",
            ),
            (
                vec![
                    "promote",
                    "S-123",
                    "W-abcdefghijklmnopqrstuvwxyz",
                    "--kind",
                    "conjecture",
                    "--statement",
                    "Every even integer is divisible by two.",
                    "--falsifier",
                    "An even integer with nonzero remainder modulo two.",
                ],
                "/v1/sessions/S-123/promote",
                "promote-request.json",
            ),
            (
                vec!["close", "S-123"],
                "/v1/sessions/S-123/close",
                "session-close.json",
            ),
        ];
        for (args, expected_path, fixture) in cases {
            let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../packages/contracts/test/fixtures/valid")
                .join(fixture);
            let markdown = args.contains(&"--type");
            let typed_promote = args.contains(&"--kind");
            let saved_promote =
                args.first() == Some(&"promote") && args.len() > 2 && !typed_promote;
            let mut args = [vec!["asimp", "--origin", "https://example.test"], args].concat();
            if !typed_promote && !saved_promote {
                args.extend([
                    if markdown { "--body-file" } else { "--file" },
                    file.to_str().unwrap(),
                ]);
            }
            args.extend(["--idempotency-key", "retained-operation-1", "--json"]);
            let cli = Cli::try_parse_from(args).unwrap();
            assert!(cli.command.requires_token());
            let source = std::fs::read_to_string(&file).unwrap();
            let expected_body = if typed_promote {
                serde_json::to_string(&serde_json::json!({"workshop_id":"W-abcdefghijklmnopqrstuvwxyz", "kind":"conjecture", "statement":"Every even integer is divisible by two.", "falsifier":"An even integer with nonzero remainder modulo two.", "relates_to":[], "depends_on":[]})).unwrap()
            } else if saved_promote {
                serde_json::to_string(&serde_json::from_str::<serde_json::Value>(&source).unwrap())
                    .unwrap()
            } else if markdown {
                serde_json::to_string(&serde_json::json!({"type":"draft", "title":"Markdown draft", "body_md":source, "relates_to":[]})).unwrap()
            } else {
                source
            };
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            // This server records requests, not D1 commits: it proves transport
            // parity and caller-retained replay input, not exactly-once storage.
            let server = thread::spawn(move || {
                let mut requests = Vec::new();
                for attempt in 0..2 {
                    let (mut stream, _) = listener.accept().unwrap();
                    stream
                        .set_read_timeout(Some(std::time::Duration::from_secs(2)))
                        .unwrap();
                    let mut bytes = Vec::new();
                    let header_end = loop {
                        let mut byte = [0];
                        stream.read_exact(&mut byte).unwrap();
                        bytes.push(byte[0]);
                        assert!(bytes.len() < 16 * 1024);
                        if bytes.ends_with(b"\r\n\r\n") {
                            break bytes.len();
                        }
                    };
                    let headers = String::from_utf8(bytes.clone()).unwrap();
                    let length: usize = headers
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse().unwrap())
                        })
                        .unwrap();
                    assert!(length <= MAX_REQUEST_BYTES as usize);
                    bytes.resize(header_end + length, 0);
                    stream.read_exact(&mut bytes[header_end..]).unwrap();
                    requests.push((
                        headers,
                        String::from_utf8(bytes[header_end..].to_vec()).unwrap(),
                    ));
                    // Lose the first response after reading the complete request.
                    if attempt == 1 {
                        stream.write_all(b"HTTP/1.1 201 Created\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{\"accepted\":1}\n").unwrap();
                    }
                }
                requests
            });
            let send = |url: &str, key: &str, body: String| {
                assert_eq!(url, format!("https://example.test{expected_path}"));
                request_text_with_agent(
                    &agent_with_timeout(std::time::Duration::from_secs(2)),
                    &format!("http://{address}{expected_path}"),
                    Some("asimp_ag_transport_canary"),
                    Some((key, &body)),
                )
            };
            let first = run_cli_write(&cli, read_request_file, send);
            assert_eq!(first.exit_code, 2);
            assert!(first.stdout.is_empty());
            assert!(first.stderr.contains("SAME --idempotency-key"));
            let second = run_cli_write(&cli, read_request_file, send);
            assert_eq!(second.exit_code, 0);
            assert_eq!(second.stdout, "{\"accepted\":1}\n");
            assert!(second.stderr.is_empty());
            let requests = server.join().unwrap();
            assert_eq!(requests.len(), 2);
            for (headers, body) in requests {
                assert!(headers.starts_with(&format!("POST {expected_path} HTTP/1.1\r\n")));
                for (name, expected) in [
                    ("authorization", "Bearer asimp_ag_transport_canary"),
                    ("idempotency-key", "retained-operation-1"),
                    ("content-type", "application/json"),
                    ("user-agent", OUTBOUND_USER_AGENT),
                ] {
                    assert_eq!(
                        headers.lines().find_map(|line| {
                            let (key, value) = line.split_once(':')?;
                            key.eq_ignore_ascii_case(name).then_some(value.trim())
                        }),
                        Some(expected)
                    );
                }
                assert_eq!(body, expected_body);
            }
        }
    }

    #[test]
    fn a_held_direct_write_is_printed_as_it_came_and_says_that_nothing_is_public() {
        let answer = r#"{"code":"SCREENING_HOLD","coarse_category":"dual-use-boundary","appeal":"SPONSOR_APPEAL_AVAILABLE","case_id":"QC-0123456789ABCDEFGHJKMNPQRS"}"#;
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "gap",
            "open",
            "S-123",
            "--file",
            "gap.json",
            "--idempotency-key",
            "gap-1",
        ])
        .unwrap();
        let send = |body: &str| {
            let body = body.to_owned();
            run_cli_write(
                &cli,
                |_| Ok("{}".to_owned()),
                |_, _, _| Ok(Fetched { status: 202, body }),
            )
        };
        let held = send(answer);
        assert_eq!((held.exit_code, held.stdout.as_str()), (0, answer));
        for words in [
            "session write is held for review (case QC-0123456789ABCDEFGHJKMNPQRS)",
            "Nothing is public",
            "the same --idempotency-key",
        ] {
            assert!(held.stderr.contains(words), "{words}: {}", held.stderr);
        }
        // The code decides: another 202 gets no such note.
        assert!(send(r#"{"gap_id":"G-1"}"#).stderr.is_empty());
    }

    #[test]
    fn write_validation_precedes_file_read_and_network_and_never_echoes_input() {
        for (session, key, origin) in [
            ("../canary", "valid-key", "https://example.test"),
            ("S-1?canary", "valid-key", "https://example.test"),
            ("S-1", "key-canary\r\nx: bad", "https://example.test"),
            ("S-1", "valid-key", "https://secret-canary@example.test"),
        ] {
            let cli = Cli::try_parse_from([
                "asimp",
                "--origin",
                origin,
                "close",
                session,
                "--file",
                "private-canary.json",
                "--idempotency-key",
                key,
            ])
            .unwrap();
            let output = run_cli_write(
                &cli,
                |_| panic!("invalid invocation read private file"),
                |_, _, _| panic!("invalid invocation reached network"),
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("canary"));
        }
    }

    #[test]
    fn hypothesis_kill_rejects_unsafe_route_ids_before_file_or_network() {
        for id in [
            "",
            ".",
            "..",
            "H-1/close",
            "../private-canary",
            "H-1?x=canary",
            "H-1#canary",
            "%48-1",
            "H-1\\kill",
            "H-1\r\ncanary",
            "H 1",
        ] {
            let cli = Cli::try_parse_from([
                "asimp",
                "--origin",
                "https://example.test",
                "hypothesis",
                "kill",
                "S-123",
                id,
                "--file",
                "private-canary.json",
                "--idempotency-key",
                "op-1",
            ])
            .unwrap();
            let output = run_cli_write(
                &cli,
                |_| panic!("unsafe route read a file"),
                |_, _, _| panic!("unsafe route reached network"),
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("canary"));
        }
    }

    #[test]
    fn write_failures_are_single_attempt_body_free_and_teach_recovery() {
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "promote",
            "S-canary",
            "--file",
            "private-canary.json",
            "--idempotency-key",
            "key-canary",
        ])
        .unwrap();
        for error in [
            FetchError::Network,
            FetchError::InvalidUtf8,
            FetchError::BodyTooLarge {
                limit_bytes: MAX_BODY_BYTES,
            },
            FetchError::Status(302),
            FetchError::Status(400),
            FetchError::Status(401),
            FetchError::Status(403),
            FetchError::Status(404),
            FetchError::Status(409),
            FetchError::Status(413),
            FetchError::Status(422),
            FetchError::Status(429),
            FetchError::Status(503),
        ] {
            let ambiguous = !matches!(error, FetchError::Status(300..=428));
            let mut attempts = 0;
            let result = run_cli_write(
                &cli,
                |_| Ok("private-body-canary".to_owned()),
                |_, _, _| {
                    attempts += 1;
                    Err(error)
                },
            );
            assert_eq!(attempts, 1);
            assert_ne!(result.exit_code, 0);
            assert!(result.stdout.is_empty());
            assert!(!result.stderr.contains("canary"));
            assert!(result.stderr.lines().count() >= 2);
            if ambiguous {
                assert!(result.stderr.contains("SAME --idempotency-key"));
            }
        }
    }

    #[test]
    fn post_refuses_redirects_and_incomplete_or_invalid_response_bodies() {
        for (response, expected_status) in [
            (b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /redirect-destination\r\nContent-Length: 6\r\nConnection: close\r\n\r\ncanary".as_slice(), Some(307)),
            (b"HTTP/1.1 422 Unprocessable Entity\r\nContent-Length: 6\r\nConnection: close\r\n\r\ncanary".as_slice(), Some(422)),
            (b"HTTP/1.1 201 Created\r\nContent-Length: 100\r\nConnection: close\r\n\r\npartial-canary".as_slice(), None),
            (b"HTTP/1.1 201 Created\r\nContent-Length: 1\r\nConnection: close\r\n\r\n\xff".as_slice(), None),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let server = thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream.set_read_timeout(Some(std::time::Duration::from_secs(2))).unwrap();
                let mut bytes = Vec::new();
                while !bytes.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    stream.read_exact(&mut byte).unwrap();
                    bytes.push(byte[0]);
                    assert!(bytes.len() < 16 * 1024);
                }
                let mut body = [0; 2];
                stream.read_exact(&mut body).unwrap();
                assert_eq!(&body, b"{}");
                stream.write_all(response).unwrap();
                drop(stream);
                listener
            });
            let result = request_text_with_agent(&agent_with_timeout(std::time::Duration::from_secs(2)),
                &format!("http://{address}/write"), Some("asimp_ag_canary"), Some(("key-canary", "{}")));
            assert!(result.is_err());
            if let Some(expected) = expected_status {
                assert!(matches!(result, Err(FetchError::Status(actual)) if actual == expected));
            }
            assert!(!format!("{result:?}").contains("canary"));
            let listener = server.join().unwrap();
            listener.set_nonblocking(true).unwrap();
            assert!(matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
                "POST followed a redirect or retried automatically");
        }
    }

    #[test]
    fn request_reader_rejects_special_files_and_enforces_utf8_and_size_boundaries() {
        for path in [
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")),
            std::path::Path::new("/dev/null"),
        ] {
            assert!(read_request_file(path).is_err());
        }
        let exact = vec![b'x'; MAX_REQUEST_BYTES as usize];
        assert_eq!(
            read_capped_at(exact.as_slice(), MAX_REQUEST_BYTES)
                .unwrap()
                .len(),
            exact.len()
        );
        assert!(matches!(
            read_capped_at(
                vec![b'x'; MAX_REQUEST_BYTES as usize + 1].as_slice(),
                MAX_REQUEST_BYTES
            ),
            Err(FetchError::BodyTooLarge { .. })
        ));
        assert!(matches!(
            read_capped_at(&[0xff][..], MAX_REQUEST_BYTES),
            Err(FetchError::InvalidUtf8)
        ));
    }

    #[test]
    fn help_describes_asimp_as_optional() {
        let help = Cli::command().render_help().to_string();
        assert!(help.contains("Usage: asimp"));
        assert!(help.contains("Curl remains sufficient."));
    }

    #[test]
    fn capabilities_accepts_explicit_json_without_reformatting_the_worker_face() {
        for explicit_json in [false, true] {
            let mut args = vec!["asimp", "--origin", "https://example.test", "capabilities"];
            if explicit_json {
                args.push("--json");
            }
            let cli = Cli::try_parse_from(args).unwrap();
            let body = "{\n  \"features\": [\"synthetic-read\"]\n}\n";
            let output = run_cli_with_fetch(&cli, |url| {
                assert_eq!(url, "https://example.test/capabilities");
                Ok(Fetched {
                    status: 200,
                    body: body.to_string(),
                })
            });
            assert_eq!(output.exit_code, 0);
            assert_eq!(output.stdout, body);
            assert!(output.stderr.is_empty());

            let invalid = Cli {
                origin: Some("http://example.test".to_string()),
                ..cli
            };
            let output = run_cli_with_fetch(&invalid, |_| panic!("invalid origin must not fetch"));
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
        }
    }

    #[test]
    fn empty_input_requests_help() {
        let error = Cli::try_parse_from(["asimp"]).expect_err("no args means help");
        assert_eq!(
            error.kind(),
            ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand
        );
    }

    #[test]
    fn build_url_accepts_documented_faces_and_queries() {
        let origin = "https://a.asimposium.org";
        assert_eq!(
            build_url(origin, "/capabilities").unwrap(),
            "https://a.asimposium.org/capabilities"
        );
        assert_eq!(
            build_url(origin, "/v1/sessions/S-1/pack?profile=working").unwrap(),
            "https://a.asimposium.org/v1/sessions/S-1/pack?profile=working"
        );
    }

    #[test]
    fn build_url_rejects_the_escape_and_proxy_shapes() {
        let origin = "https://a.asimposium.org";
        for bad in [
            "capabilities",
            "//evil.test/x",
            "https://evil.test/x",
            "/a#fragment",
            "/\\evil.test/x",
            "/../capabilities",
            "/a/./b",
            "/%2f%2fevil.test/x",
            "/trailing-space ",
            "/query?value=raw space",
            "/a\nb",
            "",
        ] {
            assert!(build_url(origin, bad).is_err(), "expected reject: {bad:?}");
        }
    }

    #[test]
    fn resolve_origin_prefers_flag_then_env_then_default() {
        assert_eq!(
            resolve_origin(Some(&"https://staging.example".to_string())).unwrap(),
            "https://staging.example"
        );
        let error = resolve_origin(Some(&"http://insecure.example".to_string())).unwrap_err();
        assert!(error.contains("https"));
        assert_eq!(
            resolve_environment_origin(Ok("https://configured.example".to_string())).unwrap(),
            "https://configured.example"
        );
        assert_eq!(
            resolve_environment_origin(Err(std::env::VarError::NotPresent)).unwrap(),
            DEFAULT_ORIGIN
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_non_utf8_environment_origin_is_refused_instead_of_falling_back_to_production() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;

        let error = resolve_environment_origin(Err(std::env::VarError::NotUnicode(
            OsString::from_vec(vec![0xff]),
        )))
        .unwrap_err();
        assert_eq!(error, "ASIMP_ORIGIN must be valid UTF-8");
    }

    #[test]
    fn resolve_origin_rejects_authority_confusion_and_non_origin_components() {
        for bad in [
            "https://user@example.test",
            "https://@example.test",
            "https://example.test/path",
            "https://example.test/.",
            "https://example.test/%2e",
            "https://example.test?query=1",
            "https://example.test#fragment",
            "https://example.test/",
            "https://example.test ",
            "https:\\example.test",
            "https://example.test\n.evil.test",
        ] {
            assert!(
                resolve_origin(Some(&bad.to_string())).is_err(),
                "expected reject: {bad:?}"
            );
        }
        assert_eq!(
            resolve_origin(Some(&"https://example.test:8443".to_string())).unwrap(),
            "https://example.test:8443"
        );
    }

    #[test]
    fn capped_reader_distinguishes_exact_limit_from_truncation() {
        assert_eq!(read_capped_at("abcd".as_bytes(), 4).unwrap(), "abcd");
        let error = read_capped_at("abcde".as_bytes(), 4).unwrap_err();
        assert!(matches!(error, FetchError::BodyTooLarge { limit_bytes: 4 }));

        let exact = vec![b'x'; MAX_BODY_BYTES as usize];
        assert_eq!(
            read_capped(exact.as_slice()).unwrap().len(),
            MAX_BODY_BYTES as usize
        );
        let over = vec![b'x'; MAX_BODY_BYTES as usize + 1];
        assert!(matches!(
            read_capped(over.as_slice()),
            Err(FetchError::BodyTooLarge {
                limit_bytes: MAX_BODY_BYTES
            })
        ));
    }

    #[test]
    fn the_connect_and_read_budget_is_fifteen_seconds_not_milliseconds_as_seconds() {
        assert_eq!(READ_TIMEOUT, std::time::Duration::from_secs(15));
        assert_ne!(READ_TIMEOUT, std::time::Duration::from_secs(15_000));
    }

    #[test]
    fn the_http_agent_sends_the_required_exact_user_agent() {
        for token in [None, Some("asimp_ag_synthetic_header_canary")] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let server = thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut chunk = [0_u8; 1024];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    let count = stream.read(&mut chunk).unwrap();
                    assert!(count > 0, "client closed before sending complete headers");
                    request.extend_from_slice(&chunk[..count]);
                    assert!(
                        request.len() <= 16 * 1024,
                        "request headers exceeded test bound"
                    );
                }
                stream
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    )
                    .unwrap();
                String::from_utf8(request).unwrap()
            });

            let fetched = fetch_text_with_agent(
                &agent_with_timeout(std::time::Duration::from_secs(1)),
                &format!("http://{address}/user-agent"),
                token,
            )
            .unwrap();
            let request = server.join().unwrap();
            let user_agent = request
                .split("\r\n")
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("user-agent")
                        .then_some(value.trim())
                })
                .expect("request must carry a User-Agent header");

            assert_eq!(fetched.status, 200);
            assert_eq!(fetched.body, "ok");
            assert_eq!(user_agent, OUTBOUND_USER_AGENT);
            let authorization = request.lines().find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("authorization")
                    .then_some(value.trim())
            });
            assert_eq!(
                authorization.map(str::to_owned),
                token.map(|value| format!("Bearer {value}"))
            );
            assert!(!request.lines().next().unwrap().contains("asimp_ag_"));
        }
    }

    #[test]
    fn the_configured_timeout_causally_stops_a_stalled_response_read() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            let mut first_request_byte = [0_u8; 1];
            if stream.read_exact(&mut first_request_byte).is_err() {
                return;
            }
            thread::sleep(std::time::Duration::from_millis(400));
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
        });

        let started = std::time::Instant::now();
        let result = fetch_text_with_agent(
            &agent_with_timeout(std::time::Duration::from_millis(80)),
            &format!("http://{address}/stalled"),
            None,
        );
        let elapsed = started.elapsed();
        server.join().unwrap();

        assert!(matches!(result, Err(FetchError::Network)));
        assert!(
            elapsed < std::time::Duration::from_secs(1),
            "elapsed={elapsed:?}"
        );
    }

    #[test]
    fn the_global_deadline_causally_bounds_a_stalled_dns_resolver() {
        let (entered_sender, entered_receiver) = std::sync::mpsc::sync_channel(1);
        let (finished_sender, finished_receiver) = std::sync::mpsc::sync_channel(1);
        let resolver = move |_: &str| {
            entered_sender.send(()).unwrap();
            thread::sleep(std::time::Duration::from_millis(500));
            finished_sender.send(()).unwrap();
            Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "planted resolver stall",
            ))
        };
        let agent = AgentBuilder::new()
            .resolver(resolver)
            .timeout(std::time::Duration::from_secs(1))
            .redirects(0)
            .build();

        let started = std::time::Instant::now();
        let result = fetch_text_with_deadline(
            agent,
            "http://resolver-stall.invalid/read".to_string(),
            std::time::Duration::from_millis(20),
            None,
        );
        let elapsed = started.elapsed();

        entered_receiver
            .recv_timeout(std::time::Duration::from_secs(1))
            .expect("the planted resolver must run");
        assert!(matches!(result, Err(FetchError::Network)));
        assert!(
            elapsed < std::time::Duration::from_millis(250),
            "elapsed={elapsed:?}"
        );
        finished_receiver
            .recv_timeout(std::time::Duration::from_secs(1))
            .expect("the planted resolver must finish");
    }

    #[test]
    fn over_limit_bodies_never_cross_the_cli_stdout_boundary() {
        for (command, expected_stderr) in [
            (
                Command::Capabilities { json: false },
                "asimp: /capabilities failed: response exceeds the 8388608-byte limit\n",
            ),
            (
                Command::Problems { json: true },
                "asimp: /problems.json failed: response exceeds the 8388608-byte limit\n",
            ),
            (
                Command::Get {
                    path: "/protocol.md".to_string(),
                },
                "asimp: GET request failed: response exceeds the 8388608-byte limit\n",
            ),
        ] {
            let cli = Cli {
                origin: Some("https://example.test".to_string()),
                identity: "default".to_string(),
                protocol_version: None,
                pop_key: None,
                command,
            };
            let oversized = vec![b'x'; MAX_BODY_BYTES as usize + 1];
            let output = run_cli_with_fetch(&cli, move |_| {
                let body = read_capped(oversized.as_slice())?;
                Ok(Fetched { status: 200, body })
            });

            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert_eq!(output.stderr, expected_stderr);
        }
    }

    #[test]
    fn fetch_text_refuses_redirects_instead_of_changing_origin() {
        for token in [None, Some("asimp_ag_redirect_canary")] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let server = thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut chunk = [0_u8; 1024];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    let count = stream.read(&mut chunk).unwrap();
                    assert!(count > 0, "client closed before sending complete headers");
                    request.extend_from_slice(&chunk[..count]);
                    assert!(
                        request.len() <= 16 * 1024,
                        "request headers exceeded test bound"
                    );
                }
                stream
                .write_all(
                    b"HTTP/1.1 302 Found\r\nLocation: https://example.com/\r\nContent-Length: 31\r\nConnection: close\r\n\r\ncredential-shaped-response-body",
                )
                .unwrap();
            });

            let result = fetch_text_authenticated(&format!("http://{address}/start"), token);
            server.join().unwrap();
            assert!(!format!("{result:?}").contains("credential-shaped-response-body"));
            assert!(
                matches!(result, Err(FetchError::Status(302))),
                "expected a refused 302 response, got {result:?}"
            );
        }
    }

    #[test]
    fn private_reads_preserve_worker_json_and_encode_pack_options() {
        for (args, expected) in [
            (vec!["hello", "--json"], "/v1/hello"),
            (
                vec!["session", "status", "S-123", "--json"],
                "/v1/sessions/S-123",
            ),
            (
                vec![
                    "pack",
                    "S-123",
                    "--profile",
                    "review",
                    "--target",
                    "C-1@2",
                    "--max-tokens",
                    "5000",
                ],
                "/v1/sessions/S-123/pack?profile=review&max_tokens=5000&target=C-1%402",
            ),
        ] {
            let cli = Cli::try_parse_from(
                [vec!["asimp", "--origin", "https://example.test"], args].concat(),
            )
            .unwrap();
            let body = "{\"omitted\":[{\"reason\":\"budget_exceeded\"}],\"next_actions\":[]}\n";
            let result = run_cli_with_fetch(&cli, |url| {
                assert_eq!(url, format!("https://example.test{expected}"));
                Ok(Fetched {
                    status: 200,
                    body: body.to_string(),
                })
            });
            assert_eq!(result.stdout, body);
            assert_eq!(result.exit_code, 0);
            assert!(result.stderr.is_empty());
        }
    }

    #[test]
    fn next_preserves_degraded_and_available_faces_over_http() {
        for (args, expected, body) in [
            (
                vec!["next", "P-4DSP", "--json"],
                "/v1/p/P-4DSP/next",
                "{\"problem_id\":\"P-4DSP\",\"viewer\":{\"role\":\"author\",\"effective_permissions\":{}},\"primary_move\":null,\"alternatives\":[],\"degraded\":true,\"degraded_reason\":\"unavailable\"}\n",
            ),
            (
                vec!["next", "P-4DSP"],
                "/v1/p/P-4DSP/next.md",
                "# Next move\n\n## Review\n\nContract: read C-1@2 before reviewing.\n\nSelection boundary: bounded public queue.\n",
            ),
            (
                vec!["triage", "--after", "P-DEMO", "--json"],
                "/v1/triage?after=P-DEMO",
                "{\"move\":null,\"degraded\":false}\n",
            ),
            (
                vec!["triage", "--after", "P-DEMO"],
                "/v1/triage.md?after=P-DEMO",
                "# Triage\n",
            ),
            (
                vec!["triage", "--json"],
                "/v1/triage",
                "{\"hello\":{\"next_actions\":[]},\"move\":null,\"degraded\":true,\"degraded_reason\":\"unavailable\"}\n",
            ),
            (
                vec!["triage"],
                "/v1/triage.md",
                "# Triage\n\nNo eligible move.\n\nSelection boundary: bounded assignments.\n",
            ),
        ] {
            let cli = Cli::try_parse_from(
                [vec!["asimp", "--origin", "https://example.test"], args].concat(),
            )
            .unwrap();
            let token =
                token_for_command(&cli.command, || Ok("asimp_ag_next_canary".to_owned())).unwrap();
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            // A controlled HTTP peer proves the CLI read seam, not Worker ranking or TLS.
            let server = thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    stream.read_exact(&mut byte).unwrap();
                    request.push(byte[0]);
                    assert!(request.len() < 8192);
                }
                let request = String::from_utf8(request).unwrap();
                assert!(request.starts_with(&format!("GET {expected} HTTP/1.1\r\n")));
                assert!(
                    request
                        .to_ascii_lowercase()
                        .contains("authorization: bearer asimp_ag_next_canary\r\n")
                );
                write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
            });
            let output = run_cli_with_fetch(&cli, |url| {
                assert_eq!(url, format!("https://example.test{expected}"));
                fetch_text_authenticated(&format!("http://{address}{expected}"), token.as_deref())
            });
            server.join().unwrap();
            assert_eq!(output.stdout, body);
            assert_eq!(output.exit_code, 0);
            assert!(output.stderr.is_empty());
        }
    }

    #[test]
    fn next_failures_guide_recovery_without_echoing_the_problem() {
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "next",
            "PROBLEM_CANARY_9f2",
            "--json",
        ])
        .unwrap();
        for (error, expected_code) in [
            (FetchError::Status(401), 1),
            (FetchError::Status(404), 1),
            (FetchError::Network, 2),
            (FetchError::InvalidUtf8, 2),
        ] {
            let output = run_cli_with_fetch(&cli, |_| Err(error));
            assert_eq!(output.exit_code, expected_code);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("PROBLEM_CANARY_9f2"));
            if expected_code == 2 {
                assert!(output.stderr.contains("asimp capabilities"));
            }
        }
        let invalid = Cli {
            origin: Some("http://example.test".to_string()),
            ..cli
        };
        let output = run_cli_with_fetch(&invalid, |_| panic!("invalid origin must not fetch"));
        assert_eq!(output.exit_code, 2);
        assert!(output.stdout.is_empty());
        assert!(!output.stderr.contains("PROBLEM_CANARY_9f2"));
    }

    #[test]
    fn workshop_get_preserves_the_complete_canonical_work_product() {
        let body = include_str!(
            "../../packages/contracts/test/fixtures/valid/workshop-object-response.json"
        );
        let fixture: serde_json::Value = serde_json::from_str(body).unwrap();
        let id = fixture["object"]["workshop_id"].as_str().unwrap();
        for (json, version) in [
            (false, None),
            (true, None),
            (false, Some("1")),
            (true, Some("2")),
        ] {
            let mut args = vec![
                "asimp",
                "--origin",
                "https://example.test",
                "workshop",
                "get",
                "S-123",
                id,
            ];
            if json {
                args.push("--json");
            }
            if let Some(version) = version {
                args.extend(["--version", version]);
            }
            let cli = Cli::try_parse_from(args).unwrap();
            assert!(cli.command.requires_token());
            assert!(cli.command.write_request().is_none());
            let output = run_cli_with_fetch(&cli, |url| {
                assert_eq!(
                    url,
                    format!(
                        "https://example.test/v1/sessions/S-123/workshop/{id}{}",
                        version
                            .map(|version| format!("?version={version}"))
                            .unwrap_or_default()
                    )
                );
                Ok(Fetched {
                    status: 200,
                    body: body.to_owned(),
                })
            });
            assert_eq!(output.stdout, body);
            assert_eq!(output.exit_code, 0);
            assert!(output.stderr.is_empty());
        }
    }

    #[test]
    fn workshop_get_failures_never_print_private_ids_or_partial_bodies() {
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "workshop",
            "get",
            "S-private-canary",
            "W-private-canary",
            "--version",
            "2",
        ])
        .unwrap();
        for error in [
            FetchError::Status(400),
            FetchError::Status(401),
            FetchError::Status(403),
            FetchError::Status(404),
            FetchError::Status(429),
            FetchError::Status(500),
            FetchError::Network,
            FetchError::InvalidUtf8,
            FetchError::BodyTooLarge {
                limit_bytes: MAX_BODY_BYTES,
            },
        ] {
            let result = run_cli_with_fetch(&cli, |_| Err(error));
            assert_ne!(result.exit_code, 0);
            assert!(result.stdout.is_empty());
            assert!(!result.stderr.contains("private-canary"));
            assert!(result.stderr.contains("asimp"));
            if result.stderr.contains("HTTP 404") {
                assert!(result.stderr.contains("own pack"));
                assert!(result.stderr.contains("same problem"));
            }
        }
    }

    #[test]
    fn workshop_version_is_one_encoded_parameter_and_refusals_do_not_echo_it() {
        for version in [
            "0",
            "-1",
            "1.5",
            "",
            "version-secret&other=1#fragment",
            "1/../../other",
        ] {
            let version_argument = format!("--version={version}");
            let cli = Cli::try_parse_from([
                "asimp",
                "--origin",
                "https://example.test",
                "workshop",
                "get",
                "S-123",
                "W-123",
                &version_argument,
            ])
            .unwrap();
            let output = run_cli_with_fetch(&cli, |url| {
                let url = Url::parse(url).unwrap();
                assert_eq!(url.path(), "/v1/sessions/S-123/workshop/W-123");
                assert!(url.fragment().is_none());
                assert_eq!(
                    url.query_pairs().collect::<Vec<_>>(),
                    vec![("version".into(), version.into())]
                );
                Err(FetchError::Status(400))
            });
            assert_eq!(output.exit_code, 1);
            assert!(output.stdout.is_empty());
            assert!(output.stderr.contains("HTTP 400"));
            assert!(!output.stderr.contains("version-secret"));
        }
    }

    // Invoked by cli-search-real-bindings.mjs against a real local Worker. The
    // parsed command, URL encoding and HTTP read are real; only the HTTPS
    // origin is mapped to its loopback bridge. The expected body is what curl
    // fetched from the same Worker. Not a deployed or TLS proof.
    #[test]
    #[ignore = "requires the real Worker journey: cli-search-real-bindings.mjs"]
    fn search_real_http() {
        let input: serde_json::Value = serde_json::from_str(
            &std::env::var("ASIMP_SEARCH_PROBE").expect("real Worker input required"),
        )
        .expect("valid probe JSON");
        let local = Url::parse(input["origin"].as_str().expect("origin")).expect("local origin");
        assert_eq!(local.scheme(), "http");
        assert_eq!(local.host_str(), Some("127.0.0.1"));
        let mut args = vec![
            "asimp".to_string(),
            "--origin".to_string(),
            "https://search.example".to_string(),
            "search".to_string(),
            input["query"].as_str().expect("query").to_string(),
        ];
        if input["json"].as_bool().expect("json flag") {
            args.push("--json".to_string());
        }
        if let Some(kind) = input["kind"].as_str() {
            args.extend(["--kind".to_string(), kind.to_string()]);
        }
        if let Some(limit) = input["limit"].as_u64() {
            args.extend(["--limit".to_string(), limit.to_string()]);
        }
        if let Some(cursor) = input["cursor"].as_str() {
            args.extend(["--cursor".to_string(), cursor.to_string()]);
        }
        let cli = Cli::try_parse_from(args).expect("valid CLI arguments");
        let output = run_cli_with_fetch(&cli, |url| {
            let target = Url::parse(url).unwrap();
            assert_eq!(
                target.origin().ascii_serialization(),
                "https://search.example"
            );
            assert_eq!(
                target.query(),
                Some(input["expected_query"].as_str().expect("expected query")),
                "the CLI encodes the query exactly once, adding nothing"
            );
            fetch_text(&format!(
                "{}{}?{}",
                local.as_str().trim_end_matches('/'),
                target.path(),
                target.query().unwrap_or_default()
            ))
        });
        let status = input["status"].as_u64().expect("expected HTTP status");
        let query = input["query"].as_str().expect("query");
        if status == 200 {
            assert_eq!(output.exit_code, 0);
            assert!(output.stderr.is_empty());
            assert!(
                output.stdout == input["body"].as_str().expect("curl body"),
                "the complete face must match curl's bytes"
            );
        } else {
            assert_eq!(output.exit_code, 1);
            assert!(output.stdout.is_empty());
            assert!(
                query.is_empty() || !output.stderr.contains(query),
                "an HTTP failure never reflects the query"
            );
            if let Some(cursor) = input["cursor"].as_str() {
                assert!(
                    !output.stderr.contains(cursor),
                    "a refusal never echoes the cursor"
                );
            }
            if status == 409 {
                assert!(
                    output.stderr.contains("without --cursor"),
                    "a 409 teaches a restart"
                );
            }
        }
    }

    // Invoked explicitly by the existing real Workerd/D1/R2 journey in CLI mode.
    // The command/credential/HTTP paths are real; only the HTTPS origin is mapped
    // to its loopback bridge. This is not a production TLS or live OAuth proof.
    #[test]
    #[ignore = "requires the real Worker journey: workshop-read-real-bindings.mjs cli"]
    fn workshop_recovery_real_http() {
        let input: serde_json::Value = serde_json::from_str(
            &std::env::var("ASIMP_WORKSHOP_PROBE").expect("real Worker input required"),
        )
        .expect("valid probe JSON");
        let field = |name| input[name].as_str().expect("required probe field");
        let local = Url::parse(field("origin")).expect("local HTTP origin");
        assert_eq!(local.scheme(), "http");
        assert_eq!(local.host_str(), Some("127.0.0.1"));
        let mut args = vec!["asimp", "--origin", "https://workshop.example"];
        if let Some(problem) = input["problem"].as_str() {
            args.extend(["next", problem]);
            if input["json"].as_bool().expect("next face required") {
                args.push("--json");
            }
        } else {
            args.extend([
                "workshop",
                "get",
                field("session"),
                field("workshop"),
                "--json",
            ]);
        }
        if let Some(version) = input["version"].as_str() {
            args.extend(["--version", version]);
        }
        let cli = Cli::try_parse_from(args).expect("valid CLI arguments");
        let token = token_for_command(&cli.command, || Ok(field("token").to_owned()))
            .expect("valid real credential");
        let output = run_cli_with_fetch(&cli, |url| {
            let target = Url::parse(url).unwrap();
            assert_eq!(
                target.origin().ascii_serialization(),
                "https://workshop.example"
            );
            assert_eq!(
                target
                    .query_pairs()
                    .find(|(key, _)| key == "version")
                    .map(|(_, value)| value.into_owned()),
                input["version"].as_str().map(str::to_owned)
            );
            let query = target
                .query()
                .map(|query| format!("?{query}"))
                .unwrap_or_default();
            fetch_text_authenticated(
                &format!("{}{}{query}", field("origin"), target.path()),
                token.as_deref(),
            )
        });
        let status = input["status"].as_u64().expect("expected HTTP status");
        if status == 200 {
            assert_eq!(output.exit_code, 0);
            assert!(output.stderr.is_empty());
            assert!(
                output.stdout == field("body"),
                "complete private response must match direct Worker bytes"
            );
        } else {
            assert_eq!(output.exit_code, 1);
            assert!(output.stdout.is_empty());
            assert!(output.stderr.contains(&format!("HTTP {status}")));
            assert!(!output.stderr.contains(field("token")));
            assert!(!output.stderr.contains(field("body")));
        }
    }

    #[test]
    fn ambient_token_is_only_read_for_explicit_private_commands() {
        for args in [
            vec!["capabilities"],
            vec!["problems"],
            vec!["search", "text"],
            vec!["get", "/v1/hello"],
            vec!["get", "/v1/sessions/S-1/workshop/W-1"],
            vec!["get", "/v1/p/P-4DSP/next"],
        ] {
            let cli = Cli::try_parse_from([vec!["asimp"], args].concat()).unwrap();
            assert_eq!(
                token_for_command(&cli.command, || panic!(
                    "public read consulted credential environment"
                ))
                .unwrap(),
                None
            );
        }
        for args in [
            vec!["hello"],
            vec!["next", "P-4DSP"],
            vec!["triage"],
            vec!["session", "status", "S-1"],
            vec!["pack", "S-1"],
            vec!["workshop", "get", "S-1", "W-1"],
            vec!["workshop", "get", "S-1", "W-1", "--version", "2"],
        ] {
            let cli = Cli::try_parse_from([vec!["asimp"], args].concat()).unwrap();
            assert_eq!(
                token_for_command(&cli.command, || Ok("asimp_ag_synthetic".to_string())).unwrap(),
                Some("asimp_ag_synthetic".to_string())
            );
            assert!(
                token_for_command(&cli.command, || Err(std::env::VarError::NotPresent)).is_err()
            );
            for token in [
                "",
                "Bearer secret",
                "secret\r\nx-header: injected",
                "secret\t",
                "secret☃",
            ] {
                let error = token_for_command(&cli.command, || Ok(token.to_string())).unwrap_err();
                assert!(!error.contains("secret"));
            }
        }
    }

    #[test]
    fn private_read_paths_cannot_escape_the_session_component() {
        for id in [
            "",
            "..",
            "S-1/workshop",
            "S-1?query",
            "S-1#fragment",
            "%2f",
            "https://other.test",
            "S-1\\other",
        ] {
            for args in [
                vec!["session", "status", id],
                vec!["next", id],
                vec!["pack", id],
                vec!["workshop", "get", id, "W-1"],
                vec!["workshop", "get", "S-1", id],
            ] {
                let cli = Cli::try_parse_from(
                    [vec!["asimp", "--origin", "https://example.test"], args].concat(),
                )
                .unwrap();
                let result = run_cli_with_fetch(&cli, |_| panic!("unsafe path reached transport"));
                assert_eq!(result.exit_code, 2);
                assert!(result.stdout.is_empty());
                assert!(!result.stderr.contains("other.test"));
            }
        }
    }

    #[test]
    fn private_read_errors_offer_recovery_without_echoing_context() {
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "pack",
            "private-session-canary",
            "--target",
            "private-target-canary",
        ])
        .unwrap();
        for status in [400, 401, 403, 404, 422, 429, 503] {
            let result = run_cli_with_fetch(&cli, |_| Err(FetchError::Status(status)));
            assert_eq!(result.exit_code, 1);
            assert!(result.stdout.is_empty());
            assert!(result.stderr.contains(&format!("HTTP {status}")));
            assert!(!result.stderr.contains("canary"));
            assert!(result.stderr.lines().count() > 1);
        }
    }

    #[test]
    fn problems_path_tracks_the_json_flag() {
        assert_eq!(problems_path(false), "/problems.md");
        assert_eq!(problems_path(true), "/problems.json");
    }

    #[test]
    fn search_encodes_literal_queries_and_preserves_the_complete_face() {
        for query in [
            "P-EXAMPLE#C-1",
            "∀x ∈ ℝ: x² ≥ 0",
            "C++ & 50% + a/b?kind=fellow#fragment",
            "x\n\tOR NOT y",
            "https://elsewhere.test/?q=x&limit=999",
        ] {
            for (json_flag, face, body) in [
                (
                    false,
                    "/search.md",
                    "# Search\n\nSynthetic result\n\nOmitted: workshop\n",
                ),
                (
                    true,
                    "/search.json",
                    "{\"items\":[],\"omitted\":[{\"reason\":\"private\"}],\"next_actions\":[]}\n",
                ),
            ] {
                let mut args = vec!["asimp", "--origin", "https://example.test", "search", query];
                if json_flag {
                    args.push("--json");
                }
                let cli = Cli::try_parse_from(args).unwrap();
                let output = run_cli_with_fetch(&cli, |url| {
                    let url = Url::parse(url).unwrap();
                    assert_eq!(url.origin().ascii_serialization(), "https://example.test");
                    assert_eq!(url.path(), face);
                    assert_eq!(url.fragment(), None);
                    let pairs: Vec<_> = url.query_pairs().collect();
                    assert_eq!(pairs.len(), 1);
                    assert_eq!(pairs[0].0, "q");
                    assert_eq!(pairs[0].1, query);
                    Ok(Fetched {
                        status: 200,
                        body: body.to_string(),
                    })
                });
                assert_eq!(output.exit_code, 0);
                assert_eq!(output.stdout, body);
                assert!(output.stderr.is_empty());
            }
        }
    }

    #[test]
    fn search_forwards_filters_without_inventing_a_second_contract() {
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "search",
            "bounded proof",
            "--kind",
            "future-kind&limit=999",
            "--limit",
            "7",
            "--json",
        ])
        .unwrap();
        let output = run_cli_with_fetch(&cli, |url| {
            assert_eq!(
                url,
                "https://example.test/search.json?q=bounded+proof&kind=future-kind%26limit%3D999&limit=7"
            );
            // The canonical Worker, not a duplicate CLI enum, owns kind validation.
            Err(FetchError::Status(400))
        });
        assert_eq!(output.exit_code, 1);
        assert!(output.stdout.is_empty());
        assert_eq!(
            output.stderr,
            "asimp: /search.json returned HTTP 400\nUse a non-empty query, qualify local claim IDs as P-ID#C-n, and check filters with asimp search --help.\n"
        );
    }

    #[test]
    fn search_forwards_a_cursor_and_teaches_a_restart_on_conflict() {
        let cursor = format!("sc1.{}.{}.20", "a".repeat(64), "b".repeat(64));
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "search",
            "bounded proof",
            "--limit",
            "20",
            "--cursor",
            &cursor,
            "--json",
        ])
        .unwrap();
        let output = run_cli_with_fetch(&cli, |url| {
            assert_eq!(
                url,
                format!(
                    "https://example.test/search.json?q=bounded+proof&limit=20&cursor={cursor}"
                )
            );
            Err(FetchError::Status(409))
        });
        assert_eq!(output.exit_code, 1);
        assert!(!output.stderr.contains(&cursor));
        assert!(output.stderr.contains("rerun the search without --cursor"));
    }

    #[test]
    fn search_failures_never_reflect_query_text() {
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "search",
            "QUERY_CANARY_7f2",
        ])
        .unwrap();
        for (error, expected_code) in [
            (FetchError::Status(404), 1),
            (FetchError::Status(503), 1),
            (FetchError::Network, 2),
            (FetchError::InvalidUtf8, 2),
            (
                FetchError::BodyTooLarge {
                    limit_bytes: MAX_BODY_BYTES,
                },
                2,
            ),
        ] {
            let output = run_cli_with_fetch(&cli, |_| Err(error));
            assert_eq!(output.exit_code, expected_code);
            assert!(output.stdout.is_empty());
            assert!(output.stderr.starts_with("asimp: /search.md"));
            assert!(!output.stderr.contains("QUERY_CANARY_7f2"));
            if expected_code == 2 {
                assert!(output.stderr.contains("asimp capabilities"));
            }
        }
        let invalid = Cli {
            origin: Some("http://example.test".to_string()),
            ..cli
        };
        let output = run_cli_with_fetch(&invalid, |_| panic!("invalid origin must not fetch"));
        assert_eq!(output.exit_code, 2);
        assert!(output.stdout.is_empty());
        assert!(!output.stderr.contains("QUERY_CANARY_7f2"));
    }

    #[test]
    fn promote_encodes_expected_workshop_version_and_rejects_zero() {
        let cli = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "promote",
            "S-123",
            "W-abcdefghijklmnopqrstuvwxyz",
            "--kind",
            "definition",
            "--statement",
            "An even integer is divisible by two.",
            "--expected-workshop-version",
            "3",
            "--client-context-cursor",
            "19",
            "--idempotency-key",
            "prom-v3",
        ])
        .unwrap();
        let out = run_cli_write(
            &cli,
            |_| panic!("inline promote read a file"),
            |url, key, body| {
                assert_eq!(url, "https://example.test/v1/sessions/S-123/promote");
                assert_eq!(key, "prom-v3");
                let parsed: serde_json::Value = serde_json::from_str(&body).unwrap();
                assert_eq!(parsed["expected_workshop_version"], 3);
                assert_eq!(parsed["client_context_cursor"], 19);
                Ok(Fetched {
                    status: 200,
                    body: r#"{"ok":true}"#.to_owned(),
                })
            },
        );
        assert_eq!(out.exit_code, 0);

        let zero = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "promote",
            "S-123",
            "W-abcdefghijklmnopqrstuvwxyz",
            "--kind",
            "definition",
            "--statement",
            "An even integer is divisible by two.",
            "--expected-workshop-version",
            "0",
            "--idempotency-key",
            "prom-v0",
        ])
        .unwrap();
        let out_zero = run_cli_write(&zero, |_| unreachable!(), |_, _, _| unreachable!());
        assert_eq!(out_zero.exit_code, 2);
        assert!(out_zero.stderr.contains("--expected-workshop-version"));
    }

    #[test]
    fn http_protocol_negotiation_sends_header_surfaces_deprecation_and_refuses_mismatch() {
        use std::io::Write;
        use std::net::TcpListener;

        // 1. 0.1.0 request receives Deprecation + Sunset headers; body survives and notice surfaces.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req_buf = [0u8; 2048];
            let n = stream.read(&mut req_buf).unwrap();
            let req = String::from_utf8_lossy(&req_buf[..n]).to_ascii_lowercase();
            assert!(
                req.contains("asimp-protocol-version: 0.1.0\r\n"),
                "missing protocol header: {req}"
            );
            let resp = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: application/json\r\n",
                "asimp-protocol-version: 0.1.0\r\n",
                "deprecation: @1735689600\r\n",
                "sunset: Wed, 31 Dec 2026 23:59:59 GMT\r\n",
                "link: <https://a.asimposium.org/protocol.md>; rel=\"sunset\"; type=\"text/markdown\"\r\n",
                "Content-Length: 11\r\n\r\n",
                "{\"ok\":true}"
            );
            stream.write_all(resp.as_bytes()).unwrap();
        });
        let (fetched, notice) = request_text_with_protocol(
            &agent_with_timeout(std::time::Duration::from_secs(2)),
            &format!("http://{addr}/capabilities"),
            None,
            "0.1.0",
            None,
        )
        .unwrap();
        server.join().unwrap();
        assert_eq!(fetched.body, "{\"ok\":true}");
        let notice = notice.expect("deprecation notice expected for 0.1.0");
        assert!(notice.render_stderr().contains("@1735689600"));
        assert!(
            notice
                .render_stderr()
                .contains("Wed, 31 Dec 2026 23:59:59 GMT")
        );

        // 2. Server advertising future major version 2.0.0 is refused before returning body.
        let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr2 = listener2.local_addr().unwrap();
        let server2 = std::thread::spawn(move || {
            let (mut stream, _) = listener2.accept().unwrap();
            let mut req_buf = [0u8; 2048];
            let _ = stream.read(&mut req_buf);
            let resp = concat!(
                "HTTP/1.1 200 OK\r\n",
                "asimp-protocol-version: 2.0.0\r\n",
                "Content-Length: 19\r\n\r\n",
                "{\"breaking\":\"data\"}"
            );
            stream.write_all(resp.as_bytes()).unwrap();
        });
        let err = request_text_with_protocol(
            &agent_with_timeout(std::time::Duration::from_secs(2)),
            &format!("http://{addr2}/capabilities"),
            None,
            "0.2.0-draft",
            None,
        )
        .unwrap_err();
        server2.join().unwrap();
        assert!(matches!(err, FetchError::ProtocolMismatch(_)));

        // 3. 400 UNSUPPORTED_PROTOCOL_VERSION surfaces server's supported_versions safely.
        let listener3 = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr3 = listener3.local_addr().unwrap();
        let server3 = std::thread::spawn(move || {
            let (mut stream, _) = listener3.accept().unwrap();
            let mut req_buf = [0u8; 2048];
            let _ = stream.read(&mut req_buf);
            let body = r#"{"code":"UNSUPPORTED_PROTOCOL_VERSION","supported_versions":["0.3.0"]}"#;
            let resp = format!(
                "HTTP/1.1 400 Bad Request\r\nContent-Type: application/problem+json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
        });
        let err3 = request_text_with_protocol(
            &agent_with_timeout(std::time::Duration::from_secs(2)),
            &format!("http://{addr3}/capabilities"),
            None,
            "0.2.0-draft",
            None,
        )
        .unwrap_err();
        server3.join().unwrap();
        match err3 {
            FetchError::ProtocolMismatch(m) => {
                assert_eq!(m.supported_by_server, vec!["0.3.0"]);
            }
            other => panic!("expected ProtocolMismatch, got {other:?}"),
        }
    }
}

// Invoked only by the existing native Workerd journey. Command parsing, input
// files, credential selection and the HTTP client remain real. The sole test
// substitution maps a verified HTTPS origin to a loopback bridge; production
// origin and TLS policy are unchanged.
#[cfg(test)]
mod coordination_native_tests {
    use super::*;
    use std::io::Write;

    #[test]
    #[ignore = "requires workshop-read-real-bindings.mjs cli-loop and real Workerd/D1/R2"]
    fn coordination_real_http() {
        let input: serde_json::Value = serde_json::from_str(
            &std::env::var("ASIMP_COORDINATION_PROBE").expect("native Worker probe required"),
        )
        .expect("valid probe JSON");
        let field = |name| input[name].as_str().expect("required probe field");
        let local = Url::parse(field("origin")).expect("loopback origin");
        assert_eq!(local.scheme(), "http");
        assert_eq!(local.host_str(), Some("127.0.0.1"));
        assert!(local.username().is_empty() && local.password().is_none());
        assert_eq!(local.path(), "/");
        assert!(local.query().is_none() && local.fragment().is_none());
        let mut args = vec![
            "asimp".to_owned(),
            "--origin".to_owned(),
            "https://cli-coordination.example".to_owned(),
        ];
        args.extend(
            input["args"]
                .as_array()
                .expect("command arguments")
                .iter()
                .map(|value| value.as_str().expect("string argument").to_owned()),
        );
        let cli = Cli::try_parse_from(args).expect("valid native CLI command");
        let token = token_for_command(&cli.command, || Ok(field("token").to_owned()))
            .expect("valid native credential");
        assert!(
            token.is_some(),
            "the private command must select a credential"
        );
        let mapped_url = |raw: &str| {
            let target = Url::parse(raw).expect("CLI request URL");
            assert_eq!(
                target.origin().ascii_serialization(),
                "https://cli-coordination.example",
                "command arguments cannot select another authority"
            );
            assert!(target.username().is_empty() && target.password().is_none());
            assert!(target.fragment().is_none());
            let path = format!(
                "{}{}",
                target.path(),
                target.query().map(|q| format!("?{q}")).unwrap_or_default()
            );
            assert_eq!(
                path,
                field("path"),
                "the exact request and cursor must survive"
            );
            format!("{}{path}", local.as_str().trim_end_matches('/'))
        };
        let output = if cli.command.write_request().is_some() {
            assert_eq!(field("method"), "POST");
            run_cli_write(&cli, read_request_file, |url, key, body| {
                request_text_with_agent(
                    &agent_with_timeout(std::time::Duration::from_secs(15)),
                    &mapped_url(url),
                    token.as_deref(),
                    Some((key, &body)),
                )
            })
        } else {
            assert_eq!(field("method"), "GET");
            run_cli_with_fetch(&cli, |url| {
                fetch_text_authenticated(&mapped_url(url), token.as_deref())
            })
        };
        assert!(
            !output.stdout.contains(field("token")) && !output.stderr.contains(field("token")),
            "credentials must not appear in process output"
        );
        let record = serde_json::json!({
            "exit_code": output.exit_code,
            "stdout": output.stdout,
            "stderr": output.stderr,
        });
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        // Private response bytes stay in the runner's private directory, not
        // test stdout/stderr. A fresh path also preserves prior probe evidence.
        let mut file = options
            .open(field("output_file"))
            .expect("new private output file");
        file.write_all(&serde_json::to_vec(&record).expect("output JSON"))
            .expect("retain native result");
    }

    #[test]
    fn pop_help_discloses_staged_profile_not_yet_enforced_by_worker() {
        use clap::CommandFactory;
        let mut root = Cli::command();
        let root_help = root.render_long_help().to_string();
        assert!(
            root_help.contains("not yet enforced by the Worker"),
            "root --help must disclose staged --pop-key posture"
        );
        let pop_help = root
            .find_subcommand_mut("pop")
            .expect("pop subcommand registered")
            .render_long_help()
            .to_string();
        assert!(
            pop_help.contains("Not yet enforced on the Worker")
                && pop_help.contains("bearer tokens")
                && pop_help.contains("fail closed"),
            "asimp pop --help must disclose experimental/staged PoP posture and fail-closed Worker behavior"
        );
    }
}
