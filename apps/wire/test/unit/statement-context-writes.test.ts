import { describe, expect, test } from "bun:test";
import { ContractProblemSchema } from "@asimposium/contracts";
import { PROBLEM_WRITE_KINDS, type ProblemWriteKind } from "@asimposium/contracts/closed-problems";
import { createSessionRouter } from "../../src/sessions/router.ts";
import {
  PROBLEM,
  problemWithWork,
  reviseStatement,
  type Write,
} from "../support/problem-with-work.ts";
import { syntheticScreeningObservation } from "../support/screening.ts";
import {
  REFUSES_A_REVISED_STATEMENT,
  STATEMENT_CHECKED_ROUTES,
} from "../support/statement-checked-writes.ts";

/**
 * Research written for an earlier statement is refused until its author has read the revised
 * one (ejsx.22). statement-context-races.test.ts holds the finer cases of claims and reviews;
 * this file sends every kind of write on every route. It is the session router over the SQLite
 * adapter.
 */

type Work = Awaited<ReturnType<typeof problemWithWork>>;
type Body = Record<string, unknown>;

/** Kinds that other routers serve. The table says why each of them is not refused. */
const NOT_SENT_HERE: readonly ProblemWriteKind[] = [
  "private-upload",
  "artifact-delivery",
  "artifact-publication",
  "evidence-withdrawal",
  "review-withdrawal",
  "commentary",
  "disclosure",
  "protocol-conflict",
  "statement-proposal",
  "statement-review",
  "review-request",
];

const bodyOf = (work: Work, kind: ProblemWriteKind, path: string): Body => {
  const found = work.newWork.find((write) => write.kind === kind && write.path.endsWith(path));
  if (!found) throw new Error(`The fixture has no ${kind} for ${path}`);
  return found.body as Body;
};

/** The ways to record research that the shared fixture does not send. */
function otherWays(work: Work): Write[] {
  const direct = `/v1/p/${PROBLEM}`;
  const hypothesis = (route: string) => ({
    ...bodyOf(work, "hypothesis", `${direct}/hypotheses`),
    route,
  });
  const evidence = (body_md: string) => ({
    ...bodyOf(work, "evidence", `${direct}/evidence`),
    body_md,
  });
  const deadEnd = (approach: string) => ({
    ...bodyOf(work, "dead-end", `${direct}/dead-ends`),
    approach,
    why_it_fails: `${approach} It leaves the residues modulo two undecided.`,
  });
  const batch = (...members: (readonly [action: string, data: Body])[]): Write => ({
    kind: "claim",
    path: `${direct}/events:batch`,
    body: {
      members: members.map(([action, data], index) => ({
        tempId: `tmp:other${index}`,
        causedBy: [],
        action,
        data,
      })),
    },
  });
  const [killed, deferred] = work.newWork
    .filter(({ kind }) => kind === "hypothesis-change")
    .map(({ path }) => path.split("/").at(-2)!);
  const prediction = (hypothesis_id: string | undefined, says: string) => ({
    hypothesis_id,
    prediction: says,
    would_count_against: "The other remainder.",
    direction: "informs",
    interpretation: "One number does not decide between the routes.",
  });
  return [
    batch(["hypothesis", hypothesis("Induct on the number of digits.")]),
    batch(["evidence", evidence("An argument about the last digit.")]),
    batch(["dead-end", deadEnd("Compare the sums of the digits.")]),
    batch(
      ["hypothesis", hypothesis("Induct on the number of factors.")],
      ["evidence", evidence("An argument about the smallest factor.")],
      ["dead-end", deadEnd("Compare the products of the digits.")],
    ),
    {
      kind: "review",
      path: `${direct}/review`,
      body: bodyOf(work, "review", `${direct}/reviews`),
      by: "peer",
    },
    {
      kind: "evidence",
      path: `${work.mine}/friction`,
      body: {
        bears_on_id: work.claims[2],
        bears_on_version: 1,
        source: { kind: "model_memory" },
        work: {
          format: "asimposium.formalization-friction.v1",
          blocker: "tactic-only",
          toolchain: "Lean 4",
          blocked_obligation: "The remainder of six after division by two.",
          analysis: "The tactic does not unfold the definition of a remainder.",
        },
      },
    },
    {
      kind: "hypothesis",
      path: `${direct}/discrimination`,
      body: {
        source: { kind: "model_memory" },
        mode: "exploratory",
        kind: "argument",
        work: {
          question: "Which route decides the parity of six?",
          protocol: "Divide six by two and compare the remainder with both predictions.",
          observation: "The remainder is zero.",
          limitations: "One number only.",
          prediction_timing_self_declared: "after-observation",
          cases: [
            prediction(killed, "The remainder is zero."),
            prediction(deferred, "The remainder is one."),
          ],
        },
      },
    },
  ];
}

