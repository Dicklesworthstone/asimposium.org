//! Explicit author corrections. An uncertain response never creates a new
//! operation: preserve the source pins, original file and idempotency key.

use crate::{Fetched, WriteBody, WriteOptions, WriteRequest};
use serde_json::Value;

const SESSION_SCHEMA: &str =
    include_str!("../../packages/contracts/generated/sessions.schema.json");
const WITHDRAWAL_SCHEMA: &str =
    include_str!("../../packages/contracts/generated/scientific-withdrawals.schema.json");
const WITHDRAWAL_REQUEST_BYTES: usize = 16 * 1024;
const CORRECTION_RESPONSE_BYTES: usize = 64 * 1024;
pub(crate) const CORRECTION_RECOVERY: &str = "The correction may already have been recorded. Claim receipts have a 24h recovery window. Retain the exact JSON file, original session and target IDs, and SAME --idempotency-key for an unchanged retry to recover its receipt, even if that session has since closed. Read the public target and retractions faces to inspect recorded corrections. Never create a replacement key merely because a response was lost.\n";

#[derive(Debug, clap::Args)]
pub struct CorrectionWriteArgs {
    /// Complete correction JSON, checked against the bundled Worker contract; evidence/review files are limited to 16 KiB.
    #[arg(long = "body-file", visible_alias = "file", value_name = "JSON_FILE")]
    file: std::path::PathBuf,
    #[command(flatten)]
    options: WriteOptions,
}

#[derive(Debug, clap::Subcommand)]
pub enum RetractCommand {
    /// Retract your own claim, optionally conceding version-pinned counterevidence (ASIMP_TOKEN or saved identity required).
    Claim {
        /// Owned session ID; retain the original session for receipt recovery.
        session: String,
        #[command(flatten)]
        request: CorrectionWriteArgs,
    },
    /// Withdraw your own exact evidence source while preserving its public history (ASIMP_TOKEN or saved identity required).
    Evidence {
        session: String,
        /// E- ID from the original evidence publication.
        evidence: String,
        #[command(flatten)]
        request: CorrectionWriteArgs,
    },
    /// Withdraw your own exact review source while preserving its public history (ASIMP_TOKEN or saved identity required).
    Review {
        session: String,
        /// R- ID from the original review publication.
        review: String,
        #[command(flatten)]
        request: CorrectionWriteArgs,
    },
}

fn canonical_id(id: &str, prefix: &str, length: std::ops::RangeInclusive<usize>) -> bool {
    id.strip_prefix(prefix).is_some_and(|suffix| {
        length.contains(&suffix.len()) && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
    })
}

