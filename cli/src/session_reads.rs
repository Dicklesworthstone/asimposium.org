//! Bounded recovery reads over the existing Worker contracts. A command reads
//! one page and returns it unchanged; the caller owns continuation and state.

use crate::{Command, SessionCommand, WorkshopCommand, safe_session_segment};

const MAX_SAFE_CURSOR: u64 = 9_007_199_254_740_991;

pub(crate) fn read_path(command: &Command) -> Result<(String, String), String> {
    if let Command::Session {
        command: SessionCommand::List { after, limit, .. },
    } = command
    {
        let mut query = serde_json::Map::new();
        let mut parameters = url::form_urlencoded::Serializer::new(String::new());
        if let Some(after) = after {
            query.insert("after".to_owned(), serde_json::json!(after));
            parameters.append_pair("after", after);
        }
        if let Some(limit) = limit {
            query.insert("limit".to_owned(), serde_json::json!(limit.to_string()));
            parameters.append_pair("limit", &limit.to_string());
        }
        // Consume the canonical query contract rather than duplicating its
        // date/session cursor grammar. The credential supplies the identity
        // and problem scope; no caller-selected owner is sent.
        crate::validation::check_session_payload(
            "session_directory_query",
            &serde_json::Value::Object(query),
        )?;
        let parameters = parameters.finish();
        let path = if parameters.is_empty() {
            "/v1/sessions".to_owned()
        } else {
            format!("/v1/sessions?{parameters}")
        };
        return Ok((path, "session list".to_owned()));
    }
    let (session, label, suffix, parameters) = match command {
        Command::Pack {
            session,
            profile,
            max_tokens,
            target,
            since,
            after,
            through,
            ..
        } => {
            if [since, after, through]
                .into_iter()
                .any(|value| value.is_some_and(|cursor| cursor > MAX_SAFE_CURSOR))
            {
                return Err("Pack cursors must be exact non-negative JavaScript-safe integers from the Worker response.".to_owned());
            }
            if since.is_some() && !matches!(profile.as_str(), "orient" | "working") {
                return Err("--since is supported only for orient and working packs; it filters material events while retaining standing context.".to_owned());
            }
            if (after.is_some() || through.is_some()) && profile != "full" {
                return Err("--after and --through require --profile full.".to_owned());
            }
            if after.unwrap_or(0) > 0 && through.is_none() {
                return Err("A full-pack continuation requires the original page's --through cursor; do not mix snapshots.".to_owned());
            }
            if through.is_some_and(|end| after.unwrap_or(0) > end) {
                return Err("--after cannot exceed the captured --through cursor.".to_owned());
            }
            let mut parameters = url::form_urlencoded::Serializer::new(String::new());
            parameters.append_pair("profile", profile);
            if let Some(max_tokens) = max_tokens {
                parameters.append_pair("max_tokens", &max_tokens.to_string());
            }
            if let Some(target) = target {
                parameters.append_pair("target", target);
            }
            for (key, value) in [("since", since), ("after", after), ("through", through)] {
                if let Some(value) = value {
                    parameters.append_pair(key, &value.to_string());
                }
            }
            (session, "session pack", "pack", parameters.finish())
        }
        Command::Workshop {
            command:
                WorkshopCommand::List {
                    session,
                    after,
                    limit,
                    state,
                    ..
                },
        } => {
            if limit.is_some_and(|value| !(1..=100).contains(&value)) {
                return Err(
                    "--limit must be from 1 to 100 for a workshop directory page.".to_owned(),
                );
            }
            let mut parameters = url::form_urlencoded::Serializer::new(String::new());
            if let Some(after) = after {
                parameters.append_pair("after", after);
            }
            if let Some(limit) = limit {
                parameters.append_pair("limit", &limit.to_string());
            }
            if let Some(state) = state {
                parameters.append_pair("state", state);
            }
            (session, "workshop list", "workshop", parameters.finish())
        }
        _ => {
            return Err(
                "Expected a session pack, session directory or workshop directory read.".to_owned(),
            );
        }
    };
    if !safe_session_segment(session) {
        return Err("Session ID must be one origin-relative path component, not a URL.".to_owned());
    }
    let mut path = format!("/v1/sessions/{session}/{suffix}");
    if !parameters.is_empty() {
        path.push('?');
        path.push_str(&parameters);
    }
    Ok((path, label.to_owned()))
}

