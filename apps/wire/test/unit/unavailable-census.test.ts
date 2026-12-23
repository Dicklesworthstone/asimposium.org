import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { problem, validatedProblem } from "../../src/http/envelope.ts";

/**
 * Every 503 of the Worker, read from its source (asimposiumorg-rc1222-epic-ejsx.72). The shared
 * problem functions add the time to wait by themselves, so a new route needs nothing here. A 503
 * that waits for a person, and one that does not go through these functions, stands in a list
 * below with its reason. The next one fails this test until somebody has written the reason down.
 */
const SOURCE = resolve(import.meta.dir, "../../src");
const PROBLEM_FUNCTIONS = new Set(["validatedProblem", "problem", "refusal"]);

/** Waiting cannot end these: `file | title, code or function`. */
const WAITS_FOR_PERSON: Readonly<Record<string, string>> = {
  "app.ts | Enrollment is not configured on this Worker": "setting",
  "app.ts | Sponsor writes are not configured on this Worker": "setting",
  "app.ts | Operator writes are not configured on this Worker": "setting",
  "app.ts | This face is unavailable": "binding",
  "commentary/service.ts | Commentary is unavailable": "setting",
  "email/router.ts | Email preferences unavailable": "setting",
  "email/router.ts | Operator email outbox health unavailable": "setting",
  "email/router.ts | Email unsubscribe verification is not configured": "setting",
  "enrollment/router.ts | ENROLLMENT_UNAVAILABLE": "setting",
  "enrollment/router.ts | OPERATOR_CONTROL_UNAVAILABLE": "setting",
  "enrollment/router.ts | OPERATOR_AUTH_UNAVAILABLE": "setting",
  "herald/room-http.ts | Workshop room connection was not established": "binding or migration",
  "http/health.ts | Required Worker bindings are not configured": "binding",
  "inbox/router.ts | Sponsor inbox is unavailable": "setting",
  "inbox/router.ts | Sponsor follows are unavailable": "setting",
  "inbox/router.ts | Database unavailable": "binding",
  "krater/artifact-http.ts | Artifact storage is not configured": "setting",
  "krater/artifact-publication-http.ts | Artifact publication is not configured": "setting",
  "moderation/appeals-http.ts | Screening appeals are not configured on this Worker": "setting",
  "moderation/integrity-http.ts | Integrity cases are not configured on this Worker": "setting",
  "moderation/router.ts | Reports are unavailable": "binding",
  "moderation/router.ts | The moderation log is unavailable": "binding",
  "problems/nkz2-router.ts | Synthesis draft listing is not configured": "setting",
  "problems/nkz2-router.ts | Synthesis draft publication is not configured": "setting",
  "problems/nkz2-router.ts | Operator external expert review reads are not configured": "setting",
  "problems/nkz2-router.ts | Operator external expert review writes are not configured": "setting",
  "screening/publication-context.ts | Complete publication context is unavailable":
    "the text is over the size limit, screening is not set up, or the context is not public any more",
  "screening/route.ts | Screening is not configured on this Worker": "setting",
  "screening/route.ts | Production OAuth metadata unavailable": "setting",
  "sessions/read-quota.ts | Authenticated reads are not set up on this Worker": "binding",
  "sessions/router-core.ts | Sponsor reads are not configured on this Worker": "setting",
  "sessions/sponsor-workshop-room-ticket.ts | roomNotConfigured": "setting or migration",
};

const CHOSEN = "chosen first, then given to a shared problem function, which adds the time";
const INTERNAL = "between our own Worker and its Durable Object; no caller sees it";
const LOG = "a field of a log line";
const LOCAL = "a local check only; the deployed Worker (index.ts) does not import this file";