const checked = ({ kind }: Write) => REFUSES_A_REVISED_STATEMENT[kind] === true;
const research = (work: Work) => [...work.newWork.filter(checked), ...otherWays(work)];
const routeOf = ({ path }: Write) =>
  `POST ${path.replace(/^\/v1\/(sessions|p)\/[^/]+/, "/v1/$1/:id")}`;
/** What must not change when a write is refused: the log, the private drafts and the screen. */
const recorded = async (work: Work) => ({
  events: (await work.db.prepare("SELECT id FROM events ORDER BY seq").all()).results,
  drafts: (
    await work.db
      .prepare("SELECT workshop_id, current_version, state FROM workshop_objects ORDER BY 1")
      .all()
  ).results,
  syntheses: await work.db.prepare("SELECT COUNT(*) AS n FROM synthesis_drafts").first(),
  attempts: await work.db
    .prepare("SELECT COUNT(*) AS n FROM public_write_attempt_reservations")
    .first(),
  open: (
    await work.db
      .prepare("SELECT session_id FROM sessions WHERE closed_at IS NULL ORDER BY 1")
      .all()
  ).results,
  screened: work.screened(),
});
const refusalOf = async (response: Response, label: string) => {
  const text = await response.text();
  expect(response.status, `${label} ${text}`).toBe(409);
  const refusal = ContractProblemSchema.parse(JSON.parse(text));
  if (refusal.code !== "STATEMENT_REVISED_SINCE") throw new Error(`${label} ${text}`);
  return refusal;
};
/** The same write with the cursor at which its author has read the revised statement. */
function readAt(cursor: number, { kind, path, body }: Write): Body {
  const sent = body as Body;
  if (kind === "synthesis") return { ...sent, covers_through: cursor };
  if (!path.endsWith("/events:batch")) return { ...sent, client_context_cursor: cursor };
  return {
    members: (sent.members as { data: Body }[]).map((member) => ({
      ...member,
      data: { ...member.data, client_context_cursor: cursor },
    })),
  };
}
/** The published records that contain the cursor of a request. The search has to find the body of one. */
const namesTheCursor = async (work: Work) => {
  const containing = async (text: string) =>
    (
      await work.db
        .prepare(
          `SELECT e.type FROM events e JOIN event_content c ON c.event_id = e.id
           WHERE instr(c.payload_json, ?) > 0`,
        )
        .bind(text)
        .all()
    ).results;
  expect((await containing('"body_md"')).length).toBeGreaterThan(0);
  return containing("client_context_cursor");
};

