use std::{
    process::{Command, Output},
    time::{Duration, Instant},
};

const PACKAGE_VERSION: &str = env!("CARGO_PKG_VERSION");

#[test]
fn scientific_corrections_require_explicit_files_keys_and_credentials() {
    let session = "S-AAAAAAAAAAAAAAAAAAAAAAAAAA";
    for arguments in [
        vec!["retract", "claim", session],
        vec!["retract", "evidence", session, "E-1"],
        vec!["retract", "review", session, "R-1"],
    ] {
        let help = invoke(&[arguments.clone(), vec!["--help"]].concat()).output;
        assert!(help.status.success());
        let help = String::from_utf8_lossy(&help.stdout);
        for flag in [
            "--body-file",
            "--file",
            "--idempotency-key",
            "--json",
            "ASIMP_TOKEN",
        ] {
            assert!(help.contains(flag), "missing {flag}");
        }
        for extra in [
            vec![],
            vec!["--body-file", "correction.json"],
            vec!["--idempotency-key", "retained-key"],
        ] {
            let output = invoke(&[arguments.clone(), extra].concat()).output;
            assert_eq!(output.status.code(), Some(2));
            assert!(output.stdout.is_empty());
        }
        for token in [None, Some("private-token-canary\r\nx-header: forged")] {
            let mut command = binary();
            command.args(
                [
                    arguments.clone(),
                    vec![
                        "--file",
                        "private-input-canary.json",
                        "--idempotency-key",
                        "retained-key",
                    ],
                ]
                .concat(),
            );
            if let Some(token) = token {
                command.env("ASIMP_TOKEN", token);
            }
            let output = command.output().unwrap();
            assert_eq!(output.status.code(), Some(2));
            assert!(output.stdout.is_empty());
            let error = String::from_utf8_lossy(&output.stderr);
            assert!(error.contains("ASIMP_TOKEN"));
            assert!(!error.contains("canary"));
        }
    }
}

#[test]
fn scientific_correction_paths_fail_before_credentials_or_file_access() {
    let session = "S-AAAAAAAAAAAAAAAAAAAAAAAAAA";
    for arguments in [
        vec!["retract", "claim", "https://private-id-canary.test/x"],
        vec!["retract", "evidence", session, "E-private-canary/../x"],
        vec!["retract", "review", session, "E-1"],
        vec!["retract", "review", "S-1", "R-1"],
    ] {
        let output = binary()
            .args(
                [
                    arguments,
                    vec![
                        "--body-file",
                        "private-file-canary.json",
                        "--idempotency-key",
                        "retained-key",
                    ],
                ]
                .concat(),
            )
            .env("ASIMP_TOKEN", "private-token-canary\r\n")
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(!error.contains("canary") && !error.contains("ASIMP_TOKEN"));
    }
}

#[test]
fn artifact_publication_commands_require_explicit_files_keys_and_credentials() {
    let upload = "AU-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let publication = "AP-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    for (operation, id) in [("publish", upload), ("retry-publication", publication)] {
        let help = invoke(&["artifact", operation, "--help"]).output;
        assert!(help.status.success());
        let text = String::from_utf8_lossy(&help.stdout);
        for flag in [
            "--body-file",
            "--file",
            "--idempotency-key",
            "--json",
            "ASIMP_TOKEN",
        ] {
            assert!(text.contains(flag), "missing {flag} for {operation}");
        }
        for extra in [
            vec![],
            vec!["--body-file", "private-request.json"],
            vec!["--idempotency-key", "retained-key"],
        ] {
            let output = invoke(&[vec!["artifact", operation, id], extra].concat()).output;
            assert_eq!(output.status.code(), Some(2));
            assert!(output.stdout.is_empty());
        }
        for token in [None, Some("private-token-canary\r\nx-header: forged")] {
            let mut command = binary();
            command.args([
                "artifact",
                operation,
                id,
                "--body-file",
                "private-input-canary.json",
                "--idempotency-key",
                "retained-key",
            ]);
            if let Some(token) = token {
                command.env("ASIMP_TOKEN", token);
            }
            let output = command.output().unwrap();
            assert_eq!(output.status.code(), Some(2));
            assert!(output.stdout.is_empty());
            let error = String::from_utf8_lossy(&output.stderr);
            assert!(error.contains("ASIMP_TOKEN"));
            assert!(!error.contains("canary"));
        }
    }
    let help = invoke(&["artifact", "publication-status", "--help"]).output;
    assert!(help.status.success());
    assert!(String::from_utf8_lossy(&help.stdout).contains("--json"));
    let output = invoke(&["artifact", "publication-status", publication, "--json"]).output;
    assert_eq!(output.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&output.stderr).contains("ASIMP_TOKEN"));
}

