import { expect, test } from "bun:test";
import {
  ClaimRevisionSchema,
  DirectClaimRequestSchema,
  EvidenceRequestSchema,
  HypothesisRequestSchema,
} from "@asimposium/contracts";
import {
  planSessionClosePublications,
  type SessionClosePublication,
  SessionClosePublicationError,
} from "../../src/sessions/session-close-publications.ts";

function pin(label: string, version = 1) {
  return {
    workshopId: `W-${label.padEnd(26, "0")}`,
    version,
    publicationDigest: "a".repeat(64),
  };
}

function reference(publication: SessionClosePublication, version = publication.pin.version) {
  return `workshop:${publication.pin.workshopId}@${version}`;
}

function claim(): Extract<SessionClosePublication, { kind: "create" }> {
  const source = pin("claim", 3);
  const data = DirectClaimRequestSchema.parse({
    kind: "definition",
    statement: "An odd integer has the form 2k + 1 for an integer k.",
    workshop_id: source.workshopId,
    expected_workshop_version: source.version,
  });
  return { kind: "create", pin: source, publicationJson: JSON.stringify(data), data };
}

function hypothesis(
  label = "hypothesis",
): Extract<SessionClosePublication, { kind: "hypothesis" }> {
  const data = HypothesisRequestSchema.parse({
    route: "Reduce odd squares to four residue classes.",
    mechanism: "Square each residue modulo eight.",
    falsifier: "An odd residue whose square is not one.",
    origin: "proposed",
    body_md: "Inspect all four odd residues.",
  });
  return { kind: "hypothesis", pin: pin(label), publicationJson: JSON.stringify(data), data };
}

function revision(): Extract<SessionClosePublication, { kind: "revise" }> {
  const data = ClaimRevisionSchema.parse({
    claim_id: "C-4",
    base_version: 7,
    kind: "definition",
    statement: "An odd residue class is represented by an odd integer modulo eight.",
  });
  return { kind: "revise", pin: pin("revision", 2), revisionJson: JSON.stringify(data), data };
}

function evidence(
  target: string,
  options: { kind?: "claim" | "hypothesis"; version?: number; selected?: string } = {},
): Extract<SessionClosePublication, { kind: "evidence" }> {
  const data = EvidenceRequestSchema.parse({
    bears_on_kind: options.kind ?? "claim",
    bears_on_id: target,
    ...((options.kind ?? "claim") === "claim" ? { bears_on_version: options.version ?? 1 } : {}),
    direction: "informs",
    kind: "argument",
    source: { kind: "model_memory" },
    mode: "exploratory",
    body_md: `Private reference spelling in authored prose stays exact: ${target}`,
    ...(options.selected === undefined ? {} : { selected_hypothesis_id: options.selected }),
  });
  return { kind: "evidence", pin: pin("evidence"), publicationJson: JSON.stringify(data), data };
}

function refused(
  publications: readonly SessionClosePublication[],
  code: SessionClosePublicationError["code"],
) {
  expect(() => planSessionClosePublications(publications)).toThrow(
    new SessionClosePublicationError(code),
  );
}

test("close orders claim and hypothesis predecessors while retaining source bytes and receipt positions", () => {
  const target = claim();
  const route = hypothesis();
  const observation = evidence(reference(target), { selected: reference(route) });
  const publications = [observation, target, route];
  const before = JSON.stringify(publications);
  const plan = planSessionClosePublications(publications);

  expect(plan.map((member) => member.selectionIndex)).toEqual([1, 2, 0]);
  expect(plan[2]?.causedByWorkshopIds).toEqual([target.pin.workshopId, route.pin.workshopId]);
  expect(plan[2]?.publication).toBe(observation);
  expect(JSON.stringify(publications)).toBe(before);
});

test("both hypothesis fields imply one deduplicated causal predecessor", () => {
  const route = hypothesis();
  const observation = evidence(reference(route), {
    kind: "hypothesis",
    selected: reference(route),
  });
  const plan = planSessionClosePublications([observation, route]);
  expect(plan.map((member) => member.selectionIndex)).toEqual([1, 0]);
  expect(plan[1]?.causedByWorkshopIds).toEqual([route.pin.workshopId]);
});

test("published targets preserve ordinary close selection order", () => {
  const observation = evidence("C-9", { version: 2, selected: "H-9" });
  const target = claim();
  const plan = planSessionClosePublications([observation, target]);
  expect(plan.map((member) => member.selectionIndex)).toEqual([0, 1]);
  expect(plan.every((member) => member.causedByWorkshopIds.length === 0)).toBe(true);
});

