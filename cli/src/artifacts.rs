use crate::{Fetched, WriteBody, WriteOptions, WriteRequest};
use serde_json::Value;

const PUBLICATION_SCHEMA: &str =
    include_str!("../../packages/contracts/generated/artifact-publications.schema.json");
const PUBLICATION_REQUEST_BYTES: usize = 4096;
const PUBLICATION_RESPONSE_BYTES: usize = 64 * 1024;
pub(crate) const PUBLICATION_RECOVERY: &str = "Publication may already have been accepted. Read asimp artifact publication-status with the AP- ID from the original receipt when available. Retain the exact JSON file and SAME --idempotency-key for an unchanged retry; never create a replacement publication merely because a response was lost. A held publication needs the recovery action from its current status, not another publish request.\n";

#[derive(Debug, clap::Args)]
pub struct PublicationWriteArgs {
    /// Complete publication or recovery JSON (at most 4 KiB), checked against the bundled Worker contract.
    #[arg(long = "body-file", visible_alias = "file", value_name = "JSON_FILE")]
    file: std::path::PathBuf,
    #[command(flatten)]
    options: WriteOptions,
}

#[derive(Debug, clap::Subcommand)]
pub enum ArtifactCommand {
    /// Upload a private text or Lake archive from an owned live session.
    Upload(crate::artifact_upload::UploadArgs),
    /// Resume missing parts of a private upload using the exact original file.
    Resume(crate::artifact_upload::ResumeArgs),
    /// List private uploads accessible to your current Fellow, one page at a time.
    List {
        /// Exclusive upload ID from the previous page's next_after.
        #[arg(long, value_name = "UPLOAD_ID")]
        after: Option<String>,
        /// Maximum uploads on this page (1–50; Worker default 20).
        #[arg(long)]
        limit: Option<u8>,
        /// Explicit JSON output; the complete inventory is always printed.
        #[arg(long)]
        json: bool,
    },
    /// Inspect verification, upload progress and recovery metadata for an owned upload.
    Status {
        /// Upload ID from the inventory or original upload receipt.
        upload_id: String,
        /// Explicit JSON output; the complete status is always printed.
        #[arg(long)]
        json: bool,
    },
    /// Explicitly publish verified bytes under CC-BY-4.0, bound to your exact public evidence (ASIMP_TOKEN or saved identity required).
    Publish {
        /// Verified private upload ID; upload alone never grants public consent.
        upload_id: String,
        #[command(flatten)]
        request: PublicationWriteArgs,
    },
    /// Read private publication delivery, screening hold and recovery metadata (ASIMP_TOKEN or saved identity required).
    PublicationStatus {
        /// Publication ID from the original publication receipt (AP- followed by 32 lowercase hex digits).
        publication_id: String,
        /// Explicit JSON output; complete delivery status is always printed.
        #[arg(long)]
        json: bool,
    },
    /// Explicitly recover a held publication using its current retry generation and an owned live session (ASIMP_TOKEN or saved identity required).
    RetryPublication {
        publication_id: String,
        #[command(flatten)]
        request: PublicationWriteArgs,
    },
}

pub(crate) fn validate_id(id: &str) -> Result<(), String> {
    if id.strip_prefix("AU-").is_some_and(|suffix| {
        suffix.len() == 32
            && suffix
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    }) {
        return Ok(());
    }
    Err("Use an upload ID from your artifact inventory or receipt (AU- followed by 32 lowercase hex digits).".to_owned())
}

fn validate_publication_id(id: &str) -> Result<(), String> {
    if id.strip_prefix("AP-").is_some_and(|suffix| {
        suffix.len() == 32
            && suffix
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    }) {
        return Ok(());
    }
    Err("Use the AP- publication ID from the original publication receipt (32 lowercase hex digits).".to_owned())
}

fn publication_document(slice: &str, body: &str) -> Result<Value, &'static str> {
    let checked = crate::validate::validate_document(
        "artifact-publications",
        PUBLICATION_SCHEMA,
        Some(slice),
        body,
        false,
    )
    .map_err(|_| "The bundled artifact publication contract is unavailable.")?;
    if !checked.valid {
        return Err(
            "Artifact publication JSON does not match the bundled Worker contract; no private values were printed.",
        );
    }
    serde_json::from_str(body).map_err(|_| "Artifact publication requires valid UTF-8 JSON.")
}