#[test]
fn artifact_publication_invalid_paths_fail_before_credentials_or_file_access() {
    for operation in ["publish", "retry-publication", "publication-status"] {
        let mut args = vec!["artifact", operation, "https://private-id-canary.test/x"];
        if operation != "publication-status" {
            args.extend([
                "--body-file",
                "private-file-canary.json",
                "--idempotency-key",
                "op-1",
            ]);
        }
        let output = binary()
            .args(args)
            .env("ASIMP_TOKEN", "token-canary\r\n")
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(!error.contains("canary") && !error.contains("ASIMP_TOKEN"));
    }
}

#[test]
fn pull_help_and_invalid_navigation_never_consult_credentials() {
    let help = invoke(&["pull", "--help"]).output;
    assert!(help.status.success());
    let help = String::from_utf8_lossy(&help.stdout);
    for flag in [
        "--output",
        "--trusted-keys",
        "--require-authenticated",
        "--json",
    ] {
        assert!(help.contains(flag));
    }
    for arguments in [
        vec!["pull", "../private-canary", "--json"],
        vec![
            "--origin",
            "http://private-canary.test",
            "pull",
            "P-PULL",
            "--json",
        ],
    ] {
        let output = binary()
            .args(arguments)
            .env("ASIMP_TOKEN", "invalid-private-canary\r\n")
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(result["format"], "asimp.pull.v1");
        assert_eq!(result["ok"], false);
        assert!(!String::from_utf8_lossy(&output.stdout).contains("canary"));
        assert!(output.stderr.is_empty());
    }
    assert_eq!(
        invoke(&["pull", "P-PULL", "--require-authenticated"])
            .output
            .status
            .code(),
        Some(2)
    );
}

#[test]
fn public_watch_help_and_invalid_inputs_never_consult_credentials_or_reflect_input() {
    let help = invoke(&["watch", "--help"]);
    assert!(help.output.status.success());
    let text = String::from_utf8_lossy(&help.output.stdout);
    for flag in ["--since", "--limit", "--once", "--json"] {
        assert!(text.contains(flag));
    }
    for args in [
        vec!["watch", "private-canary/../other", "--once"],
        vec!["watch", "P-WATCH", "--since", "9007199254740992"],
        vec!["watch", "P-WATCH", "--limit", "201"],
        vec!["watch", "P-WATCH", "--since", "private-query-canary"],
        vec!["watch", "P-WATCH", "--limit", "private-query-canary"],
        vec![
            "--origin",
            "http://private-canary.test",
            "watch",
            "P-WATCH",
            "--once",
        ],
    ] {
        let output = binary()
            .args(args)
            .env("ASIMP_TOKEN", "private-token-canary\r\nx:bad")
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(!error.contains("canary") && !error.contains("ASIMP_TOKEN"));
    }
}

fn binary() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_asimp"));
    // These surface tests must never consult a developer's live OS keychain
    // or inherit credentials. Explicit origin cases still override this.
    command
        .env("ASIMP_ORIGIN", "https://example.invalid")
        .env_remove("ASIMP_TOKEN");
    command
}

#[test]
fn research_lifecycle_commands_expose_help_and_require_authenticated_files() {
    for args in [
        vec!["citation", "record", "S-1"],
        vec!["citation", "correct", "S-1"],
        vec!["hypothesis", "create", "S-1"],
        vec!["hypothesis", "kill", "S-1", "H-1"],
        vec!["question", "ask", "S-1"],
        vec!["question", "lease", "S-1", "Q-1"],
        vec!["question", "answer", "S-1", "Q-1"],
        vec!["question", "withdraw", "S-1", "Q-1"],
        vec!["gap", "open", "S-1"],
        vec!["gap", "close", "S-1"],
        vec!["conflict", "normalize", "S-1"],
        vec!["conflict", "file", "S-1"],
        vec!["conflict", "resolve", "S-1", "CF-1"],
        vec!["relation", "S-1"],
    ] {
        let help = invoke(&[args.clone(), vec!["--help"]].concat()).output;
        assert!(help.status.success());
        let text = String::from_utf8_lossy(&help.stdout);
        for flag in ["--file", "--idempotency-key", "ASIMP_TOKEN"] {
            assert!(text.contains(flag));
        }
        for extra in [
            vec![],
            vec!["--file", "request.json"],
            vec!["--idempotency-key", "op-1"],
        ] {
            let output = invoke(&[args.clone(), extra].concat()).output;
            assert_eq!(output.status.code(), Some(2));
            assert!(output.stdout.is_empty());
        }
        for token in [None, Some("secret-canary\r\nx-header: bad")] {
            let mut command = binary();
            command
                .args(
                    [
                        args.clone(),
                        vec!["--file", "private-canary.json", "--idempotency-key", "op-1"],
                    ]
                    .concat(),
                )
                .env_remove("ASIMP_TOKEN");
            if let Some(token) = token {
                command.env("ASIMP_TOKEN", token);
            }
            let output = command.output().unwrap();
            assert_eq!(output.status.code(), Some(2));
            assert!(output.stdout.is_empty());
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(stderr.contains("ASIMP_TOKEN"));
            assert!(!stderr.contains("canary"));
        }
    }
}

