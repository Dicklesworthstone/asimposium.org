//! Preserve the Worker's bounded teaching refusals without turning arbitrary
//! error pages, credentials, or a returned private draft into terminal output.
//! The generated problem contract remains the only response schema.

use crate::{FetchError, protocol, read_capped_at, scrub, validate};
use serde_json::{Value, json};

const PROBLEM_SCHEMA: &str = include_str!("../../packages/contracts/generated/problem.schema.json");
pub(crate) const MAX_PROBLEM_BYTES: u64 = 64 * 1024;
const PROTOCOL_PROBLEM_BYTES: u64 = 16 * 1024;
const ERROR_PREFIX: &str = "https://asimposium.org/errors/";
const DETAILS_LABEL: &str = "Worker refusal details (validated response data):\n";

/// Only validated response fields and a numeric retry delay survive transport.
/// Debug deliberately excludes server prose and examples, even for a valid
/// response: logging an error must not accidentally log scientific content.
pub struct WorkerRefusal {
    status: u16,
    problem: Option<Value>,
    omitted_fields: Vec<&'static str>,
    retry_after_seconds: Option<u64>,
}

impl std::fmt::Debug for WorkerRefusal {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WorkerRefusal")
            .field("status", &self.status)
            .field(
                "code",
                &self
                    .problem
                    .as_ref()
                    .and_then(|value| value["code"].as_str()),
            )
            .field("retry_after_seconds", &self.retry_after_seconds)
            .finish_non_exhaustive()
    }
}

impl WorkerRefusal {
    pub(crate) fn status(&self) -> u16 {
        self.status
    }

    fn parse(
        status: u16,
        content_type: Option<&str>,
        retry_after: Option<&str>,
        raw: Option<&str>,
        forbidden_echoes: &[&str],
    ) -> Option<Self> {
        if !(400..600).contains(&status) {
            return None;
        }
        let mut retry_after_seconds = retry_delay(retry_after);
        let mut problem = None;
        let mut omitted_fields = Vec::new();

        // A 5xx may follow a committed write. Keep its existing ambiguous-write
        // recovery and never interpret its response body as an accepted refusal.
        if status < 500 && problem_content_type(content_type) {
            problem = raw.and_then(|body| checked_problem(status, body, forbidden_echoes));
            if let Some(value) = &mut problem {
                if let Some(delay) = value["retry_after_seconds"].as_u64() {
                    // Honor both advertised waits if a proxy/header disagrees
                    // with the body. This is advice, never an automatic retry.
                    retry_after_seconds =
                        Some(retry_after_seconds.map_or(delay, |header| header.max(delay)));
                }
                // This one teaching contract intentionally prefills the caller's
                // entire private note. Retain its repair/schema but never echo
                // that draft into an error diagnostic.
                if value["code"] == "LOOKS_LIKE_CLAIM"
                    && let Some(fields) = value.as_object_mut()
                {
                    fields.remove("example");
                    omitted_fields.push("example");
                }
            }
        }
        if problem.is_none() && retry_after_seconds.is_none() {
            return None;
        }
        Some(Self {
            status,
            problem,
            omitted_fields,
            retry_after_seconds,
        })
    }

    pub(crate) fn render_stderr(&self) -> String {
        // JSON quoting escapes terminal controls in every server-authored
        // string. Never interpolate a raw response header or prose field.
        let mut details = json!({"status": self.status});
        if let Some(problem) = &self.problem {
            details["problem"] = problem.clone();
        }
        if !self.omitted_fields.is_empty() {
            details["omitted_fields"] = json!(self.omitted_fields);
        }
        if let Some(delay) = self.retry_after_seconds {
            details["retry_after_seconds"] = json!(delay);
        }
        format!("{DETAILS_LABEL}{}\n", details)
    }
}

fn problem_content_type(value: Option<&str>) -> bool {
    value.is_some_and(|value| {
        value.split(';').next().is_some_and(|media_type| {
            media_type
                .trim()
                .eq_ignore_ascii_case("application/problem+json")
        })
    })
}