/// The endpoint accepts both create and revise. An explicit revise command
/// must never accidentally create a second draft when its revision pin is
/// missing. The Worker remains responsible for the full schema and authority.
pub(crate) fn is_revision_request(body: &str) -> bool {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return false;
    };
    value
        .get("workshop_id")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|id| !id.is_empty())
        && value
            .get("base_version")
            .and_then(serde_json::Value::as_u64)
            .is_some_and(|version| (1..=MAX_SAFE_CURSOR).contains(&version))
}

#[cfg(test)]
mod tests {
    use crate::{Cli, FetchError, Fetched, run_cli_with_fetch, run_cli_write};
    use clap::Parser;

    fn cli(args: &[&str]) -> Cli {
        Cli::try_parse_from(
            [
                vec!["asimp", "--origin", "https://example.test"],
                args.to_vec(),
            ]
            .concat(),
        )
        .unwrap()
    }

    #[test]
    fn session_directory_preserves_complete_pages_and_encodes_the_immutable_cursor() {
        let cursor = "2026-12-02T10:00:00.000Z|S-00000000000000000000000001";
        let response =
            include_str!("../../packages/contracts/test/fixtures/valid/session-directory.json");
        for (args, query) in [
            (vec!["session", "list"], None),
            (vec!["session", "list", "--limit", "1"], Some("limit=1")),
            (
                vec![
                    "session", "list", "--after", cursor, "--limit", "50", "--json",
                ],
                Some("after=2026-12-02T10%3A00%3A00.000Z%7CS-00000000000000000000000001&limit=50"),
            ),
        ] {
            let parsed = cli(&args);
            assert!(parsed.command.requires_token());
            assert!(parsed.command.write_request().is_none());
            let result = run_cli_with_fetch(&parsed, |url| {
                let target = url::Url::parse(url).unwrap();
                assert_eq!(
                    target.origin().ascii_serialization(),
                    "https://example.test"
                );
                assert_eq!(target.path(), "/v1/sessions");
                assert_eq!(target.query(), query);
                assert!(target.fragment().is_none());
                if args.contains(&"--after") {
                    assert_eq!(target.query_pairs().next().unwrap().1, cursor);
                }
                Ok(Fetched {
                    status: 200,
                    body: response.to_owned(),
                })
            });
            assert_eq!(result.exit_code, 0, "{}", result.stderr);
            assert_eq!(result.stdout, response);
            assert!(result.stderr.is_empty());
        }
    }

    #[test]
    fn session_directory_rejects_invalid_cursors_limits_and_owner_selectors() {
        for args in [
            vec!["session", "list", "--limit", "0"],
            vec!["session", "list", "--limit", "51"],
            vec!["session", "list", "--limit", "4294967295"],
            vec!["session", "list", "--after", ""],
            vec![
                "session",
                "list",
                "--after",
                "private-cursor-canary&fellow_id=other",
            ],
            vec![
                "session",
                "list",
                "--after",
                "https://foreign.test/private-canary",
            ],
            vec![
                "session",
                "list",
                "--after",
                "2026-13-02T10:00:00.000Z|S-00000000000000000000000001",
            ],
            vec![
                "session",
                "list",
                "--after",
                "2026-12-02T10:00:00.000Z|S-00000000000000000000000001\n",
            ],
        ] {
            let result = run_cli_with_fetch(&cli(&args), |_| {
                panic!("invalid directory query reached transport")
            });
            assert_eq!(result.exit_code, 2);
            assert!(result.stdout.is_empty());
            assert!(!result.stderr.contains("canary"));
        }
        for selector in ["--fellow", "--sponsor", "--problem"] {
            assert!(Cli::try_parse_from(["asimp", "session", "list", selector, "other"]).is_err());
        }
        let invalid_origin = Cli::try_parse_from([
            "asimp",
            "--origin",
            "https://origin-canary@example.test",
            "session",
            "list",
        ])
        .unwrap();
        let result = run_cli_with_fetch(&invalid_origin, |_| {
            panic!("invalid origin reached transport")
        });
        assert_eq!(result.exit_code, 2);
        assert!(!result.stderr.contains("canary"));
    }

