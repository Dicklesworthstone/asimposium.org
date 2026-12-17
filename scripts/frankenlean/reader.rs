//! One checker invocation per local replay. Keep the graph in the guest:
//! serializing every edge exhausts the host's output budget on Nat.mod_lt.
#![forbid(unsafe_code)]
// The public browse summary omits the proof body flag and type. Compile the
// exact pinned library as a module to reuse its crate-visible decoder unchanged.
#[path = "src/crates/fln-wasm/src/lib.rs"]
#[allow(dead_code, unused_imports)]
mod upstream;
use fln_checker::environment::DefinitionSafety;
use fln_checker::wire::{ExprId, ExprNode, LevelId, LevelNode, WireExpr};
use fln_core::name::Name;
use fln_core::name::identifier::to_identifier_string;
use std::collections::BTreeSet;
use std::fmt::Write;
use std::io::{self, Read};
use std::process::ExitCode;
pub(crate) use upstream::*;

const BYTES: u64 = 64 * 1024 * 1024;

// Only strings from the checked index are interpolated. Do not use Rust debug
// formatting for Lean names (its escapes need not be valid JSON).
fn quoted(name: &Name) -> String {
    quote(&name.to_display_string())
}

fn quote(value: &str) -> String {
    let mut s = String::new();
    push_json_str(&mut s, value);
    s
}

fn names(values: &[Name]) -> String {
    values.iter().map(quoted).collect::<Vec<_>>().join(",")
}

// An explicit, bounded view of simple kernel terms. Preserve the types,
// argument order, universe levels and binder styles. Never invent notation
// for terms we cannot display. The type digest covers the whole expression.
struct Printer<'a> {
    term: &'a WireExpr,
    remaining: usize,
}

impl Printer<'_> {
    fn level(&mut self, id: LevelId, depth: u32) -> Option<String> {
        self.remaining = self.remaining.checked_sub(1)?;
        let next = depth.checked_sub(1)?;
        match self.term.levels().get(id.index())? {
            LevelNode::Zero => Some("0".into()),
            LevelNode::Succ(id) => Some(format!("succ({})", self.level(*id, next)?)),
            _ => None,
        }
    }

    fn expr(&mut self, id: ExprId, depth: u32, scope: u32) -> Option<String> {
        self.remaining = self.remaining.checked_sub(1)?;
        let next = depth.checked_sub(1)?;
        let text = match self.term.node(id)? {
            ExprNode::Bound { index } => format!("v{}", scope.checked_sub(index.checked_add(1)?)?),
            ExprNode::Constant { name, levels } => {
                let mut name = format!(
                    "@{}",
                    to_identifier_string(&wire_name_to_core(name), 256).ok()?
                );
                if !levels.is_empty() {
                    let args = levels
                        .iter()
                        .map(|id| self.level(*id, next))
                        .collect::<Option<Vec<_>>>()?;
                    write!(&mut name, ".{{{}}}", args.join(",")).ok()?;
                }
                name
            }
            ExprNode::Apply { function, argument } => format!(
                "({} {})",
                self.expr(*function, next, scope)?,
                self.expr(*argument, next, scope)?
            ),
            ExprNode::Forall {
                binder_type,
                body,
                style,
                ..
            } => format!(
                "∀ ({style:?} v{scope} : {}),\n{}",
                self.expr(*binder_type, next, scope)?,
                self.expr(*body, next, scope + 1)?
            ),
            ExprNode::NatLiteral { limbs_le } => match limbs_le.as_slice() {
                [] => "0".into(),
                [n] => n.to_string(),
                _ => return None,
            },
            _ => return None,
        };
        (text.len() <= 8192).then_some(text)
    }
}

