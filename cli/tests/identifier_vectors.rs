//! The Rust reader of the shared identifier vectors (bead asimposiumorg-phg). The client judges a
//! body by the patterns of the published schemas, and an address by src/identifiers.rs. This test
//! proves that both read an identifier as the Worker does, for example at a line feed after it,
//! at digits outside ASCII and at two hyphens in a row.

mod common;

use asimp::identifiers;
use common::{Difference, require_none};
use serde_json::{Value, json};

// A byte-identical copy of packages/contracts/test/fixtures/identifiers.vectors.json;
// packages/contracts/test/unit/identifiers.test.ts fails if the two drift.
const VECTORS: &str = include_str!("fixtures/identifiers.vectors.json");

fn by_pattern(kind: &str, pattern: &str) -> impl Fn(&str) -> bool {
    let schema = json!({ "type": "string", "pattern": pattern });
    let validator = jsonschema::draft202012::new(&schema)
        .unwrap_or_else(|_| panic!("the pattern of {kind} does not compile"));
    move |text| validator.is_valid(&json!(text))
}

/// One line for each vector of this kind that the reader answers differently.
fn differences(
    kind: &str,
    rule: &str,
    reads: impl Fn(&str) -> bool,
    vectors: &[Value],
) -> Vec<String> {
    let word = |valid: bool| if valid { "accepted" } else { "refused" };
    let mut lines = Vec::new();
    let mut seen = [0, 0];
    for vector in vectors.iter().filter(|vector| vector["kind"] == *kind) {
        let valid = vector["valid"].as_bool().expect("valid");
        seen[usize::from(valid)] += 1;
        let text = vector["text"].as_str().expect("text");
        let accepted = reads(text);
        if accepted != valid {
            let difference = Difference {
                primitive: &format!("identifier/{kind}"),
                vector: vector["id"].as_str().expect("id"),
                rule,
                input: text,
                expected: word(valid),
                output: word(accepted),
            };
            lines.push(difference.line());
        }
    }
    assert!(seen[0] > 0 && seen[1] > 0, "{kind} has too few vectors");
    lines
}

const PATTERNS: &str = "packages/contracts/src/identifiers.ts IDENTIFIER_PATTERNS";

type Check = fn(&str) -> bool;

#[test]
fn the_schema_engine_takes_and_refuses_what_the_vectors_say() {
    let file: Value = serde_json::from_str(VECTORS).expect("the vector file is JSON");
    let patterns = file["patterns"].as_object().expect("patterns");
    let vectors = file["vectors"].as_array().expect("vectors");
    assert!(patterns.len() >= 20, "kinds checked: {}", patterns.len());
    let mut lines = Vec::new();
    for (kind, pattern) in patterns {
        let pattern = pattern.as_str().expect("pattern");
        // The published schemas state the end of the text a second time.
        for pattern in [pattern, &format!("{pattern}(?![\\s\\S])")] {
            lines.extend(differences(
                kind,
                PATTERNS,
                by_pattern(kind, pattern),
                vectors,
            ));
        }
    }
    require_none(&lines);
}

#[test]
fn the_checks_of_an_address_take_and_refuse_what_the_vectors_say() {
    let file: Value = serde_json::from_str(VECTORS).expect("the vector file is JSON");
    let vectors = file["vectors"].as_array().expect("vectors");
    let checks: [(&str, Check); 6] = [
        ("problem", identifiers::is_problem_id),
        ("conflict", identifiers::is_conflict_id),
        ("question", identifiers::is_question_id),
        ("evidence", identifiers::is_evidence_id),
        ("review", identifiers::is_review_id),
        ("session", identifiers::is_session_id),
    ];
    let lines: Vec<String> = checks
        .into_iter()
        .flat_map(|(kind, check)| differences(kind, "cli/src/identifiers.rs", check, vectors))
        .collect();
    require_none(&lines);
}

#[test]
fn a_difference_names_the_vector_and_never_its_text() {
    let vectors = [
        json!({ "id": "claim/first", "kind": "claim", "text": "C-1", "valid": true }),
        json!({ "id": "claim/word", "kind": "claim", "text": "C-SECRET", "valid": false }),
    ];
    let lines = differences("claim", PATTERNS, by_pattern("claim", "^C-"), &vectors);
    assert_eq!(lines.len(), 1);
    assert!(!lines[0].contains("SECRET"));
    let line: Value = serde_json::from_str(&lines[0]).expect("a line is JSON");
    assert_eq!(line["code"], "VECTOR_MISMATCH");
    assert_eq!(line["primitive"], "identifier/claim");
    assert_eq!(line["vector"], "claim/word");
    assert_eq!(
        line["first_difference"],
        json!({
            "at": 0, "expected": "U+0072", "output": "U+0061",
            "expected_length": 7, "output_length": 8,
        })
    );
    let digest = line["input_digest"].as_str().expect("digest");
    assert!(digest.starts_with("sha256:") && digest.len() == 71);
}
