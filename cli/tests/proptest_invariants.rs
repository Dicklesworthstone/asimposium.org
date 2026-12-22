//! Property-based shrinking invariants for `asimp` (M-02 / asimposiumorg-rc1217-pbt-shrinking-differential-suites-y98i).
//!
//! Exercises `canonical_json`, P7 credential scrubbing (`scrub`), and bundled
//! contract validation (`validate_bundled`) under deterministic `proptest`
//! shrinking with zero production binary overhead (`[dev-dependencies]` only,
//! `default-features = false, features = ["std"]` so no regex crate bloat is added).

use asimp::{
    canonical_json::canonical_json,
    scrub::{scan_body_for_secrets, scan_field_for_credentials},
    validate::validate_bundled,
};
use proptest::prelude::*;
use serde_json::{Map, Value, json};

fn chars_from(
    alphabet: &'static [u8],
    range: std::ops::Range<usize>,
) -> impl Strategy<Value = String> {
    let chars: Vec<char> = alphabet.iter().copied().map(char::from).collect();
    prop::collection::vec(prop::sample::select(chars), range).prop_map(|v| v.into_iter().collect())
}

fn arb_ident() -> impl Strategy<Value = String> {
    (
        chars_from(
            b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_",
            1..2,
        ),
        chars_from(
            b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-",
            0..10,
        ),
    )
        .prop_map(|(head, tail)| format!("{head}{tail}"))
}

fn arb_json_string() -> impl Strategy<Value = String> {
    chars_from(
        b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _.,:;!?/\\\"'\n\r\t-",
        0..32,
    )
}

fn arb_json_scalar() -> impl Strategy<Value = Value> {
    prop_oneof![
        Just(Value::Null),
        any::<bool>().prop_map(Value::Bool),
        (-1_000_000i64..=1_000_000i64).prop_map(|n| Value::Number(n.into())),
        arb_json_string().prop_map(Value::String),
    ]
}

fn arb_json_value() -> impl Strategy<Value = Value> {
    arb_json_scalar().prop_recursive(2, 16, 4, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 0..4).prop_map(Value::Array),
            prop::collection::vec((arb_ident(), inner), 0..5).prop_map(|pairs| {
                let mut map = Map::new();
                for (k, v) in pairs {
                    map.insert(k, v);
                }
                Value::Object(map)
            }),
        ]
    })
}

fn arb_benign_text() -> impl Strategy<Value = String> {
    chars_from(
        b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,;:!?()\n\t-",
        0..40,
    )
}

fn arb_alnum(len: usize) -> impl Strategy<Value = String> {
    chars_from(
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
        len..(len + 1),
    )
}

fn arb_upper_alnum(len: usize) -> impl Strategy<Value = String> {
    chars_from(b"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", len..(len + 1))
}

fn arb_crockford_ulid_26() -> impl Strategy<Value = String> {
    chars_from(b"0123456789ABCDEFGHJKMNPQRSTVWXYZ", 26..27)
}

fn arb_sentence() -> impl Strategy<Value = String> {
    (
        chars_from(b"ABCDEFGHIJKLMNOPQRSTUVWXYZ", 1..2),
        chars_from(b"abcdefghijklmnopqrstuvwxyz0123456789 ", 14..54),
    )
        .prop_map(|(head, body)| format!("{head}{body}."))
}

fn arb_secret_needle() -> impl Strategy<Value = String> {
    prop_oneof![
        arb_alnum(32).prop_map(|s| format!("asimp_ag_{s}")),
        arb_alnum(36).prop_map(|s| format!("ghp_{s}")),
        arb_upper_alnum(16).prop_map(|s| format!("AKIA{s}")),
        arb_alnum(32).prop_map(|s| format!("sk-ant-api03-{s}")),
        Just("-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----".to_string()),
    ]
}

fn arb_conjecture_kind() -> impl Strategy<Value = &'static str> {
    prop::sample::select(vec![
        "conjecture",
        "theorem-attempt",
        "counterexample-claim",
        "bound",
        "theorem",
        "counterexample",
    ])
}