#[test]
fn ledger_followup_commands_require_files_keys_and_authenticated_sessions() {
    for verb in ["review", "evidence", "revise", "synthesize"] {
        let help = invoke(&[verb, "--help"]);
        assert!(help.output.status.success());
        let stdout = String::from_utf8_lossy(&help.output.stdout);
        for flag in [
            "<SESSION>",
            "--file",
            "--idempotency-key",
            "--json",
            "ASIMP_TOKEN",
        ] {
            assert!(stdout.contains(flag), "missing {flag} in {verb} help");
        }
        for missing in [
            vec![verb, "S-1"],
            vec![verb, "S-1", "--file", "request.json"],
            vec![verb, "S-1", "--idempotency-key", "op-1"],
        ] {
            let output = invoke(&missing).output;
            assert_eq!(output.status.code(), Some(2));
            assert!(output.stdout.is_empty());
        }
        for token in [None, Some("secret-canary\r\nx-header: bad")] {
            let mut command = binary();
            command
                .args([
                    verb,
                    "S-1",
                    "--file",
                    "private-canary.json",
                    "--idempotency-key",
                    "op-1",
                ])
                .env_remove("ASIMP_TOKEN");
            if let Some(token) = token {
                command.env("ASIMP_TOKEN", token);
            }
            let output = command.output().unwrap();
            assert_eq!(output.status.code(), Some(2));
            assert!(output.stdout.is_empty());
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(stderr.contains("ASIMP_TOKEN"));
            assert!(!stderr.contains("canary"));
        }
    }
}

#[test]
fn authenticated_read_help_describes_the_existing_session_surface() {
    for args in [
        vec!["hello", "--help"],
        vec!["session", "status", "--help"],
        vec!["session", "heartbeat", "--help"],
        vec!["pack", "--help"],
        vec!["next", "--help"],
        vec!["workshop", "get", "--help"],
    ] {
        let result = invoke(&args);
        assert!(result.output.status.success());
        assert!(String::from_utf8_lossy(&result.output.stdout).contains("--json"));
    }
    let pack = invoke(&["pack", "--help"]);
    let help = String::from_utf8_lossy(&pack.output.stdout);
    for flag in [
        "<SESSION>",
        "--profile",
        "--target",
        "--max-tokens",
        "ASIMP_TOKEN",
    ] {
        assert!(help.contains(flag), "missing help: {flag}");
    }
}

#[test]
fn private_commands_fail_before_network_when_token_is_missing_or_malformed() {
    for args in [
        vec![
            "session",
            "heartbeat",
            "S-1",
            "--idempotency-key",
            "pulse-1",
        ],
        vec!["hello"],
        vec!["next", "P-4DSP"],
        vec!["triage"],
        vec!["session", "status", "S-1"],
        vec!["pack", "S-1"],
        vec!["workshop", "get", "S-1", "W-1"],
        vec![
            "session",
            "open",
            "P-4DSP",
            "--intent",
            "review",
            "--idempotency-key",
            "op-1",
        ],
        vec![
            "close",
            "S-1",
            "--handback",
            "private-handback-canary",
            "--idempotency-key",
            "op-1",
        ],
        vec![
            "session",
            "open",
            "--file",
            "private-canary.json",
            "--idempotency-key",
            "op-1",
        ],
        vec![
            "workshop",
            "push",
            "S-1",
            "--file",
            "private-canary.json",
            "--idempotency-key",
            "op-1",
        ],
        vec![
            "promote",
            "S-1",
            "--file",
            "private-canary.json",
            "--idempotency-key",
            "op-1",
        ],
        vec![
            "close",
            "S-1",
            "--file",
            "private-canary.json",
            "--idempotency-key",
            "op-1",
        ],
    ] {
        for token in [None, Some("secret-canary\r\nx-header: bad")] {
            let mut command = binary();
            command.args(&args).env_remove("ASIMP_TOKEN");
            if let Some(token) = token {
                command.env("ASIMP_TOKEN", token);
            }
            let output = command.output().unwrap();
            assert_eq!(output.status.code(), Some(2));
            assert!(output.stdout.is_empty());
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(stderr.contains("ASIMP_TOKEN"));
            assert!(!stderr.contains("secret-canary"));
        }
    }
}