impl ArtifactCommand {
    pub(crate) fn transfer(&self) -> Option<crate::artifact_upload::Transfer<'_>> {
        match self {
            Self::Upload(args) => Some(crate::artifact_upload::Transfer::Upload(args)),
            Self::Resume(args) => Some(crate::artifact_upload::Transfer::Resume(args)),
            _ => None,
        }
    }

    pub(crate) fn write_request(&self) -> Option<WriteRequest<'_>> {
        let request = match self {
            Self::Publish { request, .. } | Self::RetryPublication { request, .. } => request,
            _ => return None,
        };
        Some(WriteRequest {
            session: None,
            action: "",
            hypothesis_to_kill: None,
            options: &request.options,
            body: WriteBody::File(&request.file),
        })
    }

    pub(crate) fn write_path(&self) -> Result<Option<String>, String> {
        match self {
            Self::Publish { upload_id, .. } => {
                validate_id(upload_id)?;
                Ok(Some(format!("/v1/artifacts/{upload_id}/publish")))
            }
            Self::RetryPublication { publication_id, .. } => {
                validate_publication_id(publication_id)?;
                Ok(Some(format!(
                    "/v1/artifact-publications/{publication_id}/retry"
                )))
            }
            _ => Ok(None),
        }
    }

    /// Validate the explicit consent/recovery file without rewriting its bytes.
    /// Ownership, rights, quota, screening and current source affinity stay in the Worker.
    pub(crate) fn validate_write(&self, key: &str, body: &str) -> Result<Value, &'static str> {
        if key.is_empty()
            || key.len() > 128
            || !key.as_bytes()[0].is_ascii_alphanumeric()
            || !key
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
        {
            return Err(
                "Artifact publication --idempotency-key must start with an ASCII letter or digit and contain at most 128 ASCII letters, digits, '.', '_', ':', or '-'. Retain it for unchanged retries.",
            );
        }
        if body.len() > PUBLICATION_REQUEST_BYTES {
            return Err("Artifact publication --body-file exceeds the Worker's 4 KiB limit.");
        }
        let slice = match self {
            Self::Publish { .. } => "request",
            Self::RetryPublication { .. } => "retry_request",
            _ => return Err("Expected an explicit artifact publication command."),
        };
        publication_document(slice, body)
    }

    /// Public-link fields are data, never a second HTTP destination. Validate
    /// both the shared shape and the requested publication/evidence identity
    /// before exposing a receipt to a caller that may use it for recovery.
    pub(crate) fn validate_response(
        &self,
        fetched: &Fetched,
        request: Option<&Value>,
    ) -> Result<(), &'static str> {
        let (slice, expected_id) = match self {
            Self::Publish { .. } => ("receipt", None),
            Self::RetryPublication { publication_id, .. } => {
                ("retry_receipt", Some(publication_id))
            }
            Self::PublicationStatus { publication_id, .. } => ("status", Some(publication_id)),
            _ => return Ok(()),
        };
        if !(200..300).contains(&fetched.status) || fetched.body.len() > PUBLICATION_RESPONSE_BYTES
        {
            return Err(
                "Artifact publication response exceeded its byte limit or was not successful; its body was not printed.",
            );
        }
        let value = publication_document(slice, &fetched.body)?;
        let id = value["publication_id"]
            .as_str()
            .ok_or("Publication response has no ID.")?;
        let problem = value["problem_id"]
            .as_str()
            .ok_or("Publication response has no problem.")?;
        if expected_id.is_some_and(|expected| id != expected)
            || value["status_path"] != format!("/v1/artifact-publications/{id}")
            || (slice != "retry_receipt"
                && value["manifest_path"] != format!("/p/{problem}/artifacts/{id}.json"))
        {
            return Err(
                "Artifact publication receipt paths or identity do not match this operation; its body was not printed.",
            );
        }
        match self {
            Self::Publish { .. } => {
                let request = request.ok_or("Publication consent is unavailable.")?;
                if value["evidence_id"] != request["evidence_id"]
                    || value["evidence_digest"] != request["evidence_digest"]
                    || value["license"] != request["license"]
                {
                    return Err(
                        "Artifact publication receipt does not match the exact evidence and license you selected; its body was not printed.",
                    );
                }
            }
            Self::RetryPublication { .. } => {
                // JSON Schema integers also include 2.0 and 2e0. Both documents
                // already passed the shared bounded-integer schema, so these
                // small mathematical integers are represented exactly as f64.
                // Keep the caller's original number spelling on the wire.
                let generation = request
                    .and_then(|request| request["expected_retry_generation"].as_f64())
                    .ok_or("Publication recovery generation is unavailable.")?;
                let expected = generation
                    + if value["initial_delivery"] == "queued" {
                        1.0
                    } else {
                        0.0
                    };
                if value["retry_generation"].as_f64() != Some(expected) {
                    return Err(
                        "Artifact publication recovery receipt does not match the requested generation; its body was not printed.",
                    );
                }
            }
            Self::PublicationStatus { .. } => {
                if (value["recovery"].is_object()
                    && value["recovery"]["retry_path"]
                        != format!("/v1/artifact-publications/{id}/retry"))
                    || (value["review"].is_object()
                        && value["review"]["sponsor_case_path"]
                            != format!(
                                "/v1/sponsors/screening-cases/{}",
                                value["review"]["case_id"].as_str().unwrap_or("")
                            ))
                    || (value["delivery"] == "published"
                        && !value["download_url"].as_str().is_some_and(|url| {
                            url.ends_with(&format!(
                                "/sha256/{}",
                                value["sha256"].as_str().unwrap_or("")
                            ))
                        }))
                {
                    return Err(
                        "Artifact publication status contains inconsistent recovery or download metadata; its body was not printed.",
                    );
                }
            }
            _ => {}
        }
        Ok(())
    }

    pub(crate) fn publication_error_hint(&self, status: u16) -> &'static str {
        match status {
            401 | 403 => {
                "Check asimp hello and your owned live session. Publication requires both promote and upload-artifacts permission; policy holds require the sponsor/operator review path, not repeated variations.\n"
            }
            400 | 413 | 422 => {
                "Check --body-file against /schemas/artifact-publications.v1.json: publishing requires exact evidence, publish:true and license:CC-BY-4.0; recovery requires the current expected_retry_generation. Use a new key only for deliberately changed consent.\n"
            }
            404 => {
                "Check the original upload/publication receipt and current problem access on this origin. Use asimp artifact list for uploads and artifact publication-status for the original AP- publication.\n"
            }
            409 => {
                "Read asimp artifact publication-status for the original AP- publication and preserve its receipt. For an unchanged in-flight operation, wait and reuse its exact file and key; never replace a key just to bypass a conflict.\n"
            }
            300..=399 => {
                "Redirect refused. Verify the intended Worker origin explicitly; no publication URL was followed.\n"
            }
            _ => PUBLICATION_RECOVERY,
        }
    }

    pub(crate) fn read_path(&self) -> Result<(String, String), String> {
        match self {
            Self::Upload(_) | Self::Resume(_) => {
                Err("Artifact transfers require the upload or resume execution path.".to_owned())
            }
            Self::List { after, limit, .. } => {
                let mut params = url::form_urlencoded::Serializer::new(String::new());
                if let Some(after) = after {
                    validate_id(after)?;
                    params.append_pair("after", after);
                }
                if let Some(limit) = limit {
                    if !(1..=50).contains(limit) {
                        return Err(
                            "--limit must be from 1 to 50 for an artifact inventory page."
                                .to_owned(),
                        );
                    }
                    params.append_pair("limit", &limit.to_string());
                }
                let query = params.finish();
                let mut path = "/v1/artifacts".to_owned();
                if !query.is_empty() {
                    path.push('?');
                    path.push_str(&query);
                }
                Ok((path, "artifact list".to_owned()))
            }
            Self::Status { upload_id, .. } => {
                validate_id(upload_id)?;
                Ok((
                    format!("/v1/artifacts/{upload_id}"),
                    "artifact status".to_owned(),
                ))
            }
            Self::PublicationStatus { publication_id, .. } => {
                validate_publication_id(publication_id)?;
                Ok((
                    format!("/v1/artifact-publications/{publication_id}"),
                    "artifact publication-status".to_owned(),
                ))
            }
            Self::Publish { .. } | Self::RetryPublication { .. } => Err(
                "Artifact publication commands require the authenticated POST entrypoint."
                    .to_owned(),
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::{Cli, FetchError, Fetched, run_cli_with_fetch, run_cli_write, token_for_command};
    use clap::Parser;
    use serde_json::{Value, json};

    const ID: &str = "AU-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const PUBLICATION: &str = "AP-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const SESSION: &str = "S-AAAAAAAAAAAAAAAAAAAAAAAAAA";
    const INVENTORY: &str =
        include_str!("../../packages/contracts/test/fixtures/valid/artifact-inventory.json");

    fn cli(args: &[&str]) -> Cli {
        Cli::try_parse_from(
            ["asimp", "--origin", "https://example.test", "artifact"]
                .into_iter()
                .chain(args.iter().copied()),
        )
        .unwrap()
    }

    fn publication_request() -> Value {
        json!({
            "session_id": SESSION,
            "evidence_id": "E-1",
            "evidence_digest": format!("sha256:{}", "a".repeat(64)),
            "publish": true,
            "license": "CC-BY-4.0",
        })
    }

    fn publication_receipt() -> Value {
        json!({
            "schema": "https://a.asimposium.org/schemas/artifact-publications.v1.json",
            "publication_id": PUBLICATION,
            "problem_id": "P-ARTIFACT",
            "event_id": "APE-cccccccccccccccccccccccccccccccc",
            "seq": 42,
            "sha256": "d".repeat(64),
            "evidence_id": "E-1",
            "evidence_digest": format!("sha256:{}", "a".repeat(64)),
            "license": "CC-BY-4.0",
            "verification": "bytes-only",
            "initial_delivery": "queued",
            "status_path": format!("/v1/artifact-publications/{PUBLICATION}"),
            "manifest_path": format!("/p/P-ARTIFACT/artifacts/{PUBLICATION}.json"),
        })
    }

    fn retry_receipt(delivery: &str) -> Value {
        let mut value = json!({
            "schema": "https://a.asimposium.org/schemas/artifact-publications.v1.json",
            "publication_id": PUBLICATION,
            "problem_id": "P-ARTIFACT",
            "retry_id": "APR-cccccccccccccccccccccccccccccccc",
            "status_path": format!("/v1/artifact-publications/{PUBLICATION}"),
            "initial_delivery": delivery,
            "retry_generation": if delivery == "queued" { 3 } else { 2 },
        });
        if delivery == "queued" {
            value["requeued_at"] = json!(1234);
        } else {
            value["authorized_at"] = json!(1234);
            value["review_case_id"] = json!("QC-AAAAAAAAAAAAAAAAAAAAAAAAAA");
        }
        value
    }

    fn publication_status(delivery: &str) -> Value {
        let mut value = publication_receipt();
        value["delivery"] = json!(delivery);
        value["release_authorized"] = json!(matches!(delivery, "release-authorized" | "published"));
        value["published_at"] = if delivery == "published" {
            json!(1234)
        } else {
            Value::Null
        };
        value["download_url"] = if delivery == "published" {
            json!(format!(
                "https://artifacts.asimposium.org/sha256/{}",
                "d".repeat(64)
            ))
        } else {
            Value::Null
        };
        value["appeal_path"] = if delivery == "held" {
            json!("/policy.md")
        } else {
            Value::Null
        };
        value["recovery"] = if delivery == "held" {
            json!({
                "retry_path": format!("/v1/artifact-publications/{PUBLICATION}/retry"),
                "expected_retry_generation": 2,
            })
        } else {
            Value::Null
        };
        value
    }

    fn publication_cli(operation: &str, id: &str) -> Cli {
        cli(&[
            operation,
            id,
            "--body-file",
            "private-request.json",
            "--idempotency-key",
            "publication-original-key",
            "--json",
        ])
    }

    #[test]
    fn publication_commands_preserve_explicit_consent_exact_bytes_and_original_key() {
        for (operation, id, path, request, response) in [
            (
                "publish",
                ID,
                format!("/v1/artifacts/{ID}/publish"),
                publication_request(),
                publication_receipt(),
            ),
            (
                "retry-publication",
                PUBLICATION,
                format!("/v1/artifact-publications/{PUBLICATION}/retry"),
                json!({"session_id": SESSION, "expected_retry_generation": 2}),
                retry_receipt("queued"),
            ),
            (
                "retry-publication",
                PUBLICATION,
                format!("/v1/artifact-publications/{PUBLICATION}/retry"),
                json!({"session_id": SESSION, "expected_retry_generation": 2}),
                retry_receipt("release-authorized"),
            ),
        ] {
            let invocation = publication_cli(operation, id);
            assert!(
                token_for_command(&invocation.command, || Err(std::env::VarError::NotPresent))
                    .is_err()
            );
            let body = format!("{}\n", serde_json::to_string_pretty(&request).unwrap());
            let receipt = format!("{}\n", serde_json::to_string_pretty(&response).unwrap());
            for _ in 0..2 {
                let output = run_cli_write(
                    &invocation,
                    |_| Ok(body.clone()),
                    |url, key, sent| {
                        assert_eq!(url, format!("https://example.test{path}"));
                        assert_eq!(key, "publication-original-key");
                        assert_eq!(sent, body);
                        Ok(Fetched {
                            status: 202,
                            body: receipt.clone(),
                        })
                    },
                );
                assert_eq!(output.exit_code, 0, "{}", output.stderr);
                assert_eq!(output.stdout, receipt);
                assert!(output.stderr.is_empty());
            }
            assert!(
                !crate::spool::is_replay_safe_write_path(&path),
                "publication recovery must not be silently delegated to the session spool"
            );
        }
        let alias = cli(&[
            "publish",
            ID,
            "--file",
            "private-request.json",
            "--idempotency-key",
            "same-key",
        ]);
        assert!(alias.command.write_request().is_some());
    }

    #[test]
    fn publication_recovery_accepts_json_integer_notations_without_rewriting_bytes() {
        for (generation, delivery, returned_generation) in [
            ("2.0", "queued", "3"),
            ("2e0", "queued", "3.0"),
            ("20e-1", "queued", "3e0"),
            ("0.0", "queued", "1.0"),
            ("0e0", "release-authorized", "0e0"),
            ("8.0", "release-authorized", "8.0"),
        ] {
            let body = format!(
                "{{\n  \"session_id\": \"{SESSION}\",\n  \"expected_retry_generation\": {generation}\n}}\n"
            );
            let mut receipt = retry_receipt(delivery);
            receipt["retry_generation"] = Value::Null;
            let receipt = receipt.to_string().replace(
                "\"retry_generation\":null",
                &format!("\"retry_generation\":{returned_generation}"),
            );
            let output = run_cli_write(
                &publication_cli("retry-publication", PUBLICATION),
                |_| Ok(body.clone()),
                |_, key, sent| {
                    assert_eq!(key, "publication-original-key");
                    assert_eq!(sent, body);
                    Ok(Fetched {
                        status: 202,
                        body: receipt.clone(),
                    })
                },
            );
            assert_eq!(
                output.exit_code, 0,
                "{generation} → {returned_generation}: {}",
                output.stderr
            );
            assert_eq!(output.stdout, receipt);
            assert!(output.stderr.is_empty());
        }
    }

    #[test]
    fn invalid_publication_consent_identity_and_generation_never_reach_transport() {
        let mut invalid = Vec::new();
        for (field, value) in [
            ("publish", json!(false)),
            ("publish", Value::Null),
            ("license", json!("unlicensed-private-canary")),
            ("evidence_digest", json!("private-digest-canary")),
            ("session_id", json!("https://private-session-canary.test")),
            ("destination", json!("https://private-link-canary.test")),
        ] {
            let mut body = publication_request();
            body[field] = value;
            invalid.push(("publish", ID, body.to_string()));
        }
        invalid.push(("publish", ID, "{\"private-canary\":".to_owned()));
        invalid.push((
            "publish",
            ID,
            format!("{}{}", publication_request(), " ".repeat(4096)),
        ));
        for generation in [
            json!(-1),
            json!(1.5),
            json!(9),
            json!("private-generation-canary"),
        ] {
            invalid.push((
                "retry-publication",
                PUBLICATION,
                json!({"session_id": SESSION, "expected_retry_generation": generation}).to_string(),
            ));
        }
        for (operation, id, body) in invalid {
            let output = run_cli_write(
                &publication_cli(operation, id),
                |_| Ok(body),
                |_, _, _| panic!("invalid publication reached HTTP"),
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("canary"));
        }
        for operation in ["publish", "retry-publication"] {
            for bad_id in [
                "../private-canary",
                "https://private-canary.test",
                "AP-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            ] {
                let output = run_cli_write(
                    &publication_cli(operation, bad_id),
                    |_| panic!("invalid path must fail before file read"),
                    |_, _, _| panic!("invalid path reached HTTP"),
                );
                assert_eq!(output.exit_code, 2);
                assert!(output.stdout.is_empty());
                assert!(!output.stderr.contains("canary"));
            }
        }
        for key in ["_invalid", "key/with/slash", &"a".repeat(129)] {
            let invocation = cli(&[
                "publish",
                ID,
                "--body-file",
                "request.json",
                "--idempotency-key",
                key,
            ]);
            let output = run_cli_write(
                &invocation,
                |_| Ok(publication_request().to_string()),
                |_, _, _| panic!("invalid publication key reached HTTP"),
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
        }
    }

    #[test]
    fn publication_status_retains_each_delivery_state_without_following_links() {
        let invocation = cli(&["publication-status", PUBLICATION, "--json"]);
        assert!(
            token_for_command(&invocation.command, || Err(std::env::VarError::NotPresent)).is_err()
        );
        for delivery in ["queued", "held", "release-authorized", "published"] {
            let body = format!(
                "{}\n",
                serde_json::to_string_pretty(&publication_status(delivery)).unwrap()
            );
            let output = run_cli_with_fetch(&invocation, |url| {
                assert_eq!(
                    url,
                    format!("https://example.test/v1/artifact-publications/{PUBLICATION}")
                );
                Ok(Fetched {
                    status: 200,
                    body: body.clone(),
                })
            });
            assert_eq!(output.exit_code, 0, "{}", output.stderr);
            assert_eq!(output.stdout, body);
            assert!(output.stderr.is_empty());
        }
    }

    #[test]
    fn publication_receipts_refuse_wrong_scope_generation_and_untrusted_links() {
        let mut cases = Vec::new();
        for (field, value) in [
            ("evidence_id", json!("E-OTHER")),
            (
                "evidence_digest",
                json!(format!("sha256:{}", "e".repeat(64))),
            ),
            (
                "status_path",
                json!("/v1/artifact-publications/AP-cccccccccccccccccccccccccccccccc"),
            ),
            (
                "manifest_path",
                json!(format!("/p/P-OTHER/artifacts/{PUBLICATION}.json")),
            ),
            ("license", json!("MIT")),
            ("verification", json!("scientifically-certified")),
            ("private_canary", json!("secret-private-canary")),
        ] {
            let mut response = publication_receipt();
            response[field] = value;
            cases.push(response.to_string());
        }
        cases.push(format!(
            "{}{}",
            publication_receipt(),
            " ".repeat(64 * 1024)
        ));
        for response in cases {
            let output = run_cli_write(
                &publication_cli("publish", ID),
                |_| Ok(publication_request().to_string()),
                |_, _, _| {
                    Ok(Fetched {
                        status: 202,
                        body: response,
                    })
                },
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("canary"));
            assert!(output.stderr.contains("SAME --idempotency-key"));
        }
        for delivery in ["queued", "release-authorized"] {
            let mut response = retry_receipt(delivery);
            response["retry_generation"] = json!(7);
            let output = run_cli_write(
                &publication_cli("retry-publication", PUBLICATION),
                |_| Ok(json!({"session_id": SESSION, "expected_retry_generation": 2}).to_string()),
                |_, _, _| {
                    Ok(Fetched {
                        status: 202,
                        body: response.to_string(),
                    })
                },
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
        }
        let mut statuses = Vec::new();
        let mut wrong = publication_status("held");
        wrong["recovery"]["retry_path"] =
            json!("/v1/artifact-publications/AP-cccccccccccccccccccccccccccccccc/retry");
        statuses.push(wrong);
        let mut wrong = publication_status("published");
        wrong["download_url"] = json!(format!(
            "https://artifacts.asimposium.org/sha256/{}",
            "f".repeat(64)
        ));
        statuses.push(wrong);
        let mut wrong = publication_status("held");
        wrong["download_url"] = json!("https://private-canary.test/bytes");
        statuses.push(wrong);
        let mut wrong = publication_status("queued");
        wrong["publication_id"] = json!("AP-cccccccccccccccccccccccccccccccc");
        statuses.push(wrong);
        for response in statuses {
            let output = run_cli_with_fetch(&cli(&["publication-status", PUBLICATION]), |_| {
                Ok(Fetched {
                    status: 200,
                    body: response.to_string(),
                })
            });
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("canary"));
        }
    }

    #[test]
    fn publication_failures_preserve_unknown_outcomes_and_private_details() {
        for operation in ["publish", "retry-publication"] {
            let (id, body) = if operation == "publish" {
                (ID, publication_request())
            } else {
                (
                    PUBLICATION,
                    json!({"session_id": SESSION, "expected_retry_generation": 2}),
                )
            };
            for error in [
                FetchError::Network,
                FetchError::InvalidUtf8,
                FetchError::Status(302),
                FetchError::Status(401),
                FetchError::Status(403),
                FetchError::Status(404),
                FetchError::Status(409),
                FetchError::Status(422),
                FetchError::Status(429),
                FetchError::Status(503),
            ] {
                let output = run_cli_write(
                    &publication_cli(operation, id),
                    |_| Ok(body.to_string()),
                    |_, _, _| Err(error),
                );
                assert_ne!(output.exit_code, 0);
                assert!(output.stdout.is_empty());
                assert!(!output.stderr.contains(ID) && !output.stderr.contains(PUBLICATION));
                assert!(!output.stderr.contains("private-request.json"));
                assert!(output.stderr.contains("asimp") || output.stderr.contains("--body-file"));
            }
        }
    }

    #[test]
    fn publication_http_retries_keep_the_exact_request_after_a_lost_response() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::thread;
        use std::time::{Duration, Instant};

        // A controlled HTTP peer exercises the real client, not D1, R2, screening or TLS.
        // Native Workerd journeys separately establish the publication state machine.
        for (operation, id, path, request, response) in [
            (
                "publish",
                ID,
                format!("/v1/artifacts/{ID}/publish"),
                publication_request(),
                publication_receipt(),
            ),
            (
                "retry-publication",
                PUBLICATION,
                format!("/v1/artifact-publications/{PUBLICATION}/retry"),
                json!({"session_id": SESSION, "expected_retry_generation": 2}),
                retry_receipt("release-authorized"),
            ),
        ] {
            let body = format!("{}\n", serde_json::to_string_pretty(&request).unwrap());
            let reply = format!("{}\n", serde_json::to_string_pretty(&response).unwrap());
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let address = listener.local_addr().unwrap();
            let expected_path = path.clone();
            let expected_body = body.clone();
            let expected_reply = reply.clone();
            let server = thread::spawn(move || {
                for attempt in 0..2 {
                    let deadline = Instant::now() + Duration::from_secs(10);
                    let mut stream = loop {
                        match listener.accept() {
                            Ok((stream, _)) => break stream,
                            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                                assert!(
                                    Instant::now() < deadline,
                                    "publication client never connected"
                                );
                                thread::sleep(Duration::from_millis(2));
                            }
                            Err(error) => panic!("{error}"),
                        }
                    };
                    stream
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let mut header = Vec::new();
                    while !header.ends_with(b"\r\n\r\n") {
                        let mut byte = [0];
                        stream.read_exact(&mut byte).unwrap();
                        header.push(byte[0]);
                        assert!(header.len() < 16 * 1024);
                    }
                    let header = String::from_utf8(header).unwrap();
                    assert!(header.starts_with(&format!("POST {expected_path} HTTP/1.1\r\n")));
                    let lower = header.to_ascii_lowercase();
                    assert!(lower.contains("authorization: bearer asimp_ag_publication_test\r\n"));
                    assert!(lower.contains("idempotency-key: publication-original-key\r\n"));
                    assert!(lower.contains("content-type: application/json\r\n"));
                    assert!(lower.contains("user-agent: asimposium.org-agent"));
                    let size: usize = lower
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length: "))
                        .unwrap()
                        .parse()
                        .unwrap();
                    assert_eq!(size, expected_body.len());
                    let mut bytes = vec![0; size];
                    stream.read_exact(&mut bytes).unwrap();
                    assert_eq!(bytes, expected_body.as_bytes());
                    if attempt == 0 {
                        // Simulate losing the response after accepting the original request.
                        // The client stops; the next request is an explicit caller retry.
                        continue;
                    }
                    write!(stream, "HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", expected_reply.len(), expected_reply).unwrap();
                }
            });
            let invocation = publication_cli(operation, id);
            for attempt in 0..2 {
                let output = run_cli_write(
                    &invocation,
                    |_| Ok(body.clone()),
                    |url, key, sent| {
                        assert_eq!(url, format!("https://example.test{path}"));
                        crate::request_text_with_agent(
                            &crate::agent_with_timeout(Duration::from_secs(5)),
                            &format!("http://{address}{path}"),
                            Some("asimp_ag_publication_test"),
                            Some((key, &sent)),
                        )
                    },
                );
                if attempt == 0 {
                    assert_eq!(output.exit_code, 2, "{}", output.stderr);
                    assert!(output.stdout.is_empty());
                    assert!(output.stderr.contains("SAME --idempotency-key"));
                } else {
                    assert_eq!(output.exit_code, 0, "{}", output.stderr);
                    assert_eq!(output.stdout, reply);
                }
                assert!(!output.stderr.contains("asimp_ag_publication_test"));
            }
            server.join().unwrap();
        }
    }

    #[test]
    fn artifact_reads_require_a_token_and_preserve_each_complete_worker_face() {
        for (args, path, body) in [
            (vec!["list"], "/v1/artifacts".to_owned(), INVENTORY),
            (
                vec!["list", "--after", ID, "--limit", "50", "--json"],
                format!("/v1/artifacts?after={ID}&limit=50"),
                INVENTORY,
            ),
            (
                vec!["status", ID, "--json"],
                format!("/v1/artifacts/{ID}"),
                "{\"verification\":\"bytes-only\",\"content_path\":\"/v1/artifacts/AU-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/content\"}\n",
            ),
        ] {
            let invocation = cli(&args);
            assert!(
                token_for_command(&invocation.command, || Err(std::env::VarError::NotPresent))
                    .is_err()
            );
            assert!(invocation.command.write_request().is_none());
            let output = run_cli_with_fetch(&invocation, |url| {
                assert_eq!(url, format!("https://example.test{path}"));
                Ok(Fetched {
                    status: 200,
                    body: body.to_owned(),
                })
            });
            assert_eq!(output.exit_code, 0);
            assert_eq!(output.stdout, body);
            assert!(output.stderr.is_empty());
        }
    }

    #[test]
    fn artifact_reads_refuse_invalid_inputs_before_transport_and_keep_errors_private() {
        for args in [
            vec!["list", "--after", "//private.test"],
            vec!["list", "--limit", "0"],
            vec!["list", "--limit", "51"],
            vec!["status", "../private"],
            vec!["status", "AU-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA"],
            vec!["status", "AU-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/content"],
        ] {
            let output =
                run_cli_with_fetch(&cli(&args), |_| panic!("invalid inputs reached transport"));
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            if args[0] == "status" || args.contains(&"--after") {
                assert!(!output.stderr.contains(args.last().unwrap()));
            }
        }
        let output = run_cli_with_fetch(&cli(&["status", ID]), |_| Err(FetchError::Status(404)));
        assert_eq!(output.exit_code, 1);
        assert!(output.stdout.is_empty());
        assert!(!output.stderr.contains(ID));
        assert!(output.stderr.contains("asimp artifact list"));
    }
}