fn arb_authoritative_field() -> impl Strategy<Value = &'static str> {
    prop::sample::select(vec![
        "disposition",
        "proved",
        "is_proved",
        "confidence",
        "certificate",
        "verified",
        "is_verified",
    ])
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 100,
        max_shrink_iters: 500,
        failure_persistence: None,
        .. ProptestConfig::default()
    })]

    /// Canonical JSON round-trips losslessly, is idempotent, and is invariant
    /// under arbitrary object key insertion permutations.
    #[test]
    fn canonical_json_round_trip_and_key_order_invariance(
        pairs in prop::collection::vec((arb_ident(), arb_json_value()), 0..8)
    ) {
        let mut forward = Map::new();
        for (k, v) in &pairs {
            forward.insert(k.clone(), v.clone());
        }
        let mut deduped: Vec<(String, Value)> =
            forward.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        deduped.reverse();
        let mut reversed = Map::new();
        for (k, v) in deduped {
            reversed.insert(k, v);
        }

        let val_fwd = Value::Object(forward);
        let val_rev = Value::Object(reversed);
        let c_fwd = canonical_json(&val_fwd).expect("canonical_json forward");
        let c_rev = canonical_json(&val_rev).expect("canonical_json reversed");
        prop_assert_eq!(&c_fwd, &c_rev, "key insertion order must not change canonical bytes");

        let reparsed: Value = serde_json::from_str(&c_fwd).expect("canonical output must be valid JSON");
        prop_assert_eq!(&reparsed, &val_fwd, "canonical JSON must round-trip losslessly");
        let c_again = canonical_json(&reparsed).expect("second canonical_json");
        prop_assert_eq!(&c_again, &c_fwd, "canonical_json must be idempotent");
    }

    /// P7 credential/secret scanner never misses known secret token patterns
    /// wrapped in arbitrary benign prose or JSON strings.
    #[test]
    fn scrub_never_misses_embedded_secret_needles(
        prefix in arb_benign_text(),
        secret in arb_secret_needle(),
        suffix in arb_benign_text(),
    ) {
        let combined = format!("{prefix} {secret} {suffix}");
        let body_findings = scan_body_for_secrets(&combined);
        let field_findings = scan_field_for_credentials("body_md", &combined);
        prop_assert!(
            !body_findings.is_empty() || !field_findings.is_empty(),
            "P7 scanner missed embedded secret needle (len={})",
            secret.len()
        );
    }

    /// Valid generated promote requests pass `validate_bundled`, while injecting
    /// any P2/P4 authoritative field or removing P3 falsifier is always refused.
    #[test]
    fn validate_promote_enforces_p2_p3_p4_mechanically(
        kind in arb_conjecture_kind(),
        statement in arb_sentence(),
        falsifier in arb_sentence(),
        auth_field in arb_authoritative_field(),
        ws_ulid in arb_crockford_ulid_26(),
    ) {
        let workshop_id = format!("W-{ws_ulid}");
        let valid_doc = json!({
            "workshop_id": workshop_id,
            "kind": kind,
            "statement": statement,
            "falsifier": falsifier,
        });
        let valid_raw = serde_json::to_string(&valid_doc).unwrap();
        let ok = validate_bundled("promote", &valid_raw, false).expect("valid promote lookup");
        prop_assert!(
            ok.valid,
            "valid promote payload unexpectedly rejected: code={:?} pointers={:?}",
            ok.code,
            ok.pointers
        );
        prop_assert!(ok.canonical_sha256.is_some());

        // P2/P4 mutation: inject forbidden authoritative field.
        let mut auth_mut = valid_doc.clone();
        auth_mut
            .as_object_mut()
            .unwrap()
            .insert(auth_field.to_string(), json!("proved"));
        let auth_raw = serde_json::to_string(&auth_mut).unwrap();
        let refused_auth = validate_bundled("promote", &auth_raw, false).expect("auth mutation lookup");
        prop_assert!(!refused_auth.valid, "authoritative field `{auth_field}` must be rejected");
        prop_assert_eq!(refused_auth.code, Some("SCHEMA_INVALID"));
        prop_assert_eq!(refused_auth.rule, Some("P2/P4"));

        // P3 mutation: drop falsifier from conjecture-class claim.
        let mut p3_mut = valid_doc.clone();
        p3_mut.as_object_mut().unwrap().remove("falsifier");
        let p3_raw = serde_json::to_string(&p3_mut).unwrap();
        let refused_p3 = validate_bundled("promote", &p3_raw, false).expect("p3 mutation lookup");
        prop_assert!(
            !refused_p3.valid,
            "conjecture-class `{kind}` without falsifier must be rejected"
        );
        prop_assert_eq!(refused_p3.code, Some("MISSING_FALSIFIER"));
        prop_assert_eq!(refused_p3.rule, Some("P3"));
    }
}