fn retry_delay(value: Option<&str>) -> Option<u64> {
    let value = value?.trim();
    if value.is_empty() || value.len() > 10 || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value
        .parse::<u64>()
        .ok()
        .filter(|delay| *delay <= u64::from(u32::MAX))
}

fn echoes_private_header(value: &Value, forbidden_echoes: &[&str]) -> bool {
    // Error examples never need authentication, cookie, replay or proof-of-
    // possession header values. Their labels can identify private bytes even
    // when a different credential is not a known P7 token shape.
    const PRIVATE_HEADERS: &[&str] = &[
        "authorization",
        "proxy-authorization",
        "cookie",
        "set-cookie",
        "idempotency-key",
        "signature",
        "signature-input",
    ];
    let matches = |text: &str| {
        forbidden_echoes
            .iter()
            .filter(|secret| !secret.is_empty())
            .any(|secret| text.contains(*secret))
    };
    match value {
        Value::String(text) => matches(text),
        Value::Array(items) => items
            .iter()
            .any(|item| echoes_private_header(item, forbidden_echoes)),
        Value::Object(fields) => fields.iter().any(|(key, item)| {
            PRIVATE_HEADERS
                .iter()
                .any(|header| key.eq_ignore_ascii_case(header))
                || matches(key)
                || echoes_private_header(item, forbidden_echoes)
        }),
        _ => false,
    }
}

fn checked_problem(status: u16, raw: &str, forbidden_echoes: &[&str]) -> Option<Value> {
    if raw.len() as u64 > MAX_PROBLEM_BYTES {
        return None;
    }
    let value: Value = serde_json::from_str(raw).ok()?;
    // The type/code refinement is not representable in the generated JSON
    // Schema. Check it explicitly, and bind the claimed status to HTTP.
    let code = value.get("code")?.as_str()?;
    if value.get("status")?.as_u64()? != u64::from(status)
        || value.get("type")?.as_str()? != format!("{ERROR_PREFIX}{code}")
    {
        return None;
    }
    let canonical = value.to_string();
    // Scan decoded JSON too, so escaped credential bytes cannot evade the
    // shared P7 scanner or an exact match for the request's private headers.
    if forbidden_echoes
        .iter()
        .filter(|secret| !secret.is_empty())
        .any(|secret| canonical.contains(*secret))
        || echoes_private_header(&value, forbidden_echoes)
        || scrub::has_credential_shape(&canonical)
        || !scrub::scan_field_for_credentials("problem", &canonical).is_empty()
    {
        return None;
    }
    let checked = validate::validate_document(
        "problem",
        PROBLEM_SCHEMA,
        Some("problem_document"),
        raw,
        false,
    )
    .ok()?;
    checked.valid.then_some(value)
}

/// Version negotiation also carries server-authored text. Preserve its typed
/// upgrade guidance while preventing this earlier error path from echoing the
/// bearer or replay key before the ordinary problem-body guard can run.
fn guarded_protocol_mismatch(
    mut mismatch: protocol::ProtocolMismatch,
    token: Option<&str>,
    write_key: Option<&str>,
) -> FetchError {
    let private_headers = [token.unwrap_or(""), write_key.unwrap_or("")];
    let safe_version = |value: &str| {
        !private_headers
            .iter()
            .filter(|secret| !secret.is_empty())
            .any(|secret| value.contains(*secret))
            && !scrub::has_credential_shape(value)
    };
    if mismatch
        .server_version
        .as_deref()
        .is_some_and(|value| !safe_version(value))
    {
        mismatch.server_version = Some("<redacted>".to_owned());
    }
    mismatch
        .supported_by_server
        .retain(|version| safe_version(version));
    FetchError::ProtocolMismatch(mismatch)
}