/** Every other number 503, except comparisons: `file | source line`. */
const OUTSIDE: Readonly<Record<string, string>> = {
  "directives/disclosure-router.ts | : 503;": CHOSEN,
  'enrollment/local-d1-worker.ts | return response({ code: "ENROLLMENT_UNAVAILABLE" }, 503);':
    LOCAL,
  "http/storage-failure.ts | status: 503,": CHOSEN,
  "http/storage-failure.ts | status: seconds === undefined ? 500 : 503,": LOG,
  "krater/artifact-http.ts | const status = reads ? read.status : 503;": CHOSEN,
  "krater/artifact-publication-http.ts | : 503;": CHOSEN,
  "krater/artifact-publication-runtime.ts | const status = reads ? read.status : 503;": CHOSEN,
  'krater/outbox-do.ts | return outboxJsonResponse({ code: "KRATER_BACKUP_OBSERVATION_UNAVAILABLE" }, 503);':
    INTERNAL,
  'krater/outbox-do.ts | return outboxJsonResponse({ code: "KRATER_QUEUE_OBSERVATION_UNAVAILABLE" }, 503);':
    INTERNAL,
  "krater/worker.ts | 503,": LOCAL,
  "screening/public-candidate.ts | status: 503,": LOG,
  'split/local-worker.ts | return json({ code: "PRIVATE_CAS_RECOVERY_REQUIRED" }, 503);': LOCAL,
  'split/local-worker.ts | return json({ code: "PUBLIC_CAS_RECOVERY_REQUIRED" }, 503);': LOCAL,
  'split/local-worker.ts | return json({ code: "SCREENING_CONTEXT_RETRY_REQUIRED" }, 503);': LOCAL,
  'split/local-worker.ts | return json({ code: "LOCAL_S4_FIXTURE_SEED_FAILED" }, 503);': LOCAL,
  'split/local-worker.ts | return json({ status: "misconfigured", bindings: ["DB", "ARTIFACTS"] }, 503);':
    LOCAL,
};

const SETTING = "the error is about a setting of this deployment";
const KEYED = "a write: whether it was stored is open, and the same key answers that";
const NOT_STORED = "a write: the answer says that nothing was stored, and the same key works again";

/** An error gets a 503 here whatever its cause: `file | title or function`. */
const UNJUDGED: Readonly<Record<string, string>> = {
  "app.ts | Enrollment is not configured on this Worker": SETTING,
  "commentary/service.ts | commentaryLimitUnavailable": SETTING,
  "directives/protocol-conflict-router.ts | Protocol conflict temporarily unavailable": KEYED,
  "ledger/scientific-withdrawal-http.ts | Correction temporarily unavailable": KEYED,
  "moderation/problem-hide.ts | Problem hiding is temporarily unavailable": KEYED,
  "moderation/sponsor-suspension-http.ts | The sponsor control is temporarily unavailable": KEYED,
  "problems/brief-commands.ts | The brief command could not be confirmed": KEYED,
  "problems/proposal-commands.ts | The problem proposal could not be confirmed": KEYED,
  "screening/public-candidate.ts | screeningDecisionUnavailableProblem": KEYED,
  "screening/route.ts | oauthDryCheckUnavailable": SETTING,
  "sessions/router-core.ts | Workshop admission is unavailable": NOT_STORED,
  "sessions/router-core.ts | Workshop contents are changing": NOT_STORED,
  "sessions/router-core.ts | claimNormUnavailableProblem": NOT_STORED,
};

interface Found {
  readonly file: string;
  readonly kind: "waits" | "person" | "outside";
  readonly what: string;
}

/** The problem call that takes this number as its status, directly or as one of two values. */
function problemCall(node: ts.Node): ts.CallExpression | undefined {
  for (let at = node.parent; at !== undefined; at = at.parent) {
    if (ts.isFunctionLike(at) || ts.isBlock(at)) return undefined;
    if (!ts.isCallExpression(at)) continue;
    const name = ts.isPropertyAccessExpression(at.expression)
      ? at.expression.name.text
      : at.expression.getText();
    return PROBLEM_FUNCTIONS.has(name) ? at : undefined;
  }
  return undefined;
}