fn target(index: &CapsuleBrowser, decoded: &DecodedCapsule, query: &str) -> String {
    let name = Name::from_components(query.split('.'));
    let Some(item) = index.get_declaration(&name) else {
        return "null".into();
    };
    let mut count = 0;
    let mut details = None;
    // Browse retains one preferred row per name. Check the pre-index rows as
    // well, so a repeated name or erased body is visible even in a premise.
    let closure = index.dependency_closure(&name, 512, 64);
    let reachable: BTreeSet<_> = closure
        .as_ref()
        .map(|s| s.nodes.iter().map(|n| &n.name).collect())
        .unwrap_or_default();
    let mut seen = BTreeSet::new();
    let mut incomplete = BTreeSet::new();
    for module in &decoded.modules {
        for entry in &module.constants {
            let current = wire_name_to_core(entry.name());
            let d = entry.declaration();
            if reachable.contains(&current)
                && (!seen.insert(current.clone())
                    || d.has_elided_theorem_body()
                    || d.definition_body()
                        .is_some_and(|body| body.safety() == DefinitionSafety::Partial))
            {
                incomplete.insert(current.clone());
            }
            if current != name {
                continue;
            }
            count += 1;
            if module.name != item.module || entry.reading_digest() != item.reading_digest {
                continue;
            }
            let term = d.type_();
            let rendered = Printer {
                term,
                remaining: 512,
            }
            .expr(term.root(), 64, 0);
            details = Some(format!(
                r#""body_present":{},"type_digest":"{}","kernel_type":{}"#,
                d.body_value().is_some() && !d.has_elided_theorem_body(),
                fln_checker::reading::expr_digest(term).to_hex(),
                rendered.map_or_else(|| "null".into(), |s| quote(&s))
            ));
        }
    }
    let Some(details) = details else {
        return "null".into();
    };
    let dependencies = match closure {
        Ok(slice) => {
            let unsafe_names: Vec<_> = slice
                .nodes
                .iter()
                .filter(|node| {
                    index
                        .get_declaration(&node.name)
                        .is_some_and(|d| d.is_unsafe)
                })
                .map(|node| node.name.clone())
                .collect();
            format!(
                r#"{{"nodes":{},"edges":{},"axioms":[{}],"external":[{}],"unsafe":[{}],"incomplete":[{}]}}"#,
                slice.nodes.len(),
                slice.edges.len(),
                names(&slice.axioms_in_slice),
                names(&slice.external_references),
                names(&unsafe_names),
                names(&incomplete.into_iter().collect::<Vec<_>>())
            )
        }
        Err(_) => "null".into(),
    };
    format!(
        r#"{{"name":{},"module":{},"kind":"{}","unsafe":{},"levels":[{}],"reading_digest":"{}","occurrences":{count},{details},"dependencies":{}}}"#,
        quoted(&item.name),
        quoted(&item.module),
        item.kind.as_str(),
        item.is_unsafe,
        names(&item.level_params),
        item.reading_digest.to_hex(),
        dependencies
    )
}

fn main() -> ExitCode {
    let mut input = Vec::new();
    // Host prefixes the fixed-length name field with its byte length.
    if io::stdin()
        .take(BYTES + 162)
        .read_to_end(&mut input)
        .is_err()
        || input.is_empty()
    {
        return ExitCode::from(3);
    }
    let offset = 1 + usize::from(input[0]);
    if offset > 161 || input.len() <= offset || input.len() - offset > BYTES as usize {
        return ExitCode::from(3);
    }
    let Ok(query) = std::str::from_utf8(&input[1..offset]) else {
        return ExitCode::from(3);
    };
    let budget = VerificationBudget {
        max_declarations: 100_000,
        max_payload_bytes: BYTES,
        max_steps: 100_000_000,
    };
    let checked = inspect_flnpack_capsule(&input[offset..], budget);
    let verdict = checked.verdict;
    let mut extra = String::new();
    // Indexing can also succeed on rejected capsules. Never export their rows.
    if let Some(index) = checked.browser.filter(|_| verdict.is_accepted()) {
        let binding = index.binding();
        extra = format!(
            r#","roots":{{"base":"{}","result":"{}","receipt":"{}"}},"target":{}"#,
            binding.base_root.to_hex(),
            binding.result_root.to_hex(),
            binding.capsule_receipt_id.to_hex(),
            decode_flnpack_capsule(&input[offset..], budget)
                .map_or_else(|_| "null".into(), |decoded| target(&index, &decoded, query))
        );
    }
    println!(r#"{{"verdict":{}{}}}"#, verdict.to_json(), extra);
    ExitCode::from(verdict.exit_code())
}
