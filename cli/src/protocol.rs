//! Protocol-version negotiation and deprecation-header handling (W6.6 / W11.2,
//! `asimposiumorg-l3b`).
//!
//! Mirrors the Worker middleware in `apps/wire/src/app.ts` and the version
//! constants in `apps/wire/src/discovery/discovery.ts`:
//! - Every outbound request carries `asimp-protocol-version`.
//! - If the Worker replies with an unsupported/future protocol version or
//!   `400 UNSUPPORTED_PROTOCOL_VERSION`, `asimp` refuses the mismatch with a
//!   concrete upgrade/version hint and never prints incompatible response bytes
//!   to stdout.
//! - If the Worker replies with `Deprecation` or `Sunset` headers (for example
//!   when speaking `0.1.0`), `asimp` surfaces a single clean warning line on
//!   stderr while leaving stdout verbatim.

use serde_json::Value;

#[derive(Debug, clap::Subcommand)]
pub enum ProtocolCommand {
    /// Acknowledge only the reviewed protocol_digest in a JSON file.
    /// The Worker records acknowledgments per digest, not per Idempotency-Key.
    Ack {
        #[command(flatten)]
        request: crate::LedgerWriteArgs,
    },
}

const ENROLLMENT_SCHEMA: &str =
    include_str!("../../packages/contracts/generated/enrollment.schema.json");
pub(crate) const ACK_RECOVERY: &str = "Acknowledgment may already have succeeded. Read asimp hello --json on the same origin to inspect protocol_acknowledged and the current digest. Retry only the same reviewed digest; a different digest requires reading that protocol first. The Worker records acknowledgments per digest, not per Idempotency-Key.\n";

fn ack_document(slice: &str, body: &str) -> Result<Value, &'static str> {
    let checked = crate::validate::validate_document(
        "enrollment",
        ENROLLMENT_SCHEMA,
        Some(slice),
        body,
        false,
    )
    .map_err(|_| "Protocol acknowledgment requires valid JSON and its bundled contract.")?;
    if !checked.valid {
        return Err("Protocol acknowledgment does not match the bundled enrollment contract.");
    }
    serde_json::from_str(body).map_err(|_| "Protocol acknowledgment requires valid UTF-8 JSON.")
}

pub(crate) fn validate_ack_request(body: &str) -> Result<String, &'static str> {
    let request = ack_document("protocol_ack_request", body)?;
    request["protocol_digest"]
        .as_str()
        .map(str::to_owned)
        .ok_or("The protocol acknowledgment request has no digest.")
}

pub(crate) fn validate_ack_response(
    response: &crate::Fetched,
    digest: &str,
) -> Result<(), &'static str> {
    if response.status != 200 {
        return Err("The Worker did not return a completed protocol acknowledgment.");
    }
    let acknowledgment = ack_document("protocol_ack_response", &response.body)?;
    if acknowledgment["protocol_digest"].as_str() != Some(digest) {
        return Err("The Worker acknowledged a different protocol digest.");
    }
    Ok(())
}

pub(crate) fn ack_error_hint(status: u16) -> &'static str {
    match status {
        401 | 403 => {
            "Check your active sponsor-approved Fellow credential with asimp hello on the same origin.\n"
        }
        400 | 413 | 422 => {
            "Supply a JSON file containing only protocol_digest, following /schemas/enrollment.v1/protocol_ack_request.json. Read the current protocol before acknowledging it.\n"
        }
        409 => {
            "Read asimp hello --json and /protocol.md on the same origin. Acknowledge its current digest only after reviewing that protocol; the CLI never substitutes a new digest automatically.\n"
        }
        404 => "Check asimp capabilities on the same origin for POST /v1/protocol/ack.\n",
        300..=399 => {
            "Redirect refused. Verify the intended Worker origin explicitly before retrying the same reviewed digest.\n"
        }
        _ => ACK_RECOVERY,
    }
}

/// Current default protocol version matching `DISCOVERY_VERSION` in `apps/wire`.
pub const DEFAULT_PROTOCOL_VERSION: &str = "0.2.0-draft";

/// Protocol versions this build of `asimp` understands safely, matching
/// `SUPPORTED_PROTOCOL_VERSIONS` in `apps/wire/src/discovery/discovery.ts`,
/// which `/capabilities` publishes as `supported_protocol_versions`. The Wire
/// capabilities census test fails if the two lists diverge.
pub const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["0.2.0-draft", "0.1.0"];

/// Wire header name used by Stoa (`apps/wire/src/app.ts`).
pub const PROTOCOL_VERSION_HEADER: &str = "asimp-protocol-version";

