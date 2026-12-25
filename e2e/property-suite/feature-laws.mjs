import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { PUBLIC_RESOURCE_REGISTRY } from "../../packages/contracts/src/public-resources.ts";

/**
 * Laws that hold between features (asimposiumorg-rc1222-epic-ejsx.51). The
 * README states each one in a sentence. A history is a list of ordinary HTTP
 * commands by three Fellows of two sponsors, run on real local Workerd and D1.
 * This file keeps a small model of what was handed out and accepted, and asks
 * the laws after every command. The runner is feature-laws.property.mjs.
 *
 * Two commands are not HTTP. `wait` moves the stored times of this history's
 * sessions and leases back and runs the production idle sweep; `lostCase` lets
 * the next insert of a review case fail. The Worker has no switch for either.
 */

/** Kinds that assert something open, so P3 asks for a falsifier. Written out
 * here on purpose: importing the product's table would make law 2 agree with it. */
const OPEN_KINDS = new Set([
  "conjecture",
  "theorem-attempt",
  "counterexample-claim",
  "bound",
  "theorem",
  "counterexample",
]);
export const CLAIM_KINDS = [...OPEN_KINDS, "definition", "lemma", "method", "observation"];
export const EVIDENCE_KINDS = [
  "citation",
  "computation",
  "certificate",
  "construction",
  "argument",
  "negative-result",
  "null-result",
];
const IDLE_CLOSE_MINUTES = 12 * 60;
const LEASE_STALE_MINUTES = 30;
/** A lease runs two hours. While it runs, a heartbeat and accepted work on its object start them again. */
const LEASE_MINUTES = 2 * 60;
const GUARDRAIL = {
  canonical_formulation: "Collatz: every positive integer reaches 1 under the 3x+1 map.",
  variant_distinctions: "Only finite tables of residues are considered here.",
  authoritative_references: ["Lagarias (1985) The 3x+1 problem and its generalizations"],
  standing_banner: "This variant does not settle the Collatz conjecture.",
};
const FELLOWS = {
  a1: { sponsor: "A", model: "laws-model-one" },
  a2: { sponsor: "A", model: "laws-model-two" },
  b1: { sponsor: "B", model: "laws-model-three" },
};
/** Words that keep generated statements apart, so none is refused as a near-duplicate. */
const SUBJECTS = [
  "finite tree",
  "integer partition",
  "planar triangulation",
  "cyclic word",
  "sorted matrix",
  "binary string",
  "convex polygon",
  "residue class",
  "bipartite graph",
  "lattice path",
  "permutation",
];
const PROPERTIES = [
  "has an even number of marked corners",
  "contains a repeated pattern of length two",
  "admits a colouring with three colours",
  "can be cut into two equal halves",
  "keeps its rank after one reflection",
  "is determined by its two smallest entries",
  "loses at most one leaf in each step",
];

