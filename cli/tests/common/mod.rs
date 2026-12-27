//! What a golden-vector test says when the client answers a vector differently (OPS.2a): the
//! vector, the rule, digests and the one place where the two texts part. It never prints a text,
//! because a later vector may hold something that must not stand in a log. The same record comes
//! from packages/contracts/src/diagnostics.ts (vectorDiagnostic) for the TypeScript readers.

use asimp::validate::sha256_hex;
use serde_json::json;

pub struct Difference<'a> {
    /// Such as `canonical-json` or `identifier/claim`.
    pub primitive: &'a str,
    pub vector: &'a str,
    /// The place in this repository that states the rule.
    pub rule: &'a str,
    pub input: &'a str,
    pub expected: &'a str,
    pub output: &'a str,
}

impl Difference<'_> {
    pub fn line(&self) -> String {
        let expected: Vec<char> = self.expected.chars().collect();
        let output: Vec<char> = self.output.chars().collect();
        let at = expected
            .iter()
            .zip(&output)
            .take_while(|(left, right)| left == right)
            .count();
        let name = |text: &[char]| {
            text.get(at).map_or_else(
                || "end".to_owned(),
                |character| format!("U+{:04X}", u32::from(*character)),
            )
        };
        let digest = |text: &str| format!("sha256:{}", sha256_hex(text.as_bytes()));
        json!({
            "tool": "asimp",
            "tool_version": env!("CARGO_PKG_VERSION"),
            "status": "invalid",
            "code": "VECTOR_MISMATCH",
            "primitive": self.primitive,
            "vector": self.vector,
            "rule": self.rule,
            "input_digest": digest(self.input),
            "expected_digest": digest(self.expected),
            "output_digest": digest(self.output),
            "first_difference": {
                "at": at,
                "expected": name(&expected),
                "output": name(&output),
                "expected_length": expected.len(),
                "output_length": output.len(),
            },
            "reproduce": "cargo test --manifest-path cli/Cargo.toml --locked",
        })
        .to_string()
    }
}

/// Fails with one line for each difference, at most ten.
pub fn require_none(differences: &[String]) {
    let shown = &differences[..differences.len().min(10)];
    assert!(
        differences.is_empty(),
        "{} vectors differ\n{}",
        differences.len(),
        shown.join("\n")
    );
}