describe("research on a problem whose statement was revised", () => {
  test("every way to record it is refused before it costs or changes anything", async () => {
    const work = await problemWithWork();
    const writes = research(work);
    const revisedAt = await reviseStatement(work);
    const before = await recorded(work);
    for (const write of writes) {
      const refusal = await refusalOf(
        await work.send(write.path, write.body, write.by),
        write.path,
      );
      expect(refusal.revised_at_cursor, write.path).toBe(revisedAt);
      expect(await recorded(work), write.path).toEqual(before);
    }
    // The two others are the sponsor's: below, and in synthesis-prose.test.ts.
    expect([...new Set(writes.map(routeOf))].sort()).toEqual(
      STATEMENT_CHECKED_ROUTES.filter((route) => !route.startsWith("POST /v1/sponsors/")),
    );
  });

  test("a direct write does not count as read because it opens a session itself", async () => {
    const work = await problemWithWork();
    const closed = await work.send(`${work.mine}/close`, { handback: "The work goes on later." });
    expect(closed.status, await closed.text()).toBe(201);
    await reviseStatement(work);
    const before = await recorded(work);
    const direct = research(work).filter(({ path, by }) => path.startsWith("/v1/p/") && !by);
    for (const { path, body } of direct) {
      await refusalOf(await work.send(path, body), path);
      expect(await recorded(work), path).toEqual(before);
    }
    expect(direct.length).toBeGreaterThan(9);
  });

  test("each is accepted once it names the cursor of the refusal, which is not published", async () => {
    // A Fellow may publish twenty times an hour on one problem, so a few writes share one.
    const each = 3;
    let sent = 0;
    for (let start = 0, total = 1; start < total; start += each) {
      const work = await problemWithWork();
      const writes = research(work);
      total = writes.length;
      const revisedAt = await reviseStatement(work);
      const ends = ({ path }: Write) => Number(path.endsWith("/close"));
      const some = writes.slice(start, start + each).sort((a, b) => ends(a) - ends(b));
      for (const write of some) {
        const response = await work.send(write.path, readAt(revisedAt, write), write.by);
        // A re-anchored claim and a closed session answer 200. 202 would be a hold.
        expect([200, 201], `${write.path} ${await response.text()}`).toContain(response.status);
        sent += 1;
      }
      expect(await namesTheCursor(work)).toEqual([]);
    }
    expect(sent).toBeGreaterThan(20);
  });

  test("the other kinds are accepted, and the table says why", async () => {
    const tried = new Set<ProblemWriteKind>();
    const each = 4;
    for (let start = 0, total = 1; start < total; start += each) {
      const work = await problemWithWork();
      const writes = [...work.newWork, ...work.stays].filter((write) => !checked(write));
      total = writes.length;
      await reviseStatement(work);
      const ends = ({ path }: Write) => Number(path.endsWith("/close"));
      const some = writes.slice(start, start + each).sort((a, b) => ends(a) - ends(b));
      for (const { kind, path, body, by } of some) {
        const response = await work.send(path, body, by);
        expect(response.status, `${path} ${await response.text()}`).toBeLessThan(300);
        tried.add(kind);
      }
    }
    expect([...tried, ...NOT_SENT_HERE].sort()).toEqual(
      PROBLEM_WRITE_KINDS.filter((kind) => REFUSES_A_REVISED_STATEMENT[kind] !== true).toSorted(),
    );
  });

  test("a cursor that is no number, or is ahead of the problem, is refused as a mistake", async () => {
    const work = await problemWithWork();
    const before = await recorded(work);
    const ahead = work.newWork.filter(
      ({ kind }) => checked({ kind } as Write) && kind !== "synthesis" && kind !== "claim-reanchor",
    );
    for (const write of [...ahead, ...otherWays(work)]) {
      const response = await work.send(write.path, readAt(1_000_000, write), write.by);
      const text = await response.text();
      expect(response.status, `${write.path} ${text}`).toBe(400);
      expect(ContractProblemSchema.parse(JSON.parse(text)).code, write.path).toBe("SCHEMA_INVALID");
    }
    const response = await work.call(`${work.mine}/dead-ends`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "no-number",
        "asimp-client-context-cursor": "latest",
      },
      body: JSON.stringify(bodyOf(work, "dead-end", `${work.mine}/dead-ends`)),
    });
    expect(response.status).toBe(400);
    expect(await recorded(work)).toEqual(before);
  });
});