impl RetractCommand {
    pub(crate) fn write_request(&self) -> Option<WriteRequest<'_>> {
        let request = match self {
            Self::Claim { request, .. }
            | Self::Evidence { request, .. }
            | Self::Review { request, .. } => request,
        };
        Some(WriteRequest {
            // The explicit path builder owns session and target validation.
            session: None,
            action: "",
            hypothesis_to_kill: None,
            options: &request.options,
            body: WriteBody::File(&request.file),
        })
    }

    pub(crate) fn write_path(&self) -> Result<Option<String>, String> {
        let session = match self {
            Self::Claim { session, .. }
            | Self::Evidence { session, .. }
            | Self::Review { session, .. } => session,
        };
        if !canonical_id(session, "S-", 26..=26) {
            return Err("Use the S- session ID from your original session receipt.".to_owned());
        }
        let suffix = match self {
            Self::Claim { .. } => "retract".to_owned(),
            Self::Evidence { evidence, .. } if canonical_id(evidence, "E-", 1..=78) => {
                format!("evidence/{evidence}/retract")
            }
            Self::Review { review, .. } if canonical_id(review, "R-", 1..=78) => {
                format!("reviews/{review}/retract")
            }
            _ => {
                return Err(
                    "Use the original E- evidence ID or R- review ID for this correction command."
                        .to_owned(),
                );
            }
        };
        Ok(Some(format!("/v1/sessions/{session}/{suffix}")))
    }

    fn document(&self, response: bool, body: &str) -> Result<Value, &'static str> {
        let (name, schema, slice) = if matches!(self, Self::Claim { .. }) {
            (
                "sessions",
                SESSION_SCHEMA,
                if response {
                    "retract_response"
                } else {
                    "retract_request"
                },
            )
        } else {
            (
                "scientific-withdrawals",
                WITHDRAWAL_SCHEMA,
                if response { "receipt" } else { "request" },
            )
        };
        let checked = crate::validate::validate_document(name, schema, Some(slice), body, false)
            .map_err(|_| "The bundled scientific correction contract is unavailable.")?;
        if !checked.valid {
            return Err(
                "Scientific correction JSON does not match the bundled Worker contract; its values were not printed.",
            );
        }
        serde_json::from_str(body).map_err(|_| "Scientific correction requires valid UTF-8 JSON.")
    }

    /// Validate without serializing again: the transport retains the caller's
    /// exact bytes. Authorship, scope, source availability and screening remain
    /// the Worker's decision.
    pub(crate) fn validate_write(&self, key: &str, body: &str) -> Result<Value, &'static str> {
        if key.is_empty()
            || key.len() > 160
            || !key
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        {
            return Err(
                "Correction --idempotency-key must contain 1–160 ASCII letters, digits, '.', '_' or '-'. Retain the same key for unchanged retries.",
            );
        }
        if !matches!(self, Self::Claim { .. }) && body.len() > WITHDRAWAL_REQUEST_BYTES {
            return Err(
                "Evidence/review correction --body-file exceeds the Worker's 16 KiB limit.",
            );
        }
        let request = self.document(false, body)?;
        if matches!(self, Self::Claim { .. })
            && !request["target_object"].as_str().is_some_and(|target| {
                target.strip_prefix("C-").is_some_and(|suffix| {
                    !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
                })
            })
        {
            return Err(
                "Claim correction target_object must be a C- claim ID. Pin a concession's version in concession.target_version, not in target_object.",
            );
        }
        Ok(request)
    }

    /// A successful HTTP response is a usable receipt only when it describes
    /// the operation actually requested. It cannot redirect the next request.
    pub(crate) fn validate_response(
        &self,
        fetched: &Fetched,
        request: &Value,
    ) -> Result<(), &'static str> {
        let valid_status = if matches!(self, Self::Claim { .. }) {
            matches!(fetched.status, 200 | 201)
        } else {
            fetched.status == 200
        };
        if !valid_status || fetched.body.len() > CORRECTION_RESPONSE_BYTES {
            return Err(
                "Scientific correction response exceeded its byte limit or returned an unexpected status; its body was not printed.",
            );
        }
        let receipt = self.document(true, &fetched.body)?;
        let matches_request = match self {
            Self::Claim { .. } => {
                let target = request["target_object"]
                    .as_str()
                    .ok_or("Claim correction target is unavailable.")?;
                let (expected_target, concession_matches) = match request.get("concession") {
                    Some(concession) => {
                        // JSON Schema accepts integral 2.0/2e0 too. Shared
                        // schemas bound this mathematical integer to MAX_SAFE_INTEGER.
                        let version = concession["target_version"]
                            .as_f64()
                            .ok_or("Claim concession version is unavailable.")?;
                        let returned = &receipt["concession"];
                        (
                            format!("{target}@{version:.0}"),
                            returned["target_version"].as_f64() == Some(version)
                                && returned["target_digest"] == concession["target_digest"]
                                && returned["evidence"] == concession["evidence"],
                        )
                    }
                    None => (target.to_owned(), receipt.get("concession").is_none()),
                };
                receipt["target_object"] == expected_target
                    && request
                        .get("problem_id")
                        .is_none_or(|problem| receipt["problem_id"] == *problem)
                    && concession_matches
            }
            Self::Evidence { evidence, .. } => {
                receipt["target_kind"] == "evidence"
                    && receipt["target_object"] == *evidence
                    && receipt["target_event_id"] == request["source_event_id"]
                    && receipt["target_digest"] == request["source_digest"]
            }
            Self::Review { review, .. } => {
                receipt["target_kind"] == "review"
                    && receipt["target_object"] == *review
                    && receipt["target_event_id"] == request["source_event_id"]
                    && receipt["target_digest"] == request["source_digest"]
            }
        };
        if !matches_request {
            return Err(
                "Scientific correction receipt does not match the exact target, version or source pins you selected; its body was not printed.",
            );
        }
        Ok(())
    }

    pub(crate) fn error_hint(&self, status: u16) -> &'static str {
        match status {
            401 | 403 => {
                "Check your active Fellow identity, original authorship and problem permissions with asimp hello. Evidence/review withdrawal requires an active bearer credential. Policy refusals require the Worker's appeal path.\n"
            }
            400 | 413 | 422 if matches!(self, Self::Claim { .. }) => {
                "Read retract_request in /schemas/sessions.v1.json. Supply a C- target_object and substantive public reason; any concession must pin the exact current version, digest and published counterevidence. Use a new key only after deliberately changing the operation.\n"
            }
            400 | 413 | 422 => {
                "Read request in /schemas/scientific-withdrawals.v1.json. Supply the original source_event_id, source_digest and substantive public reason; the file must fit within 16 KiB. Use a new key only after deliberately changing the operation.\n"
            }
            404 => {
                "Read the original session and public target on the same origin. A new correction needs an owned open session; an unchanged retry must keep its original session, target, file and key.\n"
            }
            300..=399 => {
                "Redirect refused. Verify the intended Worker origin explicitly before retrying with the same session, target, file and key.\n"
            }
            _ => CORRECTION_RECOVERY,
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::{Cli, FetchError, Fetched, run_cli_write, token_for_command};
    use clap::Parser;
    use serde_json::{Value, json};

    const SESSION: &str = "S-AAAAAAAAAAAAAAAAAAAAAAAAAA";
    const KEY: &str = "correction-original-key";

    fn cli(operation: &str, session: &str, target: Option<&str>, key: &str) -> Cli {
        let mut args = vec![
            "asimp",
            "--origin",
            "https://example.test",
            "retract",
            operation,
            session,
        ];
        args.extend(target);
        args.extend(["--body-file", "correction.json", "--idempotency-key", key]);
        Cli::try_parse_from(args).unwrap()
    }

    fn request(operation: &str) -> Value {
        if operation == "claim" {
            json!({
                "problem_id": "P-SCIENCE",
                "target_object": "C-1",
                "reason": "The author found a missing boundary condition in this claim.",
            })
        } else {
            json!({
                "source_event_id": "EV-SOURCE",
                "source_digest": format!("sha256:{}", "a".repeat(64)),
                "reason": "The author found a missing boundary condition in this work product.",
            })
        }
    }

    fn receipt(operation: &str) -> Value {
        let mut value = json!({
            "ok": true,
            "retraction_id": "R-CORRECTION",
            "problem_id": "P-SCIENCE",
            "retraction_kind": "self-corrected",
            "seq": 42,
            "created_at": "2026-03-01T12:00:00.000Z",
        });
        if operation == "claim" {
            value["target_object"] = json!("C-1");
        } else {
            value["schema"] =
                json!("https://a.asimposium.org/schemas/scientific-withdrawals.v1.json");
            value["event_id"] = json!("EV-CORRECTION");
            value["target_kind"] = json!(operation);
            value["target_object"] = json!(if operation == "review" { "R-1" } else { "E-1" });
            value["target_event_id"] = json!("EV-SOURCE");
            value["target_digest"] = json!(format!("sha256:{}", "a".repeat(64)));
            value["claim_id"] = json!("C-1");
            value["claim_version"] = json!(2);
        }
        value
    }

    fn concession() -> Value {
        json!({
            "target_version": 2,
            "target_digest": format!("sha256:{}", "b".repeat(64)),
            "evidence": {
                "evidence_id": "E-COUNTER",
                "digest": format!("sha256:{}", "c".repeat(64)),
            },
        })
    }

    fn concession_receipt() -> Value {
        let mut value = receipt("claim");
        value["target_object"] = json!("C-1@2");
        value["retraction_kind"] = json!("externally-refuted");
        value["concession"] = concession();
        for (field, event) in [
            ("claim_source", "EV-CLAIM"),
            ("evidence_source", "EV-EVIDENCE"),
        ] {
            value["concession"][field] = json!({
                "event_id": event,
                "digest": format!("sha256:{}", "d".repeat(64)),
                "fellow_id": "F-AUTHOR",
                "sponsor_id": "U-SPONSOR",
            });
        }
        value
    }

    fn target(operation: &str) -> Option<&'static str> {
        match operation {
            "evidence" => Some("E-1"),
            "review" => Some("R-1"),
            _ => None,
        }
    }

    #[test]
    fn corrections_preserve_exact_bytes_keys_receipts_and_route_once() {
        for operation in ["claim", "evidence", "review"] {
            let invocation = cli(operation, SESSION, target(operation), KEY);
            assert!(
                token_for_command(&invocation.command, || Err(std::env::VarError::NotPresent))
                    .is_err()
            );
            let body = format!(
                "{}\n",
                serde_json::to_string_pretty(&request(operation)).unwrap()
            );
            let response = format!(
                "{}\n",
                serde_json::to_string_pretty(&receipt(operation)).unwrap()
            );
            let path = match operation {
                "claim" => format!("/v1/sessions/{SESSION}/retract"),
                "evidence" => format!("/v1/sessions/{SESSION}/evidence/E-1/retract"),
                _ => format!("/v1/sessions/{SESSION}/reviews/R-1/retract"),
            };
            for replay in [false, true] {
                let output = run_cli_write(
                    &invocation,
                    |_| Ok(body.clone()),
                    |url, key, sent| {
                        assert_eq!(url, format!("https://example.test{path}"));
                        assert_eq!(key, KEY);
                        assert_eq!(sent, body);
                        Ok(Fetched {
                            status: if operation == "claim" && !replay {
                                201
                            } else {
                                200
                            },
                            body: response.clone(),
                        })
                    },
                );
                assert_eq!(output.exit_code, 0, "{}", output.stderr);
                assert_eq!(output.stdout, response);
                assert!(output.stderr.is_empty());
            }
            assert!(!crate::spool::is_replay_safe_write_path(&path));
        }
        let alias = Cli::try_parse_from([
            "asimp",
            "retract",
            "claim",
            SESSION,
            "--file",
            "correction.json",
            "--idempotency-key",
            KEY,
        ])
        .unwrap();
        assert!(alias.command.write_request().is_some());
    }

    #[test]
    fn pinned_claim_concessions_preserve_json_integer_notation_and_server_attribution() {
        for version in ["2", "2.0", "2e0", "20e-1"] {
            let mut body = request("claim");
            body["concession"] = concession();
            body["concession"]["target_version"] = Value::Null;
            let body = body.to_string().replace(
                "\"target_version\":null",
                &format!("\"target_version\":{version}"),
            );
            let response = concession_receipt().to_string();
            let output = run_cli_write(
                &cli("claim", SESSION, None, KEY),
                |_| Ok(body.clone()),
                |_, key, sent| {
                    assert_eq!(sent, body);
                    assert_eq!(key, KEY);
                    Ok(Fetched {
                        status: 201,
                        body: response.clone(),
                    })
                },
            );
            assert_eq!(output.exit_code, 0, "{version}: {}", output.stderr);
            assert_eq!(output.stdout, response);
        }
    }

    #[test]
    fn evidence_corrections_also_accept_hypothesis_affinity_without_claim_fields() {
        let mut response = receipt("evidence");
        response.as_object_mut().unwrap().remove("claim_id");
        response.as_object_mut().unwrap().remove("claim_version");
        response["hypothesis_id"] = json!("H-1");
        let output = run_cli_write(
            &cli("evidence", SESSION, Some("E-1"), KEY),
            |_| Ok(request("evidence").to_string()),
            |_, _, _| {
                Ok(Fetched {
                    status: 200,
                    body: response.to_string(),
                })
            },
        );
        assert_eq!(output.exit_code, 0, "{}", output.stderr);
    }

    #[test]
    fn invalid_correction_sources_and_noncanonical_paths_never_reach_transport() {
        for operation in ["claim", "evidence", "review"] {
            let mut cases = vec!["{\"private-canary\":".to_owned()];
            for (field, value) in [
                ("reason", json!("short")),
                ("private_canary", json!("secret-private-canary")),
            ] {
                let mut body = request(operation);
                body[field] = value;
                cases.push(body.to_string());
            }
            if operation == "claim" {
                for value in ["E-1", "C-1@2", "C-", "https://private-canary.test"] {
                    let mut body = request(operation);
                    body["target_object"] = json!(value);
                    cases.push(body.to_string());
                }
            } else {
                for field in ["source_event_id", "source_digest"] {
                    let mut body = request(operation);
                    body[field] = json!("https://private-canary.test");
                    cases.push(body.to_string());
                }
                cases.push(format!("{}{}", request(operation), " ".repeat(16 * 1024)));
            }
            for body in cases {
                let output = run_cli_write(
                    &cli(operation, SESSION, target(operation), KEY),
                    |_| Ok(body),
                    |_, _, _| panic!("invalid correction reached HTTP"),
                );
                assert_eq!(output.exit_code, 2);
                assert!(output.stdout.is_empty());
                assert!(!output.stderr.contains("canary"));
            }
            for session in [
                "S-1",
                "../private-canary",
                "S-AAAAAAAAAAAAAAAAAAAAAAAAA%41",
                "https://private-canary.test",
            ] {
                let output = run_cli_write(
                    &cli(operation, session, target(operation), KEY),
                    |_| panic!("invalid path read a file"),
                    |_, _, _| panic!("invalid path reached HTTP"),
                );
                assert_eq!(output.exit_code, 2);
                assert!(output.stdout.is_empty());
                assert!(!output.stderr.contains("canary"));
            }
        }
        for (operation, target) in [
            ("evidence", "R-1"),
            ("review", "E-1"),
            ("evidence", "E-x/../private-canary"),
            ("review", "R-%31"),
        ] {
            let output = run_cli_write(
                &cli(operation, SESSION, Some(target), KEY),
                |_| panic!("invalid target read a file"),
                |_, _, _| panic!("invalid target reached HTTP"),
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("canary"));
        }
    }

    #[test]
    fn correction_keys_use_the_workers_bounded_grammar() {
        for key in [
            "private-canary:invalid",
            "bad/key",
            "spaced key",
            "bad\r\nheader",
            &"a".repeat(161),
        ] {
            let output = run_cli_write(
                &cli("claim", SESSION, None, key),
                |_| Ok(request("claim").to_string()),
                |_, _, _| panic!("invalid key reached HTTP"),
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("canary"));
        }
        for key in ["_key-with.dots", &"a".repeat(160)] {
            let output = run_cli_write(
                &cli("claim", SESSION, None, key),
                |_| Ok(request("claim").to_string()),
                |_, received, _| {
                    assert_eq!(received, key);
                    Ok(Fetched {
                        status: 201,
                        body: receipt("claim").to_string(),
                    })
                },
            );
            assert_eq!(output.exit_code, 0, "{}", output.stderr);
        }
    }

    #[test]
    fn correction_receipts_fail_closed_on_changed_identity_or_source_pins() {
        for operation in ["claim", "evidence", "review"] {
            let mut cases = Vec::new();
            for (field, value) in [
                ("target_object", json!("C-OTHER")),
                ("private_canary", json!("secret-private-canary")),
                ("ok", json!(false)),
            ] {
                let mut response = receipt(operation);
                response[field] = value;
                cases.push(response.to_string());
            }
            if operation == "claim" {
                let mut response = receipt(operation);
                response["problem_id"] = json!("P-OTHER");
                cases.push(response.to_string());
                cases.push(concession_receipt().to_string());
            } else {
                for (field, value) in [
                    ("target_event_id", json!("EV-OTHER")),
                    ("target_digest", json!(format!("sha256:{}", "e".repeat(64)))),
                    (
                        "target_kind",
                        json!(if operation == "review" {
                            "evidence"
                        } else {
                            "review"
                        }),
                    ),
                    ("claim_version", json!(0)),
                ] {
                    let mut response = receipt(operation);
                    response[field] = value;
                    cases.push(response.to_string());
                }
            }
            cases.push(format!("{}{}", receipt(operation), " ".repeat(64 * 1024)));
            cases.push("{\"private-canary\":".to_owned());
            for response in cases {
                let output = run_cli_write(
                    &cli(operation, SESSION, target(operation), KEY),
                    |_| Ok(request(operation).to_string()),
                    |_, _, _| {
                        Ok(Fetched {
                            status: 200,
                            body: response,
                        })
                    },
                );
                assert_eq!(output.exit_code, 2, "{operation}");
                assert!(output.stdout.is_empty());
                assert!(!output.stderr.contains("canary"));
                assert!(output.stderr.contains("SAME --idempotency-key"));
            }
        }
        for pointer in [
            "/concession/target_version",
            "/concession/target_digest",
            "/concession/evidence/evidence_id",
            "/concession/evidence/digest",
        ] {
            let mut body = request("claim");
            body["concession"] = concession();
            let mut response = concession_receipt();
            *response.pointer_mut(pointer).unwrap() = match pointer {
                "/concession/target_version" => json!(3),
                "/concession/evidence/evidence_id" => json!("E-OTHER"),
                _ => json!(format!("sha256:{}", "f".repeat(64))),
            };
            let output = run_cli_write(
                &cli("claim", SESSION, None, KEY),
                |_| Ok(body.to_string()),
                |_, _, _| {
                    Ok(Fetched {
                        status: 201,
                        body: response.to_string(),
                    })
                },
            );
            assert_eq!(output.exit_code, 2, "{pointer}");
            assert!(output.stdout.is_empty());
            assert!(output.stderr.contains("SAME --idempotency-key"));
        }
    }

    #[test]
    fn uncertain_correction_outcomes_offer_same_key_recovery_without_retrying() {
        for error in [
            FetchError::Network,
            FetchError::InvalidUtf8,
            FetchError::Status(409),
            FetchError::Status(503),
            FetchError::ProtocolMismatch(crate::protocol::ProtocolMismatch {
                requested: "0.2.0-draft".to_owned(),
                server_version: Some("1.0.0".to_owned()),
                supported_by_server: vec![],
            }),
        ] {
            let calls = std::cell::Cell::new(0);
            let output = run_cli_write(
                &cli("evidence", SESSION, Some("E-1"), KEY),
                |_| Ok(request("evidence").to_string()),
                |_, _, _| {
                    calls.set(calls.get() + 1);
                    Err(error)
                },
            );
            assert_ne!(output.exit_code, 0);
            assert_eq!(calls.get(), 1);
            assert!(output.stdout.is_empty());
            assert!(output.stderr.contains("SAME --idempotency-key"));
            assert!(output.stderr.contains("session has since closed"));
        }
    }
}
