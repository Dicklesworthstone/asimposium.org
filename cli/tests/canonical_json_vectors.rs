//! The Rust consumer of the shared canonical-JSON golden vectors (bead
//! asimposiumorg-phg): the same file the Worker's TypeScript codec is tested
//! against, so the two implementations cannot drift apart silently.

mod common;

use asimp::canonical_json::canonical_json;
use common::{Difference, require_none};
use serde_json::Value;

// A byte-identical copy of packages/contracts/test/fixtures/canonical-json.vectors.json
// (the crate builds in isolation); packages/contracts/test/unit/canonical-json.test.ts
// fails if the two drift.
const VECTORS: &str = include_str!("fixtures/canonical-json.vectors.json");

#[test]
fn every_golden_vector_matches_or_is_reported_skipped() {
    let doc: Value = serde_json::from_str(VECTORS).expect("vectors file parses");
    let vectors = doc["vectors"].as_array().expect("vectors array");
    let mut checked = 0;
    let mut skipped = Vec::new();
    let mut differences = Vec::new();
    for vector in vectors {
        let id = vector["id"].as_str().expect("vector id");
        let requires: Vec<&str> = vector["requires"]
            .as_array()
            .map(|items| items.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        // serde_json refuses lone surrogates, so that capability is absent here.
        if requires.contains(&"lone-surrogates") {
            skipped.push(id.to_string());
            continue;
        }
        let expected = vector["canonical"].as_str().expect("canonical");
        // The canonical text is a fixed point, so it is a second input.
        for input in [vector["input"].as_str().expect("input"), expected] {
            let value: Value =
                serde_json::from_str(input).unwrap_or_else(|_| panic!("{id}: input parses"));
            let output = canonical_json(&value).unwrap_or_else(|_| panic!("{id}: is written"));
            if output != expected {
                let difference = Difference {
                    primitive: "canonical-json",
                    vector: id,
                    rule: "cli/src/canonical_json.rs canonical_json",
                    input,
                    expected,
                    output: &output,
                };
                differences.push(difference.line());
            }
        }
        checked += 1;
    }
    require_none(&differences);
    assert!(checked >= 10, "vectors checked: {checked}");
    // Skips are reported, never silent.
    println!("canonical-json vectors: checked {checked}, skipped {skipped:?}");
    assert_eq!(skipped, vec!["lone-surrogate-escaped".to_string()]);
}