describe("a statement that is revised while the research is screened", () => {
  const way = (kind: ProblemWriteKind, path: (work: Work) => string) => (work: Work) =>
    [...work.newWork].find((write) => write.kind === kind && write.path === path(work))!;
  const other = (index: number) => (work: Work) => otherWays(work)[index]!;
  for (const [name, choose] of [
    ["hypothesis in a session", way("hypothesis", ({ mine }) => `${mine}/hypotheses`)],
    ["hypothesis sent directly", way("hypothesis", () => `/v1/p/${PROBLEM}/hypotheses`)],
    ["evidence in a session", way("evidence", ({ mine }) => `${mine}/evidence`)],
    ["evidence sent directly", way("evidence", () => `/v1/p/${PROBLEM}/evidence`)],
    ["dead end in a session", way("dead-end", ({ mine }) => `${mine}/dead-ends`)],
    ["dead end sent directly", way("dead-end", () => `/v1/p/${PROBLEM}/dead-ends`)],
    ["conflict", way("conflict", ({ theirs }) => `${theirs}/conflicts`)],
    ["batch of one hypothesis", other(0)],
    ["batch of one piece of evidence", other(1)],
    ["batch of one dead end", other(2)],
    ["batch of three kinds", other(3)],
  ] as const)
    test(`refuses the ${name}`, async () => {
      let change = async () => {};
      const work = await problemWithWork({ whileScreened: () => change() });
      const { path, body, by } = choose(work);
      const events = async () =>
        (await work.db.prepare("SELECT id FROM events ORDER BY seq").all<{ id: string }>()).results;
      const before = await events();
      let revisedAt = 0;
      change = async () => {
        change = async () => {};
        revisedAt = await reviseStatement(work);
      };
      const refusal = await refusalOf(await work.send(path, body, by), path);
      expect(revisedAt).toBeGreaterThan(0);
      expect(refusal.revised_at_cursor).toBe(revisedAt);
      expect(await events()).toEqual([...before, { id: "EV-STATEMENT-2" }]);
    });
});