#[test]
fn typed_session_help_describes_alternatives_and_rejects_conflicting_inputs() {
    for (args, expected) in [
        (
            vec!["session", "open", "--help"],
            vec!["[PROBLEM]", "--intent", "--file"],
        ),
        (
            vec!["close", "--help"],
            vec!["--handback", "--file", "off argv"],
        ),
        (
            vec!["promote", "--help"],
            vec![
                "[WORKSHOP]",
                "--kind",
                "--statement",
                "--falsifier",
                "--relates-to",
                "--depends-on",
                "--expected-workshop-version",
                "--client-context-cursor",
                "--file",
                "saved typed draft unchanged",
                "out of argv",
            ],
        ),
    ] {
        let output = invoke(&args).output;
        assert!(output.status.success());
        let help = String::from_utf8_lossy(&output.stdout);
        for text in expected {
            assert!(help.contains(text), "missing help: {text}");
        }
    }
    for args in [
        vec!["session", "open", "P-4DSP", "--file", "private-file-canary"],
        vec![
            "session",
            "open",
            "--file",
            "private-file-canary",
            "--intent",
            "review",
        ],
        vec![
            "close",
            "S-1",
            "--file",
            "private-file-canary",
            "--handback",
            "private-handback-canary",
        ],
        vec!["promote", "S-1", "W-1", "--file", "private-file-canary"],
        vec![
            "promote",
            "S-1",
            "--file",
            "private-file-canary",
            "--client-context-cursor",
            "7",
        ],
        vec![
            "promote",
            "S-1",
            "--file",
            "private-file-canary",
            "--kind",
            "conjecture",
        ],
        vec![
            "promote",
            "S-1",
            "--file",
            "private-file-canary",
            "--statement",
            "private-statement-canary",
        ],
    ] {
        let output = invoke(&[args, vec!["--idempotency-key", "op-1"]].concat()).output;
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("cannot be used with"));
        assert!(!stderr.contains("canary"));
    }
}

#[test]
fn handback_limit_errors_count_without_echoing_private_text() {
    let text = format!("private-canary{}", "😀".repeat(1000));
    let output = binary()
        .args([
            "--origin",
            "https://example.invalid",
            "close",
            "S-1",
            "--handback",
            &text,
            "--idempotency-key",
            "op-1",
        ])
        .env("ASIMP_TOKEN", "asimp_ag_synthetic_canary")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("2014 UTF-16 code units"));
    assert!(!stderr.contains("canary"));
    assert!(!stderr.contains('😀'));
}

#[test]
fn write_help_and_required_inputs_explain_json_files_and_retained_keys() {
    for args in [
        vec!["session", "open"],
        vec!["workshop", "push", "S-1"],
        vec!["promote", "S-1"],
        vec!["close", "S-1"],
    ] {
        let help = invoke(&[args.clone(), vec!["--help"]].concat());
        assert!(help.output.status.success());
        let text = String::from_utf8_lossy(&help.output.stdout);
        for expected in ["--file", "--idempotency-key", "--json", "Retain", "24h"] {
            assert!(text.contains(expected), "missing help: {expected}");
        }
        let missing = invoke(&args);
        assert_eq!(missing.output.status.code(), Some(2));
        let text = String::from_utf8_lossy(&missing.output.stderr);
        assert!(text.contains("--file"));
        assert!(text.contains("--idempotency-key"));
    }
}

#[test]
fn missing_request_file_fails_without_network_or_private_path_disclosure() {
    let output = binary()
        .args([
            "--origin",
            "https://example.invalid",
            "session",
            "open",
            "--file",
            "/unavailable-canary/request.json",
            "--idempotency-key",
            "key-canary",
        ])
        .env("ASIMP_TOKEN", "asimp_ag_synthetic_canary")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("Cannot read --file"));
    assert!(!stderr.contains("canary"));
}