    #[test]
    fn session_directory_errors_preserve_recovery_without_echoing_private_coordinates() {
        let cursor = "2026-12-02T10:00:00.000Z|S-00000000000000000000000001";
        let parsed = cli(&["session", "list", "--after", cursor]);
        for (error, exit_code) in [
            (FetchError::Status(400), 1),
            (FetchError::Status(401), 1),
            (FetchError::Status(403), 1),
            (FetchError::Status(404), 1),
            (FetchError::Status(409), 1),
            (FetchError::Status(503), 1),
            (FetchError::Network, 2),
            (FetchError::InvalidUtf8, 2),
        ] {
            let result = run_cli_with_fetch(&parsed, |_| Err(error));
            assert_eq!(result.exit_code, exit_code);
            assert!(result.stdout.is_empty());
            assert!(!result.stderr.contains(cursor));
            assert!(!result.stderr.contains("S-00000000000000000000000001"));
            assert!(result.stderr.contains("session list"));
        }
    }

    #[test]
    fn session_directory_real_http_get_keeps_private_recovery_links_intact() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::thread;
        use std::time::{Duration, Instant};

        // Controlled HTTP transport proof, separate from native Worker/D1 proof.
        let response =
            include_str!("../../packages/contracts/test/fixtures/valid/session-directory.json");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(10);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(
                            Instant::now() < deadline,
                            "directory client never connected"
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
            assert!(header.starts_with("GET /v1/sessions?limit=1 HTTP/1.1\r\n"));
            let lower = header.to_ascii_lowercase();
            assert!(lower.contains("authorization: bearer asimp_ag_directory_test\r\n"));
            assert!(lower.contains("asimp-protocol-version: 0.2.0-draft\r\n"));
            assert!(lower.contains("user-agent: asimposium.org-agent"));
            assert!(!lower.contains("idempotency-key:"));
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                response.len(),
                response,
            )
            .unwrap();
        });
        let parsed = cli(&["session", "list", "--limit", "1", "--json"]);
        let token =
            crate::token_for_command(&parsed.command, || Ok("asimp_ag_directory_test".to_owned()))
                .unwrap();
        let output = run_cli_with_fetch(&parsed, |url| {
            assert_eq!(url, "https://example.test/v1/sessions?limit=1");
            crate::request_text_with_agent(
                &crate::agent_with_timeout(Duration::from_secs(5)),
                &format!("http://{address}/v1/sessions?limit=1"),
                token.as_deref(),
                None,
            )
        });
        server.join().unwrap();
        assert_eq!(output.exit_code, 0, "{}", output.stderr);
        assert_eq!(output.stdout, response);
        assert!(output.stderr.is_empty());
    }

    #[test]
    fn pack_continuations_keep_the_snapshot_and_the_entire_control_record() {
        let body = "{\"items\":[{\"kind\":\"full-pack-page\",\"body\":\"{\\\"through\\\":80,\\\"next_after\\\":40,\\\"has_more\\\":true}\"}],\"omitted\":[{\"reason\":\"budget_exceeded\"}]}\n";
        for (args, query) in [
            (
                vec!["pack", "S-1", "--since", "17"],
                "profile=working&since=17",
            ),
            (
                vec!["pack", "S-1", "--profile", "orient", "--since", "0"],
                "profile=orient&since=0",
            ),
            (vec!["pack", "S-1", "--profile", "full"], "profile=full"),
            (
                vec![
                    "pack",
                    "S-1",
                    "--profile",
                    "full",
                    "--after",
                    "20",
                    "--through",
                    "80",
                    "--max-tokens",
                    "8000",
                ],
                "profile=full&max_tokens=8000&after=20&through=80",
            ),
            (
                vec![
                    "pack",
                    "S-1",
                    "--profile",
                    "full",
                    "--after",
                    "0",
                    "--through",
                    "0",
                ],
                "profile=full&after=0&through=0",
            ),
        ] {
            let result = run_cli_with_fetch(&cli(&args), |url| {
                assert_eq!(
                    url,
                    format!("https://example.test/v1/sessions/S-1/pack?{query}")
                );
                Ok(Fetched {
                    status: 200,
                    body: body.to_owned(),
                })
            });
            assert_eq!(result.exit_code, 0);
            assert_eq!(result.stdout, body);
            assert!(result.stderr.is_empty());
        }
    }

    #[test]
    fn invalid_or_mixed_pack_windows_never_reach_the_worker() {
        for args in [
            vec!["pack", "S-1", "--since", "9007199254740992"],
            vec!["pack", "S-1", "--profile", "review", "--since", "0"],
            vec!["pack", "S-1", "--after", "0"],
            vec!["pack", "S-1", "--profile", "full", "--after", "20"],
            vec![
                "pack",
                "S-1",
                "--profile",
                "full",
                "--after",
                "21",
                "--through",
                "20",
            ],
            vec![
                "pack",
                "S-1",
                "--profile",
                "full",
                "--through",
                "9007199254740992",
            ],
        ] {
            let result =
                run_cli_with_fetch(&cli(&args), |_| panic!("invalid cursor reached transport"));
            assert_eq!(result.exit_code, 2);
            assert!(result.stdout.is_empty());
        }
        assert!(
            Cli::try_parse_from(["asimp", "pack", "S-1", "--since", "1", "--through", "2"])
                .is_err()
        );
    }

    #[test]
    fn workshop_directory_keeps_opaque_parameters_inside_the_query() {
        let response = "{\"items\":[],\"next_after\":\"W-next\",\"omitted\":[\"source_unavailable\",\"page_limit\"]}\n";
        let result = run_cli_with_fetch(
            &cli(&[
                "workshop",
                "list",
                "S-1",
                "--after",
                "W-1&other=private",
                "--limit",
                "2",
                "--state",
                "archived",
                "--json",
            ]),
            |url| {
                assert_eq!(
                    url,
                    "https://example.test/v1/sessions/S-1/workshop?after=W-1%26other%3Dprivate&limit=2&state=archived"
                );
                Ok(Fetched {
                    status: 200,
                    body: response.to_owned(),
                })
            },
        );
        assert_eq!(result.exit_code, 0);
        assert_eq!(result.stdout, response);
        for args in [
            vec!["workshop", "list", "S-1", "--limit", "0"],
            vec!["workshop", "list", "S-1", "--limit", "101"],
            vec!["workshop", "list", "private/../escape"],
        ] {
            let result = run_cli_with_fetch(&cli(&args), |_| panic!("unsafe directory read"));
            assert_eq!(result.exit_code, 2);
            assert!(!result.stderr.contains("private/../escape"));
        }
    }

    #[test]
    fn revision_pins_reach_the_existing_write_path_unchanged() {
        let parsed = cli(&[
            "workshop",
            "revise",
            "S-1",
            "--file",
            "private.json",
            "--idempotency-key",
            "edit-1",
        ]);
        for action in ["edit", "keep", "archive", "discard"] {
            let body =
                format!(r#"{{"workshop_id":"W-existing","base_version":3,"action":"{action}"}}"#);
            let output = run_cli_write(
                &parsed,
                |_| Ok(body.clone()),
                |url, key, actual| {
                    assert_eq!(url, "https://example.test/v1/sessions/S-1/workshop");
                    assert_eq!(key, "edit-1");
                    assert_eq!(actual, body);
                    Ok(Fetched {
                        status: 200,
                        body: "exact revision receipt".to_owned(),
                    })
                },
            );
            assert_eq!(output.exit_code, 0);
            assert_eq!(output.stdout, "exact revision receipt");
        }
        for body in [
            r#"{"type":"note","title":"private-canary","body_md":"new draft"}"#,
            r#"{"workshop_id":"W-existing","base_version":0}"#,
            r#"{"workshop_id":"W-existing","base_version":9007199254740992}"#,
            "private malformed JSON",
        ] {
            let output = run_cli_write(
                &parsed,
                |_| Ok(body.to_owned()),
                |_, _, _| panic!("revision became a create"),
            );
            assert_eq!(output.exit_code, 2);
            assert!(output.stdout.is_empty());
            assert!(!output.stderr.contains("private-canary"));
        }
    }

    #[test]
    fn lost_revision_response_never_retries_or_exposes_private_inputs() {
        let parsed = cli(&[
            "workshop",
            "revise",
            "S-private",
            "--file",
            "private.json",
            "--idempotency-key",
            "private-key",
        ]);
        let output = run_cli_write(
            &parsed,
            |_| Ok(r#"{"workshop_id":"W-private","base_version":1}"#.to_owned()),
            |_, _, _| Err(FetchError::Network),
        );
        assert_eq!(output.exit_code, 2);
        assert!(output.stdout.is_empty());
        assert!(output.stderr.contains("SAME --idempotency-key"));
        for private in ["S-private", "W-private", "private.json", "private-key"] {
            assert!(!output.stderr.contains(private));
        }
    }
}