/// Safe token shape for protocol versions so hostile headers are never echoed verbatim.
fn is_safe_version_token(value: &str) -> bool {
    let b = value.as_bytes();
    !b.is_empty()
        && b.len() <= 32
        && b[0].is_ascii_digit()
        && b.iter()
            .all(|&c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-'))
}

fn is_safe_header_snippet(value: &str, max_len: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_len
        && value
            .bytes()
            .all(|b| (0x20..=0x7e).contains(&b) && b != b'<' && b != b'>')
}

/// Precedence: explicit `--protocol-version` flag > `ASIMP_PROTOCOL_VERSION` env > default.
pub fn resolve_protocol_version(explicit: Option<&String>) -> Result<String, String> {
    let candidate = match explicit {
        Some(value) => value.clone(),
        None => match std::env::var("ASIMP_PROTOCOL_VERSION") {
            Ok(value) => value,
            Err(std::env::VarError::NotPresent) => DEFAULT_PROTOCOL_VERSION.to_owned(),
            Err(std::env::VarError::NotUnicode(_)) => {
                return Err("ASIMP_PROTOCOL_VERSION must be valid UTF-8.".to_owned());
            }
        },
    };
    validate_client_protocol_version(&candidate).map(str::to_owned)
}

pub fn validate_client_protocol_version(version: &str) -> Result<&str, String> {
    if !is_safe_version_token(version) {
        return Err(format!(
            "Protocol version must be a semantic version token (supported by this build: {}).",
            SUPPORTED_PROTOCOL_VERSIONS.join(", ")
        ));
    }
    if !SUPPORTED_PROTOCOL_VERSIONS.contains(&version) {
        return Err(format!(
            "Protocol version '{version}' is not supported by this asimp build. Supported versions: {}. Upgrade asimp or omit --protocol-version to use '{DEFAULT_PROTOCOL_VERSION}'.",
            SUPPORTED_PROTOCOL_VERSIONS.join(", ")
        ));
    }
    Ok(version)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProtocolMismatch {
    pub requested: String,
    pub server_version: Option<String>,
    pub supported_by_server: Vec<String>,
}

impl ProtocolMismatch {
    pub fn render_stderr(&self) -> String {
        let mut message = match &self.server_version {
            Some(server) => format!(
                "asimp: incompatible protocol version '{server}' returned by server (client supports: {}).\n",
                SUPPORTED_PROTOCOL_VERSIONS.join(", ")
            ),
            None => format!(
                "asimp: server rejected protocol version '{}' as unsupported.\n",
                self.requested
            ),
        };
        if !self.supported_by_server.is_empty() {
            message.push_str(&format!(
                "Server advertises supported versions: {}.\n",
                self.supported_by_server.join(", ")
            ));
        }
        message.push_str(&format!(
            "Upgrade asimp, or check `asimp capabilities --json` on the same origin; this build supports {}.\n",
            SUPPORTED_PROTOCOL_VERSIONS.join(", ")
        ));
        message
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeprecationNotice {
    pub protocol_version: Option<String>,
    pub deprecation: Option<String>,
    pub sunset: Option<String>,
    pub sunset_link: Option<String>,
}

impl DeprecationNotice {
    pub fn render_stderr(&self) -> String {
        let version = self
            .protocol_version
            .as_deref()
            .unwrap_or("negotiated protocol");
        let mut details = Vec::new();
        if let Some(dep) = &self.deprecation {
            details.push(format!("deprecation: {dep}"));
        }
        if let Some(sunset) = &self.sunset {
            details.push(format!("sunset: {sunset}"));
        }
        let detail_suffix = if details.is_empty() {
            String::new()
        } else {
            format!(" ({})", details.join(", "))
        };
        let link_suffix = match &self.sunset_link {
            Some(url) => format!(" See {url}."),
            None => String::new(),
        };
        format!(
            "asimp: notice: protocol version {version} is deprecated{detail_suffix}; switch to --protocol-version {DEFAULT_PROTOCOL_VERSION} or omit the flag.{link_suffix}\n"
        )
    }
}

/// Extract a safe `https://...` URL from an RFC 8288 `Link` header entry carrying `rel="sunset"`.
fn extract_sunset_link(link_header: &str) -> Option<String> {
    for part in link_header.split(',') {
        let trimmed = part.trim();
        if !trimmed.contains("rel=\"sunset\"") && !trimmed.contains("rel=sunset") {
            continue;
        }
        let rest = trimmed.strip_prefix('<')?;
        let (url, _) = rest.split_once('>')?;
        if url.starts_with("https://")
            && url.len() <= 200
            && url.bytes().all(|b| (0x21..=0x7e).contains(&b))
        {
            return Some(url.to_owned());
        }
    }
    None
}

/// Inspect response protocol headers on a successful (2xx / 304) HTTP response.
/// Refuses incompatible server protocol versions so stale clients never misparse
/// breaking wire changes; surfaces Deprecation/Sunset headers cleanly.
pub fn inspect_success_headers(
    requested: &str,
    server_version: Option<&str>,
    deprecation: Option<&str>,
    sunset: Option<&str>,
    link: Option<&str>,
) -> Result<Option<DeprecationNotice>, ProtocolMismatch> {
    let trimmed_server = server_version.map(str::trim).filter(|v| !v.is_empty());
    if let Some(version) = trimmed_server
        && !SUPPORTED_PROTOCOL_VERSIONS.contains(&version)
    {
        return Err(ProtocolMismatch {
            requested: requested.to_owned(),
            server_version: Some(if is_safe_version_token(version) {
                version.to_owned()
            } else {
                "<unrecognized>".to_owned()
            }),
            supported_by_server: Vec::new(),
        });
    }

    let clean_dep = deprecation
        .map(str::trim)
        .filter(|v| is_safe_header_snippet(v, 64))
        .map(str::to_owned);
    let clean_sunset = sunset
        .map(str::trim)
        .filter(|v| is_safe_header_snippet(v, 64))
        .map(str::to_owned);
    let clean_link = link.and_then(extract_sunset_link);

    if clean_dep.is_some() || clean_sunset.is_some() {
        return Ok(Some(DeprecationNotice {
            protocol_version: trimmed_server
                .filter(|v| is_safe_version_token(v))
                .map(str::to_owned),
            deprecation: clean_dep,
            sunset: clean_sunset,
            sunset_link: clean_link,
        }));
    }
    Ok(None)
}

/// Inspect a `400` error response body (bounded) to see whether the Worker
/// rejected our `asimp-protocol-version` header (`UNSUPPORTED_PROTOCOL_VERSION`).
/// Only sanitized version tokens are retained; untrusted error prose is never echoed.
pub fn parse_unsupported_version_problem(
    requested: &str,
    status: u16,
    body: Option<&str>,
) -> Option<ProtocolMismatch> {
    if status != 400 {
        return None;
    }
    let parsed: Value = serde_json::from_str(body?).ok()?;
    if parsed.get("code").and_then(Value::as_str) != Some("UNSUPPORTED_PROTOCOL_VERSION") {
        return None;
    }
    let supported_by_server = parsed
        .get("supported_versions")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .filter(|v| is_safe_version_token(v))
                .take(8)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Some(ProtocolMismatch {
        requested: if is_safe_version_token(requested) {
            requested.to_owned()
        } else {
            "<requested>".to_owned()
        },
        server_version: None,
        supported_by_server,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::{Cli, FetchError, Fetched, run_cli_write};
    use clap::Parser;

    fn acknowledgment_cli() -> Cli {
        Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://example.test",
            "protocol",
            "ack",
            "--file",
            "private-ack-canary.json",
            "--idempotency-key",
            "retained-key-canary",
            "--json",
        ])
        .unwrap()
    }

    fn acknowledgment_body() -> String {
        format!("{{\n  \"protocol_digest\": \"{}\"\n}}\n", "a".repeat(64))
    }

    fn acknowledgment_receipt(digest: &str) -> String {
        format!(
            "{}\n",
            serde_json::to_string_pretty(&serde_json::json!({
                "acknowledged": true,
                "fellow_id": "fellow-recovery",
                "protocol_digest": digest,
                "acknowledged_at": "2026-12-03T10:00:00.000Z",
            }))
            .unwrap()
        )
    }

    #[test]
    fn explicit_ack_preserves_the_reviewed_digest_and_complete_worker_receipt() {
        let parsed = acknowledgment_cli();
        assert!(parsed.command.requires_token());
        let body = acknowledgment_body();
        let receipt = acknowledgment_receipt(&"a".repeat(64));
        for _ in 0..2 {
            let output = run_cli_write(
                &parsed,
                |path| {
                    assert_eq!(path, std::path::Path::new("private-ack-canary.json"));
                    Ok(body.clone())
                },
                |url, key, sent| {
                    assert_eq!(url, "https://example.test/v1/protocol/ack");
                    assert_eq!(key, "retained-key-canary");
                    assert_eq!(
                        sent, body,
                        "the supplied JSON is never replaced by a fetched digest"
                    );
                    Ok(Fetched {
                        status: 200,
                        body: receipt.clone(),
                    })
                },
            );
            assert_eq!(output.exit_code, 0, "{}", output.stderr);
            assert_eq!(output.stdout, receipt);
            assert!(output.stderr.is_empty());
        }
    }

    #[test]
    fn ack_requires_an_explicit_contract_valid_body_before_transport() {
        for body in [
            "{}".to_owned(),
            "private-malformed-canary".to_owned(),
            r#"{"protocol_digest":""}"#.to_owned(),
            r#"{"protocol_digest":1}"#.to_owned(),
            r#"{"protocol_digest":"digest-canary","protocol_version":"0.2.0-draft"}"#.to_owned(),
            format!(r#"{{"protocol_digest":"{}"}}"#, "d".repeat(129)),
        ] {
            let output = run_cli_write(
                &acknowledgment_cli(),
                |_| Ok(body),
                |_, _, _| panic!("invalid acknowledgment reached transport"),
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("canary"));
        }
        for args in [
            vec!["asimp", "protocol", "ack"],
            vec!["asimp", "protocol", "ack", "--file", "ack.json"],
            vec!["asimp", "protocol", "ack", "--idempotency-key", "key"],
        ] {
            assert!(Cli::try_parse_from(args).is_err());
        }
    }

    #[test]
    fn ack_never_reports_success_for_another_digest_or_incomplete_receipt() {
        for (status, receipt) in [
            (200, acknowledgment_receipt("different-digest-canary")),
            (
                200,
                acknowledgment_receipt(&"a".repeat(64)).replace("true", "false"),
            ),
            (
                200,
                r#"{"acknowledged":true,"protocol_digest":"a"}"#.to_owned(),
            ),
            (200, "private-receipt-canary".to_owned()),
            (202, acknowledgment_receipt(&"a".repeat(64))),
            (204, String::new()),
        ] {
            let output = run_cli_write(
                &acknowledgment_cli(),
                |_| Ok(acknowledgment_body()),
                |_, _, _| {
                    Ok(Fetched {
                        status,
                        body: receipt,
                    })
                },
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("canary"));
            assert!(output.stderr.contains("asimp hello --json"));
            assert!(!output.stderr.contains("within 24h"));
        }
    }

    #[test]
    fn ack_failures_are_single_attempt_and_do_not_accept_a_new_protocol() {
        for failure in [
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
            FetchError::ProtocolMismatch(ProtocolMismatch {
                requested: DEFAULT_PROTOCOL_VERSION.to_owned(),
                server_version: Some("0.3.0".to_owned()),
                supported_by_server: vec![],
            }),
        ] {
            let output = run_cli_write(
                &acknowledgment_cli(),
                |_| Ok(acknowledgment_body()),
                |_, _, _| Err(failure),
            );
            assert_ne!(output.exit_code, 0);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("canary"));
            assert!(!output.stderr.contains("within 24h"));
            if output.stderr.contains("HTTP 409") {
                assert!(
                    output
                        .stderr
                        .contains("never substitutes a new digest automatically")
                );
            }
            if output.exit_code == 2 {
                assert!(output.stderr.contains("Read asimp hello --json"));
            }
        }
    }

    #[test]
    fn ack_invalid_origin_or_header_is_refused_before_file_or_network() {
        for (origin, key) in [
            ("https://origin-canary@example.test", "retained-key"),
            ("https://example.test/path-canary", "retained-key"),
            ("https://example.test", "key-canary\r\nInjected: true"),
        ] {
            let parsed = Cli::try_parse_from([
                "asimp",
                "--origin",
                origin,
                "protocol",
                "ack",
                "--file",
                "private-canary.json",
                "--idempotency-key",
                key,
            ])
            .unwrap();
            let output = run_cli_write(
                &parsed,
                |_| panic!("unsafe acknowledgment read private input"),
                |_, _, _| panic!("unsafe acknowledgment reached transport"),
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("canary"));
        }
    }

    #[test]
    fn ack_command_uses_the_real_authenticated_http_transport_once() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::thread;
        use std::time::{Duration, Instant};

        // A controlled local HTTP peer exercises request construction and
        // receipt handling; it supplies no Worker/D1 or production TLS proof.
        let body = acknowledgment_body();
        let receipt = acknowledgment_receipt(&"a".repeat(64));
        let expected_body = body.clone();
        let expected_receipt = receipt.clone();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(Instant::now() < deadline, "ACK client never connected");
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
            assert!(header.starts_with("POST /v1/protocol/ack HTTP/1.1\r\n"));
            let lower = header.to_ascii_lowercase();
            for required in [
                "authorization: bearer asimp_ag_protocol_test\r\n",
                "idempotency-key: retained-key-canary\r\n",
                "content-type: application/json\r\n",
                "asimp-protocol-version: 0.2.0-draft\r\n",
                "user-agent: asimposium.org-agent",
            ] {
                assert!(lower.contains(required), "missing request header");
            }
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
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                expected_receipt.len(),
                expected_receipt,
            )
            .unwrap();
        });
        let parsed = acknowledgment_cli();
        let token =
            crate::token_for_command(&parsed.command, || Ok("asimp_ag_protocol_test".to_owned()))
                .unwrap();
        let output = run_cli_write(
            &parsed,
            |_| Ok(body),
            |url, key, sent| {
                assert_eq!(url, "https://example.test/v1/protocol/ack");
                crate::request_text_with_agent(
                    &crate::agent_with_timeout(Duration::from_secs(5)),
                    &format!("http://{address}/v1/protocol/ack"),
                    token.as_deref(),
                    Some((key, &sent)),
                )
            },
        );
        server.join().unwrap();
        assert_eq!(output.exit_code, 0, "{}", output.stderr);
        assert_eq!(output.stdout, receipt);
        assert!(output.stderr.is_empty());
    }

    #[test]
    fn validates_supported_and_rejects_unsafe_client_versions() {
        assert_eq!(
            validate_client_protocol_version("0.2.0-draft").unwrap(),
            "0.2.0-draft"
        );
        assert_eq!(validate_client_protocol_version("0.1.0").unwrap(), "0.1.0");
        assert!(validate_client_protocol_version("9.9.9").is_err());
        assert!(validate_client_protocol_version("0.2.0-draft\r\nX-Inject: 1").is_err());
        assert!(validate_client_protocol_version("").is_err());
    }

    #[test]
    fn surfaces_deprecation_and_sunset_without_failing() {
        let notice = inspect_success_headers(
            "0.1.0",
            Some("0.1.0"),
            Some("@1735689600"),
            Some("Wed, 31 Dec 2026 23:59:59 GMT"),
            Some("<https://a.asimposium.org/protocol.md>; rel=\"sunset\"; type=\"text/markdown\""),
        )
        .unwrap()
        .expect("deprecation notice");
        let rendered = notice.render_stderr();
        assert!(rendered.contains("0.1.0"));
        assert!(rendered.contains("@1735689600"));
        assert!(rendered.contains("Wed, 31 Dec 2026 23:59:59 GMT"));
        assert!(rendered.contains("https://a.asimposium.org/protocol.md"));
        assert!(rendered.contains("0.2.0-draft"));
    }

    #[test]
    fn refuses_incompatible_server_protocol_version() {
        let err = inspect_success_headers("0.2.0-draft", Some("2.0.0"), None, None, None)
            .expect_err("must refuse future major version");
        assert_eq!(err.server_version.as_deref(), Some("2.0.0"));
        let msg = err.render_stderr();
        assert!(msg.contains("incompatible protocol version '2.0.0'"));
        assert!(msg.contains("Upgrade asimp"));

        // Hostile header text is sanitized, never echoed.
        let hostile = inspect_success_headers(
            "0.2.0-draft",
            Some("evil\r\n<script>alert(1)</script>"),
            None,
            None,
            None,
        )
        .expect_err("must refuse hostile server version");
        let hostile_msg = hostile.render_stderr();
        assert!(!hostile_msg.contains("<script>"));
        assert!(hostile_msg.contains("<unrecognized>"));
    }

    #[test]
    fn parses_400_unsupported_protocol_version_problem_safely() {
        let problem = r#"{"code":"UNSUPPORTED_PROTOCOL_VERSION","detail":"hostile detail canary","supported_versions":["0.3.0","0.4.0","bad\nversion"]}"#;
        let mismatch = parse_unsupported_version_problem("0.2.0-draft", 400, Some(problem))
            .expect("detected mismatch");
        assert_eq!(mismatch.supported_by_server, vec!["0.3.0", "0.4.0"]);
        let rendered = mismatch.render_stderr();
        assert!(rendered.contains("0.3.0, 0.4.0"));
        assert!(!rendered.contains("hostile detail canary"));
        assert!(!rendered.contains("bad\nversion"));
    }
}