describe("saved drafts", () => {
  const typed = {
    claim: "claim-draft",
    hypothesis: "note",
    evidence: "evidence-draft",
    "dead-end": "dead-end-draft",
  } as const;
  type Kind = keyof typeof typed;
  const payload = (work: Work, kind: Kind): Body =>
    kind === "claim"
      ? {
          kind: "conjecture",
          statement: "Twenty-two is even.",
          falsifier: "A nonzero remainder after division by two.",
          relates_to: [],
          depends_on: [],
          client_context_cursor: 0,
        }
      : {
          object_kind: kind,
          payload: bodyOf(
            work,
            kind,
            `${work.mine}/${{ hypothesis: "hypotheses", evidence: "evidence", "dead-end": "dead-ends" }[kind]}`,
          ),
        };
  const save = async (work: Work, kind: Kind) => {
    const response = await work.send(`${work.mine}/workshop`, {
      type: typed[kind],
      title: "Ready to be published",
      body_md: "Private notes about this draft.",
      ledger_intent: { kind: "create", target_kind: kind },
      publication: payload(work, kind),
    });
    const text = await response.text();
    expect(response.status, text).toBe(201);
    return (JSON.parse(text) as { workshop_id: string }).workshop_id;
  };

  test("the end of a session publishes them with the cursor that it names itself", async () => {
    const work = await problemWithWork();
    const promote: string[] = [];
    for (const kind of Object.keys(typed) as Kind[]) promote.push(await save(work, kind));
    const revisedAt = await reviseStatement(work);
    const before = await recorded(work);
    const close = (extra: Body = {}) =>
      work.send(`${work.mine}/close`, {
        handback: "Four drafts are ready to be published.",
        promote,
        ...extra,
      });
    for (const workshop_id of promote) {
      const response = await work.send(`${work.mine}/close`, {
        handback: "One draft is ready to be published.",
        promote: [workshop_id],
      });
      await refusalOf(response, `close with ${workshop_id}`);
    }
    await refusalOf(await close(), "close with all four");
    expect(await recorded(work)).toEqual(before);
    const accepted = await close({ client_context_cursor: revisedAt });
    expect(accepted.status, await accepted.text()).toBe(201);
    expect(await namesTheCursor(work)).toEqual([]);
  });

  for (const kind of Object.keys(typed) as Kind[])
    test(`a sponsor cannot publish a ${kind} for an earlier statement; its Fellow saves it again`, async () => {
      let change = async () => {};
      const work = await problemWithWork();
      const sponsorRouter = createSessionRouter({
        service: work.service,
        replayProtector: work.replayProtector,
        screenPromotion: async (input) => {
          await change();
          return syntheticScreeningObservation(input, {
            decision: "pass",
            coarse_category: "benign-context",
            provider_status: "ok",
          });
        },
        verifiedSponsor: async (request) => ({
          principal: work.sponsor,
          rawBody: new Uint8Array(await request.arrayBuffer()),
        }),
      });
      const workshop_id = await save(work, kind);
      let sent = 0;
      const publish = async (version: number) =>
        sponsorRouter.fetch(
          new Request("https://a-staging.asimposium.org/v1/sponsors/workshop/action", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "idempotency-key": `sponsor-publishes-${++sent}`,
            },
            body: JSON.stringify({
              problem_id: PROBLEM,
              fellow_id: work.binding.fellowId,
              workshop_id,
              expected_workshop_version: version,
              action: "promote",
            }),
          }),
          work.env,
        );
      // First it changes while the sponsor's publication is screened.
      let revisedAt = 0;
      change = async () => {
        change = async () => {};
        revisedAt = await reviseStatement(work);
      };
      const late = await refusalOf(await publish(1), `${kind}, revised while screened`);
      expect(revisedAt).toBeGreaterThan(0);
      const before = await recorded(work);
      const refusal = await refusalOf(await publish(1), kind);
      for (const { revised_at_cursor, fix_hint, example } of [late, refusal]) {
        expect(revised_at_cursor).toBe(revisedAt);
        expect(fix_hint).toStartWith("Ask its Fellow to read GET ");
        expect(fix_hint).toContain(
          kind === "claim"
            ? `with client_context_cursor ${revisedAt}`
            : "in a session opened since then",
        );
        expect(example).toEqual({ action: "promote", expected_workshop_version: 2 });
      }
      expect(await recorded(work)).toEqual(before);

      // Saving it for a later session does not count as reading the statement.
      const kept = await work.send(`${work.mine}/close`, {
        handback: "The statement was revised.",
        keep: [workshop_id],
      });
      expect(kept.status, await kept.text()).toBe(201);
      const version = async () =>
        (await work.db
          .prepare("SELECT current_version FROM workshop_objects WHERE workshop_id = ?")
          .bind(workshop_id)
          .first<{ current_version: number }>())!.current_version;
      await refusalOf(await publish(await version()), `${kind}, kept`);

      const opened = await work.send("/v1/sessions", { problem_id: PROBLEM, intent: "explore" });
      const { session_id } = (await opened.json()) as { session_id: string };
      const again = await work.send(`/v1/sessions/${session_id}/workshop`, {
        workshop_id,
        base_version: await version(),
        body_md: "Checked against the revised statement.",
        ...(kind === "claim"
          ? { publication: { ...payload(work, kind), client_context_cursor: revisedAt } }
          : {}),
      });
      expect(again.status, await again.text()).toBe(201);
      const published = await publish(await version());
      expect(published.status, await published.text()).toBe(201);
      expect(await namesTheCursor(work)).toEqual([]);
    });
});