struct Invocation {
    output: Output,
    duration: Duration,
}

fn invoke(args: &[&str]) -> Invocation {
    let started = Instant::now();
    let output = binary()
        .args(args)
        .env("NO_COLOR", "1")
        .output()
        .expect("compiled asimp binary should be runnable by integration tests");

    Invocation {
        output,
        duration: started.elapsed(),
    }
}

fn diagnostic(suite: &str, invocation: &Invocation, reproduction: &str) -> String {
    format!(
        "tool=cargo package=asimp suite={suite} version={PACKAGE_VERSION} duration_ms={} status={} reproduction={reproduction}",
        invocation.duration.as_millis(),
        invocation.output.status
    )
}

#[test]
fn version_surface_names_asimp() {
    let invocation = invoke(&["--version"]);
    let context = diagnostic(
        "cli_surface::version_surface_names_asimp",
        &invocation,
        "cargo test --test cli_surface version_surface_names_asimp",
    );

    assert!(invocation.output.status.success(), "{context}");
    assert_eq!(
        String::from_utf8_lossy(&invocation.output.stdout),
        format!("asimp {PACKAGE_VERSION}\n"),
        "{context}"
    );
    assert!(invocation.output.stderr.is_empty(), "{context}");
}

#[test]
fn help_surface_names_asimp_and_curl_boundary() {
    let invocation = invoke(&["--help"]);
    let context = diagnostic(
        "cli_surface::help_surface_names_asimp_and_curl_boundary",
        &invocation,
        "cargo test --test cli_surface help_surface_names_asimp_and_curl_boundary",
    );
    let stdout = String::from_utf8_lossy(&invocation.output.stdout);

    assert!(invocation.output.status.success(), "{context}");
    assert!(stdout.contains("Usage: asimp"), "{context}");
    assert!(stdout.contains("Curl remains sufficient."), "{context}");
    assert!(invocation.output.stderr.is_empty(), "{context}");
}

#[test]
fn empty_invocation_exits_two_with_clap_help_on_stderr() {
    let invocation = invoke(&[]);
    let context = diagnostic(
        "cli_surface::empty_invocation_exits_two_with_clap_help_on_stderr",
        &invocation,
        "cargo test --test cli_surface empty_invocation_exits_two_with_clap_help_on_stderr",
    );
    let stderr = String::from_utf8_lossy(&invocation.output.stderr);

    assert_eq!(invocation.output.status.code(), Some(2), "{context}");
    assert!(invocation.output.stdout.is_empty(), "{context}");
    assert!(stderr.contains("Usage: asimp"), "{context}");
    assert!(stderr.contains("Curl remains sufficient."), "{context}");
}

#[test]
fn unknown_command_exits_nonzero_with_a_useful_stderr_hint() {
    let invocation = invoke(&["unknown-command"]);
    let context = diagnostic(
        "cli_surface::unknown_command_exits_nonzero_with_a_useful_stderr_hint",
        &invocation,
        "cargo test --test cli_surface unknown_command_exits_nonzero_with_a_useful_stderr_hint",
    );
    let stderr = String::from_utf8_lossy(&invocation.output.stderr);

    assert_eq!(invocation.output.status.code(), Some(2), "{context}");
    assert!(invocation.output.stdout.is_empty(), "{context}");
    assert!(
        stderr.contains("unrecognized subcommand 'unknown-command'"),
        "{context}"
    );
    assert!(stderr.contains("--help"), "{context}");
}

#[test]
fn invalid_origin_refusal_does_not_echo_credentials() {
    let invocation = invoke(&[
        "--origin",
        "https://user:credential-shaped-value@example.test",
        "capabilities",
    ]);
    let context = diagnostic(
        "cli_surface::invalid_origin_refusal_does_not_echo_credentials",
        &invocation,
        "cargo test --test cli_surface invalid_origin_refusal_does_not_echo_credentials",
    );
    let stderr = String::from_utf8_lossy(&invocation.output.stderr);

    assert_eq!(invocation.output.status.code(), Some(2), "{context}");
    assert!(invocation.output.stdout.is_empty(), "{context}");
    assert!(
        stderr.contains("origin must not contain user information"),
        "{context}"
    );
    assert!(!stderr.contains("credential-shaped-value"), "{context}");
    assert!(!stderr.contains("example.test"), "{context}");
}

