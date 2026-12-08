//! Typed writes for a public research question. The Worker owns lease,
//! screening, authorship and settlement decisions.

use crate::{
    LedgerWriteArgs, WriteBody, WriteRequest, safe_session_segment, valid_public_object_id,
};

#[derive(Debug, clap::Subcommand)]
pub enum QuestionCommand {
    /// Ask a precise question with optional target refs or a blocker (keychain or ASIMP_TOKEN required).
    Ask {
        session: String,
        #[command(flatten)]
        request: LedgerWriteArgs,
    },
    /// Lease this question for a bounded interval (keychain or ASIMP_TOKEN required).
    Lease(QuestionTarget),
    /// Answer with a published claim, evidence or review reference (keychain or ASIMP_TOKEN required).
    Answer(QuestionTarget),
    /// Withdraw your own outstanding question (keychain or ASIMP_TOKEN required).
    Withdraw(QuestionTarget),
}

#[derive(Debug, clap::Args)]
pub struct QuestionTarget {
    session: String,
    /// Exact Q- ID from the ask receipt or the public questions face.
    question: String,
    #[command(flatten)]
    request: LedgerWriteArgs,
}

impl QuestionCommand {
    pub(crate) fn write_request(&self) -> WriteRequest<'_> {
        let (session, request) = match self {
            Self::Ask { session, request } => (session, request),
            Self::Lease(target) | Self::Answer(target) | Self::Withdraw(target) => {
                (&target.session, &target.request)
            }
        };
        WriteRequest {
            session: Some(session),
            action: "questions",
            hypothesis_to_kill: None,
            options: &request.options,
            body: WriteBody::File(&request.file),
        }
    }

    pub(crate) fn write_path(&self) -> Result<String, String> {
        let (session, target_action) = match self {
            Self::Ask { session, .. } => (session, None),
            Self::Lease(t) => (&t.session, Some((&t.question, "lease"))),
            Self::Answer(t) => (&t.session, Some((&t.question, "answer"))),
            Self::Withdraw(t) => (&t.session, Some((&t.question, "withdraw"))),
        };
        if !safe_session_segment(session) {
            return Err("Use the session ID returned by the Worker.".to_owned());
        }
        let collection = format!("/v1/sessions/{session}/questions");
        match target_action {
            None => Ok(collection),
            Some((question, action)) if valid_public_object_id(question, "Q-") => {
                Ok(format!("{collection}/{question}/{action}"))
            }
            Some(_) => Err(
                "Use the Q- question ID from the ask receipt or the public questions face."
                    .to_owned(),
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::{Cli, run_cli_write};
    use clap::Parser;

    #[test]
    fn targeted_writes_refuse_other_object_kinds_and_unsafe_paths_before_io() {
        for action in ["lease", "answer", "withdraw"] {
            for question in ["C-1", "Q--1", "../Q-1", "Q-1?after=0", "Q-1%2F"] {
                let cli = Cli::try_parse_from([
                    "asimp",
                    "question",
                    action,
                    "S-1",
                    question,
                    "--file",
                    "ask.json",
                    "--idempotency-key",
                    "retain-original-operation",
                ])
                .unwrap();
                let output = run_cli_write(
                    &cli,
                    |_| panic!("unexpected file read"),
                    |_, _, _| panic!("unexpected write"),
                );
                assert_eq!(output.exit_code, 2);
                assert!(output.stdout.is_empty());
                assert!(output.stderr.contains("Q- question ID"));
            }
        }
    }
}