const isComparison = (node: ts.Node): boolean =>
  ts.isBinaryExpression(node.parent) &&
  [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(
    node.parent.operatorToken.kind,
  );

/** The title of the document, else its code, else the function that builds it. */
function nameOf(call: ts.CallExpression): string {
  const first = call.arguments[0];
  if (first !== undefined && ts.isObjectLiteralExpression(first))
    for (const property of first.properties)
      if (ts.isPropertyAssignment(property) && property.name.getText() === "title") {
        const texts: string[] = [];
        const visit = (node: ts.Node): void => {
          if (ts.isStringLiteralLike(node)) texts.push(node.text);
          ts.forEachChild(node, visit);
        };
        visit(property.initializer);
        if (texts[0] !== undefined) return texts[0];
      }
  const code = call.arguments.find(ts.isStringLiteralLike);
  if (code !== undefined) return code.text;
  for (let at: ts.Node | undefined = call; at !== undefined; at = at.parent)
    if (ts.isFunctionDeclaration(at) && at.name !== undefined) return at.name.text;
  return "";
}

function census(file: string, text: string): Found[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const lines = text.split("\n");
  const found: Found[] = [];
  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit);
    if (!ts.isNumericLiteral(node) || node.text !== "503" || isComparison(node)) return;
    const call = problemCall(node);
    if (call === undefined) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      found.push({ file, kind: "outside", what: (lines[line] ?? "").trim() });
    } else {
      const waits = !/\bwaitsForPerson\b/.test(call.getText());
      found.push({ file, kind: waits ? "waits" : "person", what: nameOf(call) });
    }
  };
  visit(source);
  return found;
}

/**
 * The places that answer an error with a 503 of their own and never ask whether waiting can help:
 * a fixed 503 inside a catch block, or a call there of a function that always gives one. The
 * others hand the error to http/storage-failure.ts.
 */
function unjudged(file: string, text: string, fixed: ReadonlySet<string>): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node, caught: boolean): void => {
    if (caught && ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const name = node.expression.text;
      if (fixed.has(name) && node.arguments.length === 0) found.push(`${file} | ${name}`);
    }
    if (caught && ts.isNumericLiteral(node) && node.text === "503" && !isComparison(node)) {
      const call = problemCall(node);
      if (call !== undefined) found.push(`${file} | ${nameOf(call)}`);
    }
    // A function that is only defined there runs later, for another reason.
    const inside = ts.isCatchClause(node) || (caught && !ts.isFunctionDeclaration(node));
    ts.forEachChild(node, (child) => visit(child, inside));
  };
  visit(source, false);
  return found;
}

/** The functions of the Worker whose own body gives a 503 whatever has happened. */
function fixedFunctions(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit);
    if (!ts.isNumericLiteral(node) || node.text !== "503" || isComparison(node)) return;
    if (problemCall(node) === undefined) return;
    for (let at: ts.Node | undefined = node; at !== undefined; at = at.parent)
      if (ts.isFunctionDeclaration(at)) {
        if (at.name !== undefined && (at.body?.statements.length ?? 0) <= 2)
          names.push(at.name.text);
        return;
      }
  };
  visit(source);
  return names;
}

const files = readdirSync(SOURCE, { recursive: true, encoding: "utf8" })
  .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts"))
  .sort();
const read = (file: string) => readFileSync(join(SOURCE, file), "utf8");
const all = files.flatMap((file) => census(file, read(file)));
const named = (kind: Found["kind"], from: readonly Found[] = all) => {
  const names = from
    .filter((item) => item.kind === kind)
    .map(({ file, what }) => `${file} | ${what}`);
  return [...new Set(names)].sort();
};