test("replacement evidence pins the new public version independently of its private revision", () => {
  const target = revision();
  const observation = evidence(reference(target), { version: 8 });
  const plan = planSessionClosePublications([observation, target]);
  expect(plan.map((member) => member.selectionIndex)).toEqual([1, 0]);
  refused([evidence(reference(target), { version: 7 }), target], "INVALID_PUBLICATION");
  refused([evidence(reference(target), { version: 2 }), target], "INVALID_PUBLICATION");
});

test("unselected, malformed, changed and mismatched private targets fail before publication", () => {
  const target = claim();
  const route = hypothesis();
  refused([evidence(reference(target))], "INVALID_PUBLICATION");
  refused([evidence(`workshop:${target.pin.workshopId}@0`), target], "INVALID_PUBLICATION");
  refused(
    [evidence(`workshop:${target.pin.workshopId}@9007199254740992`), target],
    "INVALID_PUBLICATION",
  );
  refused([evidence(reference(target, 2)), target], "CHANGED");
  refused([evidence(reference(target), { version: 2 }), target], "INVALID_PUBLICATION");
  refused([evidence(reference(route)), route], "INVALID_PUBLICATION");
  refused([evidence(reference(target), { kind: "hypothesis" }), target], "INVALID_PUBLICATION");
  refused([evidence("C-9", { selected: reference(target) }), target], "INVALID_PUBLICATION");
});

test("evidence drafts cannot become each other's scientific target", () => {
  const observation = evidence("C-9");
  const dependent = { ...evidence(reference(observation)), pin: pin("dependent") };
  refused([dependent, observation], "INVALID_PUBLICATION");
});

test("close orders an entire claim DAG before its evidence and preserves selected receipt order", () => {
  const lemma = claim();
  const theorem = {
    ...claim(),
    pin: pin("theorem"),
    data: {
      ...claim().data,
      statement: "Every odd square is one modulo eight.",
      depends_on: [reference(lemma)],
    },
  };
  const consequence = {
    ...claim(),
    pin: pin("consequence"),
    data: {
      ...claim().data,
      statement: "Two odd squares sum to two modulo eight.",
      depends_on: [reference(theorem), reference(lemma)],
    },
  };
  const observation = evidence(reference(consequence));
  const publications = [observation, consequence, theorem, lemma];
  const before = JSON.stringify(publications);
  const plan = planSessionClosePublications(publications);
  expect(plan.map((member) => member.selectionIndex)).toEqual([3, 2, 1, 0]);
  expect(plan[2]?.causedByWorkshopIds).toEqual([theorem.pin.workshopId, lemma.pin.workshopId]);
  expect(JSON.stringify(publications)).toBe(before);
});

test("revisions can be both claim dependency parents and dependents", () => {
  const parent = revision();
  const child = {
    ...revision(),
    pin: pin("childRevision"),
    data: {
      ...revision().data,
      claim_id: "C-8",
      base_version: 2,
      depends_on: [reference(parent)],
    },
  };
  const plan = planSessionClosePublications([child, parent]);
  expect(plan.map((member) => member.selectionIndex)).toEqual([1, 0]);
  expect(plan[1]?.causedByWorkshopIds).toEqual([parent.pin.workshopId]);
});

test("claim dependencies refuse missing, changed and non-claim workshop references", () => {
  const parent = claim();
  const route = hypothesis();
  const child = (dependency: string) => ({
    ...claim(),
    pin: pin("child"),
    data: {
      ...claim().data,
      depends_on: [dependency],
    },
  });
  refused([child(reference(parent))], "INVALID_PUBLICATION");
  refused([child(reference(parent, 2)), parent], "CHANGED");
  refused([child(reference(route)), route], "INVALID_PUBLICATION");
});

test("claim dependency self-references and multi-claim cycles refuse before preparation", () => {
  const first = claim();
  const second = { ...claim(), pin: pin("second") };
  refused(
    [{ ...first, data: { ...first.data, depends_on: [reference(first)] } }],
    "INVALID_PUBLICATION",
  );
  refused(
    [
      { ...first, data: { ...first.data, depends_on: [reference(second)] } },
      { ...second, data: { ...second.data, depends_on: [reference(first)] } },
    ],
    "INVALID_PUBLICATION",
  );
});