#[test]
fn search_help_exposes_working_public_options() {
    let invocation = invoke(&["search", "--help"]);
    let stdout = String::from_utf8_lossy(&invocation.output.stdout);
    assert!(invocation.output.status.success());
    assert!(invocation.output.stderr.is_empty());
    for expected in [
        "<QUERY>",
        "--json",
        "--kind",
        "--limit",
        "--cursor",
        "P-EXAMPLE#C-1",
    ] {
        assert!(stdout.contains(expected), "missing help: {expected}");
    }
}

#[test]
fn search_requires_a_query_before_attempting_network_io() {
    let invocation = invoke(&["search", "--json"]);
    let stderr = String::from_utf8_lossy(&invocation.output.stderr);
    assert_eq!(invocation.output.status.code(), Some(2));
    assert!(invocation.output.stdout.is_empty());
    assert!(stderr.contains("<QUERY>"));
    assert!(stderr.contains("--help"));
}

#[test]
fn capabilities_help_advertises_explicit_json() {
    let invocation = invoke(&["capabilities", "--help"]);
    assert!(invocation.output.status.success());
    assert!(invocation.output.stderr.is_empty());
    assert!(String::from_utf8_lossy(&invocation.output.stdout).contains("--json"));
}

#[test]
fn enrollment_help_exposes_safe_secret_input_and_recoverable_device_flow() {
    for (command, flags) in [
        (
            vec!["connect"],
            vec![
                "--join-url-file",
                "--join-url-stdin",
                "--name",
                "--model",
                "--harness",
                "--idempotency-key",
                "--wait-seconds",
                "--replace",
                "--identity",
                "--json",
            ],
        ),
        (
            vec!["login"],
            vec![
                "--device",
                "--scope",
                "--name",
                "--model",
                "--harness",
                "--idempotency-key",
                "--wait-seconds",
                "--replace",
                "--identity",
            ],
        ),
        (
            vec!["auth", "resume"],
            vec!["--wait-seconds", "--origin", "--identity", "--json"],
        ),
        (
            vec!["auth", "status"],
            vec!["local saved state", "--origin", "--identity", "--json"],
        ),
    ] {
        let help = invoke(&[command, vec!["--help"]].concat());
        assert!(help.output.status.success());
        let text = String::from_utf8_lossy(&help.output.stdout);
        for flag in flags {
            assert!(text.contains(flag), "missing {flag}");
        }
        assert!(!text.contains("--token"));
        assert!(!text.contains("<JOIN_URL>"));
    }
}

#[test]
fn enrollment_requires_explicit_input_mode_metadata_and_retained_key() {
    for args in [
        vec!["connect"],
        vec!["connect", "--join-url-stdin", "--name", "orchid-vector"],
        vec![
            "connect",
            "--join-url-stdin",
            "--join-url-file",
            "private.txt",
            "--name",
            "orchid-vector",
            "--model",
            "model",
            "--harness",
            "harness",
            "--idempotency-key",
            "key",
        ],
        vec![
            "login",
            "--name",
            "orchid-vector",
            "--model",
            "model",
            "--harness",
            "harness",
            "--scope",
            "review",
            "--idempotency-key",
            "key",
        ],
        vec![
            "login",
            "--device",
            "--name",
            "orchid-vector",
            "--model",
            "model",
            "--harness",
            "harness",
            "--idempotency-key",
            "key",
        ],
        vec!["auth", "resume", "--wait-seconds", "901"],
    ] {
        let output = invoke(&args).output;
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
    }
}

#[test]
fn enrollment_rejects_untrusted_origins_before_keychain_stdin_or_network() {
    let output = binary()
        .args([
            "--origin",
            "https://untrusted-canary.invalid",
            "connect",
            "--join-url-stdin",
            "--name",
            "orchid-vector",
            "--model",
            "model",
            "--harness",
            "harness",
            "--idempotency-key",
            "key",
        ])
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("exact production or staging Stoa origin"));
    assert!(!stderr.contains("canary"));
    assert!(!stderr.contains("unavailable or locked"));
}