describe("every 503 says how long to wait, or stands in a list with its reason", () => {
  test("only these wait for a person", () => {
    expect(named("person")).toEqual(Object.keys(WAITS_FOR_PERSON).sort());
  });

  test("only these do not go through a shared problem function", () => {
    expect(named("outside")).toEqual(Object.keys(OUTSIDE).sort());
  });

  test("only these answer an error with 503 without asking whether it can pass", () => {
    const fixed = new Set(files.flatMap((file) => fixedFunctions(file, read(file))));
    expect(fixed.has("operatorControlUnavailableResponse")).toBe(true);
    const places = files.flatMap((file) => unjudged(file, read(file), fixed));
    expect([...new Set(places)].sort()).toEqual(Object.keys(UNJUDGED).sort());
    // The walk itself works, also for an error that has no name.
    const sample = (body: string) =>
      unjudged("x.ts", `async function f() { try { g(); } ${body} }`, new Set(["gone"]));
    expect(sample("catch { return gone(); }")).toEqual(["x.ts | gone"]);
    expect(sample('catch (e) { return problem({ status: 503, title: "T" }); }')).toEqual([
      "x.ts | T",
    ]);
    expect(sample("catch (e) { return gone(e); }")).toEqual([]);
  });

  test("a storage error of the enrollment store always hands over what it caught", () => {
    // Without its cause such an error reads as a damaged row, and the answer says "do not repeat".
    const dropped = (file: string, code: string): string[] => {
      const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
      const found: string[] = [];
      const visit = (node: ts.Node, caught: boolean): void => {
        if (caught && ts.isNewExpression(node) && !node.arguments?.length)
          if (node.expression.getText() === "EnrollmentPersistenceError")
            found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
        ts.forEachChild(node, (child) => visit(child, caught || ts.isCatchClause(node)));
      };
      visit(source, false);
      return found;
    };
    expect(files.flatMap((file) => dropped(file, read(file)))).toEqual([]);
    const sample = "try { g(); } catch (error) { throw new EnrollmentPersistenceError(); }";
    expect(dropped("x.ts", sample)).toEqual(["x.ts:1"]);
  });

  test("the shared functions add the time, keep a stated one, and leave it out for a person", () => {
    const input = {
      status: 503,
      code: "INTERNAL_ERROR",
      title: "Unavailable",
      detail: "It could not be read.",
      fixHint: "Repeat the request.",
    } as const;
    for (const build of [problem, validatedProblem]) {
      const wait = (extra: object) => build({ ...input, ...extra }).headers.get("retry-after");
      expect(wait({})).toBe("5");
      expect(wait({ headers: { "retry-after": "30" } })).toBe("30");
      expect(wait({ waitsForPerson: true })).toBeNull();
      expect(wait({ status: 500 })).toBeNull();
    }
  });

  test("the files named as local are not part of the deployed Worker", () => {
    const deployed = new Set<string>();
    const follow = (file: string): void => {
      if (deployed.has(file)) return;
      deployed.add(file);
      for (const { fileName } of ts.preProcessFile(read(file), true, true).importedFiles) {
        if (!fileName.startsWith(".")) continue;
        const target = join(file, "..", fileName).replace(/\.ts$/, "");
        const next = [`${target}.ts`, `${target}/index.ts`].find((name) => files.includes(name));
        if (next !== undefined) follow(next);
      }
    };
    follow("index.ts");
    // The walk itself works: these are reached only through other files.
    for (const file of ["http/envelope.ts", "krater/outbox-do.ts", "sessions/router-core.ts"])
      expect([file, deployed.has(file)]).toEqual([file, true]);
    const local = Object.entries(OUTSIDE)
      .filter(([, reason]) => reason === LOCAL)
      .map(([name]) => name.split(" | ")[0] ?? "");
    expect(local.filter((file) => deployed.has(file))).toEqual([]);
  });

  test("a new one is noticed: a raw answer, a new wait for a person, one inside a condition", () => {
    const planted = census(
      "planted.ts",
      [
        "const a = () => new Response(null, { status: 503 });",
        'const b = () => validatedProblem({ status: 503, title: "Not set up", waitsForPerson: true });',
        'const c = () => validatedProblem({ status: gone ? 410 : 503, title: "Gone or busy" });',
        'const d = () => problem(503, "ENROLLMENT_UNAVAILABLE", "Busy");',
        "const e = (response) => response.status === 503;",
      ].join("\n"),
    );
    expect(named("outside", planted)).toEqual([
      "planted.ts | const a = () => new Response(null, { status: 503 });",
    ]);
    expect(named("person", planted)).toEqual(["planted.ts | Not set up"]);
    expect(named("waits", planted)).toEqual([
      "planted.ts | ENROLLMENT_UNAVAILABLE",
      "planted.ts | Gone or busy",
    ]);
  });
});