/// Common HTTP transport boundary. Reads retain their existing body-free
/// failures. Explicit writes can carry a validated teaching problem; redirects
/// are still refused and neither this function nor the renderer retries.
pub(crate) fn http_error(
    response: ureq::Response,
    requested_protocol: &str,
    token: Option<&str>,
    write_key: Option<&str>,
) -> FetchError {
    let status = response.status();
    let content_type = response.header("content-type").map(str::to_owned);
    let retry_after = response.header("retry-after").map(str::to_owned);
    if write_key.is_some()
        && (400..500).contains(&status)
        && problem_content_type(content_type.as_deref())
        && let Err(mismatch) = protocol::inspect_success_headers(
            requested_protocol,
            response.header(protocol::PROTOCOL_VERSION_HEADER),
            None,
            None,
            None,
        )
    {
        return guarded_protocol_mismatch(mismatch, token, write_key);
    }
    let inspect_body = status == 400
        || (write_key.is_some()
            && (400..500).contains(&status)
            && problem_content_type(content_type.as_deref()));
    let raw = if inspect_body {
        read_capped_at(
            response.into_reader(),
            if write_key.is_some() {
                MAX_PROBLEM_BYTES
            } else {
                PROTOCOL_PROBLEM_BYTES
            },
        )
        .ok()
    } else {
        None
    };

    // Preserve the existing version-negotiation path, including its safe
    // narrow parser for older servers' small unsupported-version response.
    if let Some(mismatch) =
        protocol::parse_unsupported_version_problem(requested_protocol, status, raw.as_deref())
    {
        return guarded_protocol_mismatch(mismatch, token, write_key);
    }
    if let Some(key) = write_key
        && let Some(refusal) = WorkerRefusal::parse(
            status,
            content_type.as_deref(),
            retry_after.as_deref(),
            raw.as_deref(),
            &[token.unwrap_or(""), key],
        )
    {
        return FetchError::Refusal(refusal);
    }
    FetchError::Status(status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Cli, Fetched, agent_with_timeout, request_text_with_agent, run_cli_write};
    use clap::Parser;
    use std::{
        io::{Read, Write},
        net::{TcpListener, TcpStream},
        thread,
        time::Duration,
    };

    const MISSING_FALSIFIER: &str =
        include_str!("../../packages/contracts/test/fixtures/valid/problem-missing-falsifier.json");
    const STALE_STATEMENT: &str = include_str!(
        "../../packages/contracts/test/fixtures/valid/problem-statement-revised-since.json"
    );
    const RATE_LIMITED: &str = include_str!(
        "../../packages/contracts/test/fixtures/valid/problem-promotion-rate-limited.json"
    );
    const LOOKS_LIKE_CLAIM: &str =
        include_str!("../../packages/contracts/test/fixtures/valid/problem-looks-like-claim.json");
    const MEDIA_TYPE: &str = "application/problem+json; charset=utf-8";

    fn parsed(status: u16, raw: &str) -> Option<WorkerRefusal> {
        WorkerRefusal::parse(status, Some(MEDIA_TYPE), None, Some(raw), &[])
    }

    fn details(refusal: &WorkerRefusal) -> Value {
        serde_json::from_str(
            refusal
                .render_stderr()
                .strip_prefix(DETAILS_LABEL)
                .expect("labeled response details"),
        )
        .expect("complete JSON diagnostics")
    }

    #[test]
    fn teaching_problem_keeps_shared_contract_fields_and_reconciliation_pins() {
        for raw in [MISSING_FALSIFIER, STALE_STATEMENT, RATE_LIMITED] {
            let original: Value = serde_json::from_str(raw).unwrap();
            let status = u16::try_from(original["status"].as_u64().unwrap()).unwrap();
            let refusal = parsed(status, raw).expect("published problem fixture");
            assert_eq!(details(&refusal)["problem"], original);
            assert_eq!(refusal.status(), status);
        }
        let mut fields: Value = serde_json::from_str(MISSING_FALSIFIER).unwrap();
        fields["head_version"] = json!(3);
        let refusal = parsed(422, &fields.to_string()).unwrap();
        assert_eq!(details(&refusal)["problem"]["head_version"], 3);
    }

    #[test]
    fn teaching_problem_rejects_mislabelled_inconsistent_or_unknown_contracts() {
        for media_type in [
            None,
            Some("application/json"),
            Some("text/html"),
            Some("text/plain"),
        ] {
            assert!(
                WorkerRefusal::parse(422, media_type, None, Some(MISSING_FALSIFIER), &[]).is_none()
            );
        }
        assert!(
            WorkerRefusal::parse(
                422,
                Some("APPLICATION/PROBLEM+JSON; charset=UTF-8"),
                None,
                Some(MISSING_FALSIFIER),
                &[],
            )
            .is_some()
        );
        assert!(parsed(409, MISSING_FALSIFIER).is_none());
        for (field, value) in [
            (
                "type",
                json!("https://asimposium.org/errors/SCHEMA_INVALID"),
            ),
            ("status", json!(200)),
            ("code", json!("PRIVATE_UNKNOWN_CODE")),
            ("cookie", json!("private-cookie-canary")),
            ("rule", json!("invented-rule")),
        ] {
            let mut body: Value = serde_json::from_str(MISSING_FALSIFIER).unwrap();
            body[field] = value;
            assert!(
                parsed(422, &body.to_string()).is_none(),
                "accepted invalid {field}"
            );
        }
        let mut body: Value = serde_json::from_str(MISSING_FALSIFIER).unwrap();
        body.as_object_mut().unwrap().remove("example");
        assert!(parsed(422, &body.to_string()).is_none());
        for raw in [
            "",
            "<html>private-error-canary</html>",
            "{\"code\":",
            "[]",
            "null",
        ] {
            assert!(parsed(422, raw).is_none());
        }
        let mut oversized: Value = serde_json::from_str(MISSING_FALSIFIER).unwrap();
        oversized["example"]["large"] = json!("x".repeat(MAX_PROBLEM_BYTES as usize));
        assert!(parsed(422, &oversized.to_string()).is_none());
    }

    #[test]
    fn teaching_problem_suppresses_credentials_and_decoded_request_header_echoes() {
        for secret in [
            "asimp_ag_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
            "-----BEGIN PRIVATE KEY-----",
        ] {
            let mut body: Value = serde_json::from_str(MISSING_FALSIFIER).unwrap();
            body["example"]["note"] = json!(secret);
            assert!(parsed(422, &body.to_string()).is_none());
        }
        let mut body: Value = serde_json::from_str(MISSING_FALSIFIER).unwrap();
        body["example"]["authorization"] = json!("Bearer private-access-canary");
        assert!(parsed(422, &body.to_string()).is_none());
        for header in [
            "Authorization",
            "proxy-authorization",
            "cookie",
            "Set-Cookie",
            "idempotency-key",
            "signature",
            "signature-input",
        ] {
            let mut body: Value = serde_json::from_str(MISSING_FALSIFIER).unwrap();
            body["example"]["headers"] = json!({header: "private-header-canary"});
            assert!(
                parsed(422, &body.to_string()).is_none(),
                "accepted private {header} header"
            );
        }

        for secret in [
            "active-bearer-canary",
            "private-replay-key",
            "private\"replay\\key",
        ] {
            let mut body: Value = serde_json::from_str(MISSING_FALSIFIER).unwrap();
            body["example"]["note"] = json!(secret);
            let raw = body
                .to_string()
                .replace(secret, &secret.replace('a', r"\u0061"));
            assert!(
                WorkerRefusal::parse(422, Some(MEDIA_TYPE), None, Some(&raw), &[secret],).is_none()
            );
        }
        let mut body: Value = serde_json::from_str(MISSING_FALSIFIER).unwrap();
        body["example"]["note"] = json!("server-content-canary");
        let refusal = parsed(422, &body.to_string()).unwrap();
        assert!(!format!("{refusal:?}").contains("server-content-canary"));
    }

    #[test]
    fn teaching_problem_omits_returned_private_draft_but_keeps_its_repair() {
        let mut body: Value = serde_json::from_str(LOOKS_LIKE_CLAIM).unwrap();
        body["example"]["body_md"] = json!("private-draft-canary");
        let refusal = parsed(422, &body.to_string()).unwrap();
        let rendered = refusal.render_stderr();
        let result = details(&refusal);
        assert_eq!(result["problem"]["code"], "LOOKS_LIKE_CLAIM");
        assert_eq!(result["problem"]["fix_hint"], body["fix_hint"]);
        assert_eq!(result["problem"]["schema"], body["schema"]);
        assert!(result["problem"].get("example").is_none());
        assert_eq!(result["omitted_fields"], json!(["example"]));
        assert!(!rendered.contains("private-draft-canary"));
        assert!(!format!("{refusal:?}").contains("private-draft-canary"));
    }

    #[test]
    fn teaching_problem_keeps_retry_delay_without_echoing_other_header_values() {
        let refusal =
            WorkerRefusal::parse(429, Some(MEDIA_TYPE), Some("3600"), Some(RATE_LIMITED), &[])
                .unwrap();
        assert_eq!(details(&refusal)["retry_after_seconds"], 3600);
        assert_eq!(details(&refusal)["problem"]["retry_after_seconds"], 1800);
        let body_wait =
            WorkerRefusal::parse(429, Some(MEDIA_TYPE), Some("5"), Some(RATE_LIMITED), &[])
                .unwrap();
        assert_eq!(details(&body_wait)["retry_after_seconds"], 1800);

        for header in [
            "",
            "-1",
            "1.5",
            "4294967296",
            "private-header-canary",
            "5\r\nCookie: canary",
        ] {
            assert!(
                WorkerRefusal::parse(
                    503,
                    Some("text/html"),
                    Some(header),
                    Some("private-error-canary"),
                    &[],
                )
                .is_none()
            );
        }
        let outage = WorkerRefusal::parse(
            503,
            Some(MEDIA_TYPE),
            Some("5"),
            Some(MISSING_FALSIFIER),
            &[],
        )
        .unwrap();
        assert_eq!(
            details(&outage),
            json!({"status":503, "retry_after_seconds":5})
        );
        assert!(parsed(503, MISSING_FALSIFIER).is_none());
        assert!(
            WorkerRefusal::parse(
                307,
                Some(MEDIA_TYPE),
                Some("5"),
                Some(MISSING_FALSIFIER),
                &[],
            )
            .is_none()
        );
    }

    fn read_request(stream: &mut TcpStream) -> (String, String) {
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut bytes = Vec::new();
        while !bytes.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            stream.read_exact(&mut byte).unwrap();
            bytes.push(byte[0]);
            assert!(bytes.len() < 16 * 1024);
        }
        let headers = String::from_utf8(bytes).unwrap().to_ascii_lowercase();
        let length: usize = headers
            .lines()
            .find_map(|line| line.strip_prefix("content-length: "))
            .unwrap_or("0")
            .parse()
            .unwrap();
        assert!(length <= 4096);
        let mut body = vec![0; length];
        stream.read_exact(&mut body).unwrap();
        let key = headers
            .lines()
            .find_map(|line| line.strip_prefix("idempotency-key: "))
            .unwrap_or("")
            .to_owned();
        (key, String::from_utf8(body).unwrap())
    }

    fn http_response(status: u16, content_type: &str, headers: &str, body: &[u8]) -> Vec<u8> {
        let mut response = format!(
            "HTTP/1.1 {status} Test\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n",
            body.len(),
        ).into_bytes();
        response.extend_from_slice(body);
        response
    }

    fn once(response: Vec<u8>, write: bool) -> Result<Fetched, FetchError> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = read_request(&mut stream);
            // A capped reader may close as soon as it has enough bytes to
            // reject a large body. That expected disconnect is not a test error.
            let _ = stream.write_all(&response);
            drop(stream);
            listener
        });
        let result = request_text_with_agent(
            &agent_with_timeout(Duration::from_secs(3)),
            &format!("http://{address}/v1/sessions/S-1/promote"),
            Some("active-bearer-canary"),
            write.then_some(("1-private-replay-key", "{}")),
        );
        let listener = server.join().unwrap();
        listener.set_nonblocking(true).unwrap();
        assert!(
            matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
            "a refusal caused an automatic retry or redirect"
        );
        result
    }

    #[test]
    fn teaching_problem_real_http_transport_preserves_repair_and_leaves_reads_opaque() {
        let response = http_response(
            422,
            MEDIA_TYPE,
            "Set-Cookie: private-cookie-canary\r\nX-Private: private-header-canary\r\n",
            MISSING_FALSIFIER.as_bytes(),
        );
        let error = once(response.clone(), true).unwrap_err();
        let FetchError::Refusal(refusal) = error else {
            panic!("teaching refusal was discarded")
        };
        assert_eq!(details(&refusal)["problem"]["code"], "MISSING_FALSIFIER");
        assert!(!refusal.render_stderr().contains("canary"));
        assert!(matches!(
            once(response, false),
            Err(FetchError::Status(422))
        ));
    }

    #[test]
    fn teaching_problem_real_http_transport_rejects_untrusted_partial_or_large_bodies() {
        let mut partial = http_response(422, MEDIA_TYPE, "", MISSING_FALSIFIER.as_bytes());
        partial.truncate(partial.len() - 20);
        for response in [
            http_response(422, "text/html", "", b"<html>private-error-canary</html>"),
            http_response(422, MEDIA_TYPE, "", b"\xff"),
            http_response(422, MEDIA_TYPE, "", b"{\"code\":\"private-error-canary\"}"),
            http_response(
                422,
                MEDIA_TYPE,
                "",
                &vec![b'x'; MAX_PROBLEM_BYTES as usize + 1],
            ),
            partial,
            http_response(
                307,
                MEDIA_TYPE,
                "Location: https://other.invalid/secret\r\n",
                MISSING_FALSIFIER.as_bytes(),
            ),
        ] {
            let error = once(response, true).unwrap_err();
            assert!(matches!(error, FetchError::Status(422 | 307)));
            assert!(!format!("{error:?}").contains("canary"));
        }
        let error = once(
            http_response(
                422,
                MEDIA_TYPE,
                "asimp-protocol-version: 2.0.0\r\n",
                MISSING_FALSIFIER.as_bytes(),
            ),
            true,
        )
        .unwrap_err();
        assert!(matches!(error, FetchError::ProtocolMismatch(_)));

        // These strings pass the protocol parser's numeric-leading version
        // grammar. They are nevertheless this request's private replay key,
        // including after JSON Unicode decoding, and must never be rendered
        // or retained in a Debug representation of the mismatch.
        let private_key = "1-private-replay-key";
        let encoded_key = private_key.replace('i', r"\u0069");
        let unsupported = format!(
            "{{\"code\":\"UNSUPPORTED_PROTOCOL_VERSION\",\"supported_versions\":[\"{encoded_key}\",\"0.3.0\"]}}",
        );
        for (response, header_case) in [
            (
                http_response(
                    422,
                    MEDIA_TYPE,
                    "asimp-protocol-version: 1-private-replay-key\r\n",
                    MISSING_FALSIFIER.as_bytes(),
                ),
                true,
            ),
            (
                http_response(400, MEDIA_TYPE, "", unsupported.as_bytes()),
                false,
            ),
        ] {
            let error = once(response, true).unwrap_err();
            let FetchError::ProtocolMismatch(mismatch) = error else {
                panic!("private version text changed the mismatch classification");
            };
            assert!(!format!("{mismatch:?}").contains(private_key));
            let diagnostic = mismatch.render_stderr();
            assert!(!diagnostic.contains(private_key));
            assert!(!diagnostic.contains(&encoded_key));
            assert!(diagnostic.contains("Upgrade asimp"));
            assert!(diagnostic.contains("0.2.0-draft"));
            if header_case {
                assert_eq!(mismatch.server_version.as_deref(), Some("<redacted>"));
            } else {
                assert_eq!(mismatch.supported_by_server, vec!["0.3.0"]);
                assert!(diagnostic.contains("0.3.0"));
            }
        }
    }

    fn promote_cli(key: &str, json: bool) -> Cli {
        let mut args = vec![
            "asimp",
            "--origin",
            "https://example.test",
            "promote",
            "S-1",
            "--file",
            "private-input.json",
            "--idempotency-key",
            key,
        ];
        if json {
            args.push("--json");
        }
        Cli::try_parse_from(args).unwrap()
    }

    #[test]
    fn teaching_problem_real_http_repair_loop_uses_the_falsifier_and_a_new_explicit_key() {
        for json_output in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let server = thread::spawn(move || {
                let mut requests = Vec::new();
                for (status, content_type, body) in [
                    (422, MEDIA_TYPE, MISSING_FALSIFIER),
                    (201, "application/json", "{\"event_id\":\"EV-repaired\"}\n"),
                ] {
                    let (mut stream, _) = listener.accept().unwrap();
                    requests.push(read_request(&mut stream));
                    stream
                        .write_all(&http_response(status, content_type, "", body.as_bytes()))
                        .unwrap();
                }
                (requests, listener)
            });
            let send = |url: &str, key: &str, body: String| {
                assert_eq!(url, "https://example.test/v1/sessions/S-1/promote");
                request_text_with_agent(
                    &agent_with_timeout(Duration::from_secs(3)),
                    &format!("http://{address}/v1/sessions/S-1/promote"),
                    Some("active-bearer-canary"),
                    Some((key, &body)),
                )
            };
            let draft = json!({"workshop_id":"W-1", "kind":"conjecture", "statement":"Every tested orbit has even length."});
            let first = run_cli_write(
                &promote_cli("before-repair", json_output),
                |_| Ok(draft.to_string()),
                send,
            );
            assert_eq!(first.exit_code, 1);
            assert!(first.stdout.is_empty());
            assert!(first.stderr.contains("MISSING_FALSIFIER"));
            assert!(first.stderr.contains("Add 'falsifier'"));
            assert!(
                first
                    .stderr
                    .contains("Use a NEW key only after deliberately changing")
            );
            let response_details: Value =
                serde_json::from_str(first.stderr.split_once(DETAILS_LABEL).unwrap().1).unwrap();
            assert_eq!(response_details["problem"]["rule"], "P3");
            assert!(
                response_details["problem"]["example"]
                    .get("falsifier")
                    .is_some()
            );

            let mut repaired = draft.clone();
            repaired["falsifier"] = json!("An observed orbit with odd length.");
            let second = run_cli_write(
                &promote_cli("after-repair", json_output),
                |_| Ok(repaired.to_string()),
                send,
            );
            assert_eq!(second.exit_code, 0);
            assert_eq!(second.stdout, "{\"event_id\":\"EV-repaired\"}\n");
            assert!(second.stderr.is_empty());
            let (requests, listener) = server.join().unwrap();
            assert_eq!(requests.len(), 2);
            assert_eq!(requests[0].0, "before-repair");
            assert_eq!(requests[1].0, "after-repair");
            assert_eq!(
                serde_json::from_str::<Value>(&requests[0].1).unwrap(),
                draft
            );
            assert_eq!(
                serde_json::from_str::<Value>(&requests[1].1).unwrap(),
                repaired
            );
            listener.set_nonblocking(true).unwrap();
            assert!(
                matches!(listener.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock)
            );
        }
    }

    #[test]
    fn teaching_problem_retains_ambiguous_write_recovery_and_empty_stdout() {
        for status in [429, 503] {
            let refusal = WorkerRefusal::parse(
                status,
                Some(MEDIA_TYPE),
                Some("5"),
                if status == 429 {
                    Some(RATE_LIMITED)
                } else {
                    None
                },
                &[],
            )
            .unwrap();
            let output = run_cli_write(
                &promote_cli("private-replay-key", true),
                |_| Ok("{}".to_owned()),
                |_, _, _| Err(FetchError::Refusal(refusal)),
            );
            assert_eq!(output.exit_code, 1);
            assert!(output.stdout.is_empty());
            assert!(output.stderr.contains("SAME --idempotency-key"));
            assert!(!output.stderr.contains("private-replay-key"));
            assert!(output.stderr.contains("retry_after_seconds"));
        }
    }
}