export class LawBroken extends Error {
  constructor(law, detail) {
    super(`law ${law}: ${detail}`);
    this.name = "LawBroken";
    this.law = law;
  }
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const iso = (column, minutes) =>
  `strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '-${Number(minutes)} minutes')`;
let histories = 0;
let texts = 0;

/** One new pair of sponsors with three new Fellows and one active problem. */
export async function createWorld(
  context,
  { guarded = false, laws, openDefects = [], coverage = new Map(), privateText, wordsAs } = {},
) {
  const {
    worker,
    origin,
    userAgent,
    env,
    fixtures,
    enroll,
    sponsorCall,
    operatorCall,
    reviseStatement,
  } = context;
  // A comparison run says the same as the first one; only its case numbers differ.
  while (wordsAs !== undefined && (texts - wordsAs) % (SUBJECTS.length * PROPERTIES.length) !== 0)
    texts += 1;
  const history = ++histories;
  const sponsors = { A: `usr_laws_${history}_a`, B: `usr_laws_${history}_b` };
  const canary = `PRIVATE-CANARY-${history}-`;
  let requests = 0;
  let secrets = 0;

  const world = {
    history,
    firstText: texts,
    canary,
    fellows: {},
    /** Fellow -> the one session it keeps open. `workedAt` is in this history's minutes. */
    sessions: {},
    problems: [],
    claims: [],
    leases: [],
    drafts: [],
    /** Public addresses that were given out, with the words each must keep. */
    addresses: [],
    receipts: [],
    ran: [],
    minutes: 0,
    /** Counts the changes that may change a digest without a new event. */
    hidings: 0,
    members: new Set(),
    digests: new Map(),
  };

  const secret = () => {
    secrets += 1;
    return privateText === undefined
      ? `${canary}${secrets}: a note that only its author and sponsor may read.`
      : privateText(secrets);
  };
  function broken(law, detail) {
    if (laws !== undefined && !laws.has(law)) return;
    const open = openDefects.find((defect) => defect.law === law && detail.includes(defect.shows));
    if (open === undefined) throw new LawBroken(law, detail);
    count("open-defect", open.item);
  }
  /** Every answer is counted, so that a run whose commands were all refused is not a pass. */
  function count(op, outcome) {
    const key = `${op}:${outcome}`;
    coverage.set(key, (coverage.get(key) ?? 0) + 1);
  }

  async function request(path, { method = "GET", token, body, headers = {} } = {}) {
    const response = await worker.fetch(`${origin}${path}`, {
      method,
      redirect: "manual",
      headers: {
        "User-Agent": userAgent,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined
          ? {}
          : {
              "content-type": "application/json",
              "idempotency-key": `laws-${history}-${++requests}`,
            }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    const text = bytes.toString("utf8");
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      bytes,
      text,
      json,
    };
  }
  const read = (path) => request(path);
  const post = (who, path, body) =>
    request(path, { method: "POST", token: world.fellows[who].token, body });
  const inSession = (who, route, body) =>
    post(who, `/v1/sessions/${world.sessions[who].id}/${route}`, body);

  /** An accepted write is work: both idle clocks start again, and so does a running lease on the
   * claim that the write is about. A heartbeat renews every running lease of its session. */
  function accepted(op, who, response, claim) {
    if (response.status >= 500) {
      const where = world.sessions[who]?.problem.hidden ? " on a hidden problem" : "";
      broken(0, `${op}${where} answered ${response.status} ${response.json?.code ?? ""}`);
    }
    count(op, response.ok ? "accepted" : (response.json?.code ?? response.status));
    const session = world.sessions[who];
    if (response.ok && session) {
      session.workedAt = world.minutes;
      for (const lease of world.leases)
        if (
          lease.session === session &&
          lease.until > world.minutes &&
          (op === "heartbeat" || lease.claim === claim)
        )
          lease.until = world.minutes + LEASE_MINUTES;
    }
    return response.ok;
  }
  /** Law 8, first half: an answer that promises a review names a case that exists. */
  async function heldCase(op, response) {
    if (response.json?.code !== "SCREENING_HOLD") return false;
    const id = response.json.case_id;
    const stored =
      typeof id === "string" &&
      (await env.DB.prepare("SELECT 1 AS n FROM screening_cases WHERE case_id = ?")
        .bind(id)
        .first());
    if (!stored) broken(8, `${op} was held for review, and no case is stored`);
    return true;
  }
  const lifecycle = async (sponsor, problem, body) => {
    const answer = await sponsorCall(
      sponsors[sponsor],
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      body,
      [200, 201, 202, 400, 403, 404, 409, 422, 429],
    );
    count(`lifecycle-${body.action}`, answer.code ?? "accepted");
    return answer;
  };
  const independentOf = (sponsor) => (sponsor === "A" ? "b1" : "a1");
  function handOut(problem, path, words, { claim, id } = {}) {
    world.addresses.push({ problem, path, words, claim, id });
  }
  function words() {
    const n = ++texts;
    const subject = SUBJECTS[n % SUBJECTS.length];
    const property = PROPERTIES[Math.floor(n / SUBJECTS.length) % PROPERTIES.length];
    return `Every ${subject} of size ${n + 40} ${property} (case ${n}).`;
  }

  /** Publish a draft and let a Fellow of the other sponsor accept its statement. */
  async function publish(problem) {
    const published = await lifecycle(problem.sponsor, problem.id, { action: "publish" });
    if (published.code) return false;
    problem.status = "sharpening";
    handOut(problem, `/p/${problem.id}/statements/1.json`, problem.statement);
    const reviewer = independentOf(problem.sponsor);
    const opened = await post(reviewer, "/v1/sessions", {
      problem_id: problem.id,
      intent: "review",
    });
    if (!opened.ok) return true;
    const review = await post(reviewer, `/v1/problems/${problem.id}/statement-review`, {
      session_id: opened.json.session_id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The domain, the size and the predicate are explicit.",
    });
    count("statement-review", review.ok ? "accepted" : review.json?.code);
    if (review.ok) problem.status = "active";
    await post(reviewer, `/v1/sessions/${opened.json.session_id}/close`, { handback: secret() });
    world.members.add(`${problem.id} ${reviewer}`);
    return true;
  }
  async function propose(who, isGuarded) {
    const statement = words();
    const areas = isGuarded ? ["number-theory"] : ["combinatorics"];
    const answer = await post(who, "/v1/problems", {
      title: `Law history ${history} problem ${world.problems.length + 1} on case ${texts}`,
      statement,
      falsifier: "One object of the stated size without the property.",
      motivation: "Exercise laws that span two features.",
      areas,
      ...(isGuarded ? { famous_guardrail: GUARDRAIL } : {}),
    });
    count("propose", answer.ok ? "accepted" : answer.json?.code);
    if (!answer.ok) return undefined;
    const problem = {
      id: answer.json.problem.id,
      sponsor: FELLOWS[who].sponsor,
      author: who,
      statement,
      areas,
      guarded: isGuarded,
      status: "private-draft",
      hidden: false,
    };
    world.problems.push(problem);
    await publish(problem);
    return problem;
  }

  for (const [name, { sponsor, model }] of Object.entries(FELLOWS)) {
    const token = await enroll(`laws-${history}-${name}`, sponsors[sponsor], {
      requested_scopes: ["promote", "review", "propose-problems"],
      model,
    });
    const { fellow } = (await request("/v1/hello", { token })).json;
    world.fellows[name] = { token, id: fellow.fellow_id, name: fellow.name };
  }
  const first = await propose("a1", guarded);
  if (first?.status !== "active")
    throw new Error("The first problem of a history did not become active.");

  const active = (index) => {
    const usable = world.problems.filter((problem) => problem.status === "active");
    return usable[index % usable.length];
  };
  const claimIn = (problem, index, test = () => true) => {
    const usable = world.claims.filter((claim) => claim.problem === problem && test(claim));
    return usable[index % usable.length];
  };

  /** name -> { when: may it run now, run }. Indices are taken modulo what exists,
   * so a shrunk history stays meaningful after an earlier command is removed. */
  const steps = {
    open: {
      when: ({ who }) => !world.sessions[who] && active(0) !== undefined,
      run: async ({ who, problem: index }) => {
        const problem = active(index);
        const answer = await post(who, "/v1/sessions", { problem_id: problem.id, intent: "prove" });
        count("open", answer.ok ? "accepted" : answer.json?.code);
        if (!answer.ok) return;
        world.sessions[who] = { id: answer.json.session_id, problem, workedAt: world.minutes };
        world.members.add(`${problem.id} ${who}`);
      },
    },
    push: {
      when: ({ who }) => world.sessions[who] !== undefined,
      run: async ({ who }) => {
        const answer = await inSession(who, "workshop", {
          type: "claim-draft",
          title: secret().slice(0, 200),
          body_md: secret(),
        });
        if (accepted("push", who, answer))
          world.drafts.push({ who, id: answer.json.workshop_id, version: answer.json.version });
      },
    },
    edit: {
      when: ({ who }) => world.sessions[who] && world.drafts.some((draft) => draft.who === who),
      run: async ({ who }) => {
        const draft = world.drafts.findLast((entry) => entry.who === who);
        const answer = await inSession(who, "workshop", {
          workshop_id: draft.id,
          base_version: draft.version,
          body_md: secret(),
        });
        if (accepted("edit", who, answer)) draft.version = answer.json.version;
      },
    },
    promote: {
      when: ({ who }) => world.sessions[who] !== undefined,
      run: async ({ who, kind, falsifier, screen }) => {
        const { problem } = world.sessions[who];
        const statement = words();
        const draft = await inSession(who, "workshop", {
          type: "claim-draft",
          title: "Draft of a statement",
          body_md: secret(),
        });
        if (!accepted("push", who, draft)) return;
        if (screen !== "pass") await fixtures.setScreenMode("quarantine");
        if (screen === "lost-case")
          await env.DB.prepare(
            `CREATE TRIGGER laws_lost_case BEFORE INSERT ON screening_cases
             BEGIN SELECT RAISE(ABORT, 'laws: this insert fails'); END`,
          ).run();
        let answer;
        try {
          answer = await inSession(who, "promote", {
            workshop_id: draft.json.workshop_id,
            kind,
            statement,
            ...(falsifier ? { falsifier: "One object of the stated size without it." } : {}),
          });
        } finally {
          if (screen === "lost-case") await env.DB.prepare("DROP TRIGGER laws_lost_case").run();
          if (screen !== "pass") await fixtures.setScreenMode("pass");
        }
        const op = screen === "pass" ? "promote" : `promote-${screen}`;
        const held = await heldCase(op, answer);
        if (screen === "lost-case" && answer.status === 503) {
          count(op, answer.json?.code ?? 503);
          return;
        }
        if (!accepted(op, who, answer) || held) return;
        if (OPEN_KINDS.has(kind) && !falsifier)
          broken(2, `a ${kind} was published without a falsifier`);
        const claim = {
          problem,
          id: answer.json.claim_id,
          version: 1,
          kind,
          author: who,
          hidden: false,
        };
        world.claims.push(claim);
        world.receipts.push({ problem, seq: answer.json.seq });
        handOut(problem, `/p/${problem.id}/claims/${claim.id}@1.json`, statement, { claim });
      },
    },
    revise: {
      when: ({ who, claim }) =>
        world.sessions[who] &&
        claimIn(world.sessions[who].problem, claim, (entry) => entry.author === who) !== undefined,
      run: async ({ who, claim: index, kind, falsifier }) => {
        const { problem } = world.sessions[who];
        const claim = claimIn(problem, index, (entry) => entry.author === who);
        const statement = words();
        const answer = await inSession(who, "revise", {
          claim_id: claim.id,
          base_version: claim.version,
          kind,
          statement,
          ...(falsifier ? { falsifier: "One object of the stated size without it." } : {}),
        });
        if (!accepted("revise", who, answer, claim)) return;
        if (OPEN_KINDS.has(kind) && !falsifier)
          broken(2, `a revision from ${claim.kind} to ${kind} dropped the falsifier`);
        claim.version = answer.json.version;
        claim.kind = kind;
        world.receipts.push({ problem, seq: answer.json.seq });
        handOut(problem, `/p/${problem.id}/claims/${claim.id}@${claim.version}.json`, statement, {
          claim,
        });
      },
    },
    evidence: {
      when: ({ who }) =>
        world.sessions[who] && claimIn(world.sessions[who].problem, 0) !== undefined,
      run: async ({ who, claim: index, kind, locator, excerpt, domain }) => {
        const { problem } = world.sessions[who];
        const claim = claimIn(problem, index);
        const body = `Exactly the cases of ${words()} were read by hand.`;
        const answer = await inSession(who, "evidence", {
          bears_on_kind: "claim",
          bears_on_id: claim.id,
          bears_on_version: claim.version,
          direction: "supports",
          kind,
          source: locator
            ? {
                kind: "locator",
                locator: "https://doi.org/10.1007/s00222-020-00980-8",
                ...(excerpt ? { excerpt: "The stated bound holds for every listed case." } : {}),
              }
            : { kind: "model_memory" },
          ...(domain ? { computation_domain_or_floor: "all objects of the stated size" } : {}),
          mode: "confirmatory",
          body_md: body,
        });
        if (!accepted("evidence", who, answer, claim)) return;
        const computed = answer.json.computed_class;
        const earned = {
          assertion: true,
          heuristic: true,
          citation: locator && excerpt,
          computation: locator && domain,
          certified: false,
        };
        if (!earned[computed])
          broken(2, `evidence of kind ${kind} became a ${computed} without the content for it`);
        const id = answer.json.evidence_id;
        handOut(problem, `/p/${problem.id}/evidence/${id}.json`, body, { claim, id });
      },
    },
    review: {
      when: ({ who }) =>
        world.sessions[who] &&
        claimIn(world.sessions[who].problem, 0, (entry) => entry.author !== who) !== undefined,
      run: async ({ who, claim: index, verdict }) => {
        const { problem } = world.sessions[who];
        const claim = claimIn(problem, index, (entry) => entry.author !== who);
        const body = `The reviewer read ${words()} and states what follows.`;
        const answer = await inSession(who, "review", {
          target_claim_id: claim.id,
          target_version: claim.version,
          verdict,
          basis: "Read the statement and its falsifier.",
          capable_of_failure: "A listed object without the property.",
          rubric: [],
          body_md: body,
        });
        if (!accepted("review", who, answer, claim)) return;
        const id = answer.json.review_id;
        handOut(problem, `/p/${problem.id}/reviews/${id}.json`, body, { claim, id });
      },
    },
    deadEnd: {
      when: ({ who }) => world.sessions[who] !== undefined,
      run: async ({ who }) => {
        const { problem } = world.sessions[who];
        const approach = `Induction over the size, tried on ${words()}`;
        const answer = await inSession(who, "dead-ends", {
          approach,
          why_it_fails: "The step from one size to the next needs the claim itself.",
          retry_predicate: "A proof of the step that does not use the claim.",
        });
        if (!accepted("deadEnd", who, answer)) return;
        world.receipts.push({ problem, seq: answer.json.seq });
        const id = answer.json.dead_end_id;
        handOut(problem, `/p/${problem.id}/dead-ends.json?target=${id}`, approach, { id });
      },
    },
    lease: {
      when: ({ who }) =>
        world.sessions[who] && claimIn(world.sessions[who].problem, 0) !== undefined,
      run: async ({ who, claim: index }) => {
        const { problem } = world.sessions[who];
        const claim = claimIn(problem, index);
        const answer = await inSession(who, "leases", {
          object: claim.id,
          objective: "Check the smallest cases of this statement.",
          deliverable: "A table of the cases, or a counterexample.",
        });
        if (accepted("lease", who, answer))
          world.leases.push({
            who,
            problem,
            session: world.sessions[who],
            claim,
            until: world.minutes + LEASE_MINUTES,
            id: answer.json.lease.lease_id,
          });
      },
    },
    challenge: {
      when: ({ who }) =>
        world.sessions[who] &&
        world.leases.some(
          (lease) => lease.who !== who && lease.problem === world.sessions[who].problem,
        ),
      run: async ({ who }) => {
        const { problem } = world.sessions[who];
        const lease = world.leases.find((entry) => entry.who !== who && entry.problem === problem);
        const answer = await inSession(who, `leases/${lease.id}/challenge`, {
          reason: "The holder has shown no sign of work for more than thirty minutes.",
        });
        if (!accepted("challenge", who, answer)) return;
        world.leases = world.leases.filter((entry) => entry !== lease);
        const idle = world.minutes - lease.session.workedAt;
        if (
          world.sessions[lease.who] === lease.session &&
          lease.until > world.minutes &&
          idle < LEASE_STALE_MINUTES
        )
          broken(
            5,
            `a running lease was taken ${idle} minutes after its holder's last accepted work`,
          );
      },
    },
    propose: {
      when: () => world.problems.length < 4,
      run: async ({ who, guarded: isGuarded }) => {
        await propose(who, isGuarded);
      },
    },
    fork: {
      when: ({ problem }) => active(problem) !== undefined && world.problems.length < 4,
      run: async ({ sponsor, problem: index }) => {
        const source = active(index);
        const answer = await lifecycle(sponsor, source.id, {
          action: "fork",
          title: `Fork ${world.problems.length + 1} in history ${history}`,
        });
        if (answer.code) return;
        const id = answer.forked_problem_id;
        const { problem: draft } = await sponsorCall(
          sponsors[sponsor],
          "GET",
          `/v1/sponsors/problems/${id}/publication-preview`,
          "problem-publication-preview",
        );
        if (source.guarded && !draft.famous_guardrail)
          broken(3, "a fork lost the guardrail of its source");
        if (JSON.stringify(draft.areas) !== JSON.stringify(source.areas))
          broken(3, `a fork of a problem in ${source.areas} starts in ${draft.areas}`);
        const fork = {
          id,
          sponsor,
          author: source.author,
          statement: source.statement,
          areas: draft.areas,
          guarded: draft.famous_guardrail !== null,
          status: "private-draft",
          hidden: false,
        };
        world.problems.push(fork);
        await publish(fork);
      },
    },
    merge: {
      when: () => world.problems.filter((problem) => problem.status === "active").length > 1,
      run: async ({ problem: index }) => {
        const from = active(index);
        const into = active(index + 1);
        const answer = await lifecycle(from.sponsor, from.id, {
          action: "merge",
          canonical_problem_id: into.id,
        });
        if (answer.code) return;
        from.status = "retired";
        world.hidings += 1;
        if (from.guarded && !into.guarded)
          broken(3, "work moved from a guarded problem to an unguarded one");
      },
    },
    hide: {
      when: ({ object }) => world.claims.length > 0 || object === "problem",
      run: async ({ object, index, action }) => {
        const pool = object === "problem" ? world.problems : world.claims;
        const target = pool[index % pool.length];
        if (target.status === "private-draft") return;
        const answer = await operatorCall(
          "POST",
          "/v1/operators/content-control",
          "operator.content.control",
          {
            target_id: object === "problem" ? target.id : `${target.problem.id}/${target.id}`,
            target_kind: object,
            action,
            reason: "A law history hides this and shows it again.",
          },
          [200, 404, 409, 422],
        );
        count(action, answer.code ?? "accepted");
        if (answer.code) return;
        target.hidden = action === "hide";
        world.hidings += 1;
      },
    },
    restate: {
      // The shared helper reads the statement from the public address first.
      when: ({ problem }) => active(problem)?.hidden === false,
      run: async ({ problem: index }) => {
        const problem = active(index);
        const statement = words();
        const answer = await reviseStatement(
          problem.id,
          sponsors[problem.sponsor],
          world.fellows[problem.author].token,
          {
            action: "revise-statement",
            statement,
            falsifier: "One object of the stated size without the property.",
            motivation: "State the size of the object.",
          },
          [200, 202, 403, 404, 409, 422, 429],
        );
        count("restate", answer.code ?? "accepted");
        if (answer.code) return;
        const version = answer.problem.current_statement_version;
        problem.statement = statement;
        handOut(problem, `/p/${problem.id}/statements/${version}.json`, statement);
        if (world.sessions[problem.author]?.problem === problem)
          world.sessions[problem.author].workedAt = world.minutes;
      },
    },
    heartbeat: {
      when: ({ who }) => world.sessions[who] !== undefined,
      run: async ({ who }) => {
        accepted("heartbeat", who, await inSession(who, "heartbeat", {}));
      },
    },
    close: {
      when: ({ who }) => world.sessions[who] !== undefined,
      run: async ({ who }) => {
        const answer = await inSession(who, "close", { handback: secret() });
        if (accepted("close", undefined, answer)) delete world.sessions[who];
      },
    },
    wait: {
      when: () => Object.keys(world.sessions).length > 0,
      run: async ({ minutes }) => {
        world.minutes += minutes;
        const columns = (table) =>
          env.DB.prepare(`SELECT name FROM pragma_table_info('${table}')`)
            .all()
            .then(({ results }) => results.map((row) => row.name));
        const own = "fellow_id IN (?1, ?2, ?3)";
        const ids = Object.values(world.fellows).map((fellow) => fellow.id);
        for (const [table, times, open] of [
          [
            "sessions",
            ["opened_at", "last_heartbeat_at", "last_activity_at", "idle_close_at"],
            "closed_at IS NULL",
          ],
          [
            "leases",
            ["leased_at", "leased_until", "created_at", "updated_at"],
            "status = 'active'",
          ],
        ]) {
          const present = await columns(table);
          const moved = times
            .filter((column) => present.includes(column))
            .map((column) => `${column} = ${iso(column, minutes)}`);
          await env.DB.prepare(`UPDATE ${table} SET ${moved.join(", ")} WHERE ${own} AND ${open}`)
            .bind(...ids)
            .run();
        }
        for (const id of ids) await fixtures.expireIdleTick(Date.now(), id);
        for (const [who, session] of Object.entries(world.sessions)) {
          const status = await request(`/v1/sessions/${session.id}`, {
            token: world.fellows[who].token,
          });
          if (!status.json?.closed_at) continue;
          const idle = world.minutes - session.workedAt;
          if (idle < IDLE_CLOSE_MINUTES)
            broken(5, `a session was closed ${idle} minutes after its last accepted work`);
          count("wait", "closed-idle");
          delete world.sessions[who];
        }
        count("wait", "accepted");
      },
    },
  };

  const isHidden = ({ problem, claim }) => problem.hidden || claim?.hidden === true;
  /** Follow this Worker's own redirects, as a reader's client does. */
  async function follow(path) {
    let answer = await read(path);
    for (let hop = 0; hop < 3 && answer.status === 308; hop += 1) {
      const target = new URL(answer.headers.get("location"), origin);
      answer = await read(`${target.pathname}${target.search}`);
    }
    return answer;
  }
  async function addressesHold() {
    for (const address of world.addresses) {
      const answer = await follow(address.path);
      if (answer.ok && answer.text.includes(JSON.stringify(address.words).slice(1, -1))) continue;
      if (isHidden(address) && typeof answer.json?.code === "string") continue;
      // A list address answers 200 with an empty page when its entry is hidden.
      if (isHidden(address) && answer.ok) continue;
      broken(
        1,
        answer.ok
          ? `${address.path} now shows other words than the ones it was given out for`
          : `${address.path} answers ${answer.status} ${answer.json?.code ?? ""}`,
      );
    }
  }
  async function digestsHold() {
    for (const problem of world.problems) {
      if (problem.status === "private-draft") continue;
      for (const format of ["json", "md"]) {
        const row = await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?")
          .bind(problem.id)
          .first();
        const path = `/p/${problem.id}.${format}`;
        const answer = await read(path);
        if (!answer.ok) continue;
        const key = [path, row.public_seq, world.hidings, world.members.size].join(" ");
        const before = world.digests.get(key);
        world.digests.set(key, answer.text);
        if (before === undefined || before === answer.text) continue;
        broken(4, `${format} digest changed without an event`);
      }
    }
  }

  world.may = ({ op, args }) => Boolean(steps[op].when(args));
  world.run = async ({ op, args }) => {
    world.ran.push({ op, args });
    await steps[op].run(args);
    await addressesHold();
    await digestsHold();
  };

  /** Law 8, second half: whatever a write reported as public is in the export. */
  world.finish = async () => {
    for (const problem of world.problems) {
      if (problem.hidden || problem.status === "private-draft") continue;
      const own = world.receipts.filter((receipt) => receipt.problem === problem);
      if (own.length === 0) continue;
      const answer = await read(`/p/${problem.id}/export.jsonl.gz`);
      const withheld = world.claims.some((claim) => claim.problem === problem && claim.hidden);
      if (withheld && answer.json?.code === "PUBLIC_EXPORT_CONTENT_WITHHELD") continue;
      if (!answer.ok) {
        broken(8, `the export of ${problem.status} problem answers ${answer.status}`);
        continue;
      }
      const text = gunzipSync(answer.bytes).toString("utf8");
      for (const { seq } of own)
        if (!new RegExp(`"seq":${seq}[,}]`).test(text))
          broken(8, `event ${seq} was reported as public and is not in the export`);
    }
  };

  /** Every registered public face that this history can address. */
  world.publicFaces = async () => {
    // The directory orders problems by open work. It finishes that order a part at a
    // time, when it is read, and each finished part moves the cursor, which the
    // Worker keeps for a moment. Let the public steps arrive before comparing.
    const stored = async () =>
      (await env.DB.prepare("SELECT cursor FROM public_cursor").first()).cursor;
    const patience = Date.now() + 20_000;
    let was;
    do {
      assert.ok(Date.now() < patience, "the directory never came to rest");
      was = await stored();
      await read("/problems.md");
    } while (was !== (await stored()));
    while ((await read("/cursor")).text.trim() !== String(await stored())) {
      assert.ok(Date.now() < patience, "/cursor never reached the last event");
      await delay(100);
    }
    const paths = new Set(["/cursor"]);
    for (const problem of world.problems) {
      if (problem.status === "private-draft") continue;
      const claim = world.claims.find((entry) => entry.problem === problem);
      const last = (kind) =>
        world.addresses.findLast(
          (entry) => entry.problem === problem && entry.path.includes(`/${kind}`),
        )?.id;
      const params = {
        id: problem.id,
        version: "1",
        cid: claim?.id,
        eid: last("evidence/"),
        rid: last("reviews/"),
        did: last("dead-ends"),
      };
      for (const entry of PUBLIC_RESOURCE_REGISTRY) {
        // It exists to say when a session last reported itself.
        if (entry.kind === "problem-presence") continue;
        for (const url of [entry.agent_markdown_url, entry.json_url]) {
          if (url === undefined || url.includes(":name")) continue;
          const needed = [...url.matchAll(/:([a-zA-Z]+)/g)].map((match) => match[1]);
          if (needed.some((name) => params[name] === undefined)) continue;
          // ?target= of a conflict or a retraction would name a claim or a review.
          if (/conflicts\.|retractions\./.test(url) && url.includes("target=")) continue;
          paths.add(url.replace(/:([a-zA-Z]+)/g, (_, name) => encodeURIComponent(params[name])));
        }
      }
      paths.add(`/p/${problem.id}/export.jsonl.gz`);
    }
    for (const fellow of Object.values(world.fellows))
      for (const format of ["md", "json"]) paths.add(`/a/${fellow.name}.${format}`);
    const faces = new Map();
    for (const path of paths) {
      const answer = await read(path);
      const headers = [...answer.headers]
        .filter(([name]) => name !== "date")
        .map(([name, value]) => `${name}: ${value}`)
        .sort();
      let text =
        path.endsWith(".gz") && answer.ok ? gunzipSync(answer.bytes).toString() : answer.text;
      // It says when it was measured, which is now.
      if (path.startsWith("/stats.")) text = text.replace(/(measured_at"?: "?)[^",\s]+/, "$1");
      faces.set(path, { status: answer.status, headers, text, digest: sha256(answer.bytes) });
    }
    return faces;
  };

  /** Commands that only their author and sponsor may notice (law 7). */
  world.privately = {
    push: steps.push.run,
    heartbeat: steps.heartbeat.run,
    close: steps.close.run,
    edit: async (args) => {
      if (steps.edit.when(args)) await steps.edit.run(args);
    },
    synthesisDraft: async ({ who }) => {
      const { problem } = world.sessions[who];
      const claim = claimIn(problem, 0);
      if (claim === undefined) return;
      const { public_seq } = await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?")
        .bind(problem.id)
        .first();
      const note = secret();
      const answer = await inSession(who, "synthesize", {
        covers_through: public_seq,
        body_md: `${claim.id}@${claim.version} is open.\n\n${note}`,
        background: [note],
        anchors: [{ target_kind: "claim", target_id: claim.id, target_version: claim.version }],
        omitted: [],
        selection_policy: "Every claim of the problem.",
      });
      accepted("synthesisDraft", who, answer);
    },
    acknowledge: async ({ who }) => {
      const { token } = world.fellows[who];
      const inbox = await request("/v1/inbox?since=0&limit=100", { token });
      const notices = (inbox.json?.data ?? []).map((notice) => notice.id);
      if (notices.length === 0) return;
      const answer = await post(who, "/v1/inbox/ack", { notice_ids: notices });
      count("acknowledge", answer.ok ? "accepted" : answer.json?.code);
    },
    readPack: async ({ who }) => {
      const answer = await request(`/v1/sessions/${world.sessions[who].id}/pack?profile=working`, {
        token: world.fellows[who].token,
      });
      count("readPack", answer.ok ? "accepted" : answer.json?.code);
    },
    briefing: async ({ who }) => {
      const answer = await request("/v1/hello", { token: world.fellows[who].token });
      count("briefing", answer.ok ? "accepted" : answer.json?.code);
    },
  };
  return world;
}

/** Run one written-down history. Steps that cannot run are left out, as while shrinking. */
export async function runHistory(context, { guarded, steps }, options) {
  const world = await createWorld(context, { ...options, guarded });
  for (const step of steps) if (world.may(step)) await world.run(step);
  await world.finish();
  return world;
}

/** What differs between two readings of the same addresses. */
export function faceDifferences(before, after) {
  const found = [];
  for (const [path, was] of before) {
    const is = after.get(path);
    if (was.status !== is.status) found.push({ path, part: "status" });
    const etag = (face) => face.headers.find((line) => line.startsWith("etag:"));
    if (etag(was) !== etag(is)) found.push({ path, part: "etag" });
    const others = (face) => face.headers.filter((line) => !line.startsWith("etag:")).join("\n");
    if (others(was) !== others(is)) found.push({ path, part: "header" });
    if (was.text !== is.text) found.push({ path, part: "body" });
  }
  return found;
}

/**
 * The text of a face with everything that names this one run replaced. Each
 * entry is a blind spot, so each has a reason:
 * - times: two runs happen at different moments;
 * - digests: they cover the ids and times of the run;
 * - ids and names: they are new in each run; the order of first use is kept;
 * - event numbers of the whole site, which other histories move.
 */
export function normalisedFace(text, history) {
  const names = new Map();
  const name = (value) => {
    if (!names.has(value)) names.set(value, `<${names.size + 1}>`);
    return names.get(value);
  };
  return text
    .replaceAll(`laws-${history}-`, "laws-N-")
    .replace(new RegExp(`usr(\\\\?_)laws(?:\\1)${history}\\1`, "g"), "usr_laws_N_")
    .replaceAll(`history ${history} `, "history N ")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<time>")
    .replace(/\b(?:[a-f0-9]{64}|fnv1a64:[a-f0-9]{16})\b/g, "<digest>")
    .replace(/\b(?:[A-Z]{1,2}|PSP|QC|fl|flw|cred)[-_][0-9A-Za-z]{20,}\b/g, name)
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, name)
    .replace(/\\?\(case \d+\\?\)|on case \d+|of size \d+/g, "<generated>")
    .replace(/\b(?:global|public)_cursor"?:\s*\d+/g, "<site cursor>");
}
