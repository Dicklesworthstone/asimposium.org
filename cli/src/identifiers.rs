//! The identifiers that the client checks itself, before it puts one into an address or believes
//! an answer. packages/contracts/src/identifiers.ts states the grammar of every kind. Both sides
//! are tested with the same list (cli/tests/identifier_vectors.rs).

use std::ops::RangeInclusive;

/// A drawn identifier uses Crockford's base 32, which has no I, L, O or U.
fn is_drawn(text: &str, prefix: &str) -> bool {
    text.strip_prefix(prefix).is_some_and(|rest| {
        (1..=78).contains(&rest.len())
            && rest.bytes().all(|byte| {
                (byte.is_ascii_uppercase() && !b"ILOU".contains(&byte)) || byte.is_ascii_digit()
            })
    })
}

/// An identifier that may hold words, with single hyphens between them.
fn is_worded(text: &str, prefix: &str, length: RangeInclusive<usize>) -> bool {
    text.strip_prefix(prefix).is_some_and(|rest| {
        length.contains(&rest.len())
            && !rest.starts_with('-')
            && !rest.contains("--")
            && rest
                .bytes()
                .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'-')
    })
}

pub fn is_problem_id(text: &str) -> bool {
    is_worded(text, "P-", 2..=31)
}

pub fn is_conflict_id(text: &str) -> bool {
    is_worded(text, "CF-", 1..=41)
}

pub fn is_question_id(text: &str) -> bool {
    is_worded(text, "Q-", 1..=41)
}

pub fn is_evidence_id(text: &str) -> bool {
    is_drawn(text, "E-")
}

pub fn is_review_id(text: &str) -> bool {
    is_drawn(text, "R-")
}

pub fn is_session_id(text: &str) -> bool {
    text.strip_prefix("S-").is_some_and(|rest| {
        rest.len() == 26 && rest.bytes().all(|byte| byte.is_ascii_alphanumeric())
    })
}