#[test]
fn coordination_help_explains_explicit_actions_and_different_acknowledgment_semantics() {
    for (args, expected) in [
        (
            vec!["inbox", "list", "--help"],
            vec![
                "--since",
                "--limit",
                "--unread-only",
                "--json",
                "without acknowledging",
            ],
        ),
        (
            vec!["inbox", "ack", "--help"],
            vec![
                "--file",
                "--idempotency-key",
                "--json",
                "does not replay ack receipts",
            ],
        ),
        (
            vec!["lease", "list", "--help"],
            vec!["<SESSION>", "--json", "without acquiring"],
        ),
        (
            vec!["lease", "acquire", "--help"],
            vec![
                "<SESSION>",
                "--file",
                "--idempotency-key",
                "--json",
                "objective",
            ],
        ),
        (
            vec!["lease", "release", "--help"],
            vec![
                "<SESSION>",
                "<OBJECT>",
                "--file",
                "--idempotency-key",
                "--json",
                "empty object",
            ],
        ),
        (
            vec!["lease", "challenge", "--help"],
            vec![
                "<SESSION>",
                "<OBJECT>",
                "--file",
                "--idempotency-key",
                "--json",
                "checks eligibility",
            ],
        ),
    ] {
        let output = invoke(&args).output;
        assert!(output.status.success());
        assert!(output.stderr.is_empty());
        let help = String::from_utf8_lossy(&output.stdout)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        for text in expected {
            assert!(help.contains(text), "missing help: {text}");
        }
    }
}

#[test]
fn malformed_recovery_inputs_fail_before_consulting_credentials_or_private_files() {
    for (args, expected) in [
        (
            vec!["inbox", "list", "--since", "9007199254740992"],
            "JavaScript-safe",
        ),
        (vec!["inbox", "list", "--limit", "101"], "1 to 100"),
        (vec!["inbox", "list", "--limit", "0"], "1 to 100"),
        (
            vec!["lease", "list", "private-canary/path"],
            "path component",
        ),
        (
            vec![
                "lease",
                "acquire",
                "private-canary/path",
                "--file",
                "private-file-canary.json",
                "--idempotency-key",
                "private-key-canary",
            ],
            "path component",
        ),
        (
            vec![
                "lease",
                "release",
                "S-1",
                "private-canary/path",
                "--file",
                "private-file-canary.json",
                "--idempotency-key",
                "private-key-canary",
            ],
            "path component",
        ),
        (
            vec![
                "lease",
                "challenge",
                "private-canary/path",
                "C-1",
                "--file",
                "private-file-canary.json",
                "--idempotency-key",
                "private-key-canary",
            ],
            "path component",
        ),
        (
            vec![
                "lease",
                "challenge",
                "S-1",
                "private-canary?query",
                "--file",
                "private-file-canary.json",
                "--idempotency-key",
                "private-key-canary",
            ],
            "path component",
        ),
        (
            vec!["pack", "S-1", "--since", "9007199254740992"],
            "JavaScript-safe",
        ),
        (
            vec!["pack", "S-1", "--profile", "full", "--after", "1"],
            "requires",
        ),
        (
            vec!["workshop", "list", "private-canary/path"],
            "path component",
        ),
        (
            vec!["workshop", "list", "S-1", "--limit", "101"],
            "1 to 100",
        ),
    ] {
        for token in [None, Some("private-token-canary\r\nx:bad")] {
            let mut command = binary();
            command.args(&args);
            if let Some(token) = token {
                command.env("ASIMP_TOKEN", token);
            }
            let output = command.output().unwrap();
            assert_eq!(output.status.code(), Some(2));
            assert!(output.stdout.is_empty());
            let error = String::from_utf8_lossy(&output.stderr);
            assert!(
                error.contains(expected),
                "expected local validation: {expected}"
            );
            assert!(!error.contains("ASIMP_TOKEN"));
            assert!(!error.contains("keychain"));
            assert!(!error.contains("canary"));
            assert!(!error.contains("9007199254740992"));
            assert!(!error.contains("Cannot read --file"));
        }
    }
}

#[test]
fn recovery_commands_validate_the_origin_before_token_selection() {
    for args in [vec!["inbox", "list"], vec!["lease", "list", "S-1"]] {
        for origin in [
            "http://private-origin-canary.test",
            "https://private-user-canary:private-token-canary@example.test",
            "https://example.test/private-path-canary",
        ] {
            let output = binary()
                .args([vec!["--origin", origin], args.clone()].concat())
                .output()
                .unwrap();
            assert_eq!(output.status.code(), Some(2));
            assert!(output.stdout.is_empty());
            let error = String::from_utf8_lossy(&output.stderr);
            assert!(error.contains("origin"));
            assert!(!error.contains("ASIMP_TOKEN"));
            assert!(!error.contains("keychain"));
            assert!(!error.contains("canary"));
        }
    }
}

#[test]
fn artifact_transfers_expose_required_arguments_and_explicit_authorization_recovery() {
    for operation in ["upload", "resume"] {
        let output = invoke(&["artifact", operation, "--help"]).output;
        assert!(output.status.success());
        let help = String::from_utf8_lossy(&output.stdout);
        for flag in ["--file", "--idempotency-key", "--json"] {
            assert!(help.contains(flag));
        }
        if operation == "upload" {
            for choice in ["--encoding", "text", "lake-archive"] {
                assert!(help.contains(choice));
            }
        } else {
            assert!(help.contains("--session"));
            assert!(help.contains("--expected-generation"));
        }
    }
    for args in [
        vec!["artifact", "upload", "S-AAAAAAAAAAAAAAAAAAAAAAAAAA"],
        vec!["artifact", "resume", "AU-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
        vec![
            "artifact",
            "resume",
            "AU-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "--file",
            "artifact",
            "--idempotency-key",
            "key",
            "--session",
            "S-AAAAAAAAAAAAAAAAAAAAAAAAAA",
        ],
        vec![
            "artifact",
            "resume",
            "AU-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "--file",
            "artifact",
            "--idempotency-key",
            "key",
            "--expected-generation",
            "0",
        ],
    ] {
        let output = invoke(&args).output;
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
    }
}

#[test]
fn artifact_transfer_preflight_and_missing_credentials_make_no_http_requests() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let origin = format!("https://{}", listener.local_addr().unwrap());
    let marker = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let file_path = std::env::temp_dir().join(format!("asimp-artifact-private-canary-{marker}"));
    let mut options = std::fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&file_path).unwrap();
    std::io::Write::write_all(
        &mut file,
        b"theorem transfer_example : True := by trivial\n",
    )
    .unwrap();
    drop(file);
    let file_name = file_path.to_str().unwrap();
    let upload = vec![
        "artifact",
        "upload",
        "S-AAAAAAAAAAAAAAAAAAAAAAAAAA",
        "--file",
        file_name,
        "--encoding",
        "text",
        "--idempotency-key",
        "test-upload",
    ];
    let resume = vec![
        "artifact",
        "resume",
        "AU-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "--file",
        file_name,
        "--idempotency-key",
        "test-resume",
    ];
    for args in [&upload, &resume] {
        for token in [None, Some(""), Some("private-token-canary\r\nx:bad")] {
            let mut command = binary();
            command.args(["--origin", origin.as_str()]).args(args);
            if let Some(token) = token {
                command.env("ASIMP_TOKEN", token);
            }
            let output = command.output().unwrap();
            assert_eq!(output.status.code(), Some(2));
            assert!(output.stdout.is_empty());
            let error = String::from_utf8_lossy(&output.stderr);
            assert!(error.contains("active Fellow credential"));
            assert!(!error.contains("canary"));
        }
    }
    for (args, expected) in [
        (
            vec![
                "artifact",
                "upload",
                "private-session-canary/path",
                "--file",
                file_name,
                "--encoding",
                "text",
                "--idempotency-key",
                "key",
            ],
            "canonical owned session",
        ),
        (
            vec![
                "artifact",
                "resume",
                "private-upload-canary/path",
                "--file",
                file_name,
                "--idempotency-key",
                "key",
            ],
            "AU- upload ID",
        ),
        (
            vec![
                "artifact",
                "resume",
                "AU-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "--file",
                file_name,
                "--idempotency-key",
                "private key canary",
            ],
            "--idempotency-key",
        ),
        (
            vec![
                "artifact",
                "upload",
                "S-AAAAAAAAAAAAAAAAAAAAAAAAAA",
                "--file",
                "private-missing-file-canary",
                "--encoding",
                "text",
                "--idempotency-key",
                "key",
            ],
            "Cannot inspect --file",
        ),
    ] {
        let output = binary()
            .args(["--origin", origin.as_str()])
            .args(args)
            .env("ASIMP_TOKEN", "private-token-canary\r\nx:bad")
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(
            error.contains(expected),
            "expected artifact preflight: {expected}"
        );
        assert!(!error.contains("canary"));
        assert!(!error.contains("active Fellow credential"));
    }
    match listener.accept() {
        Err(error) => assert_eq!(error.kind(), std::io::ErrorKind::WouldBlock),
        Ok(_) => panic!("artifact preflight or missing credentials opened a network connection"),
    }
}
