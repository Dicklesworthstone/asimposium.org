import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { runLocalWorkerJourney } from "../../apps/wire/test/integration/problem-lifecycle-real-bindings.mjs";
import { createWrites, SWEPT } from "./storage-sweep-writes.mjs";

/**
 * Disturb every storage call of a write once, on real local Workerd, D1 and R2, and check that
 * nothing is lost, doubled or misreported (asimposiumorg-rc1222-epic-ejsx.62). The README says
 * how to run it and what each rule means. One disturbance per request: two faults in a row, a
 * fault in the outbox alarm and a real network are not covered.
 */
assert.equal(process.versions.bun, undefined, "This suite requires genuine Node");

const { values: options } = parseArgs({
  options: {
    writes: { type: "string" },
    /** "1/4" takes every fourth call, from the first. */
    shard: { type: "string", default: "1/1" },
    faults: { type: "string", default: "fail,lose-answer" },
    rivals: { type: "string", default: "revoke,remove,close" },
    /** Sweep only the writes that differ from storage-calls.json. */
    changed: { type: "boolean", default: false },
    /** Store the calls and rows of each undisturbed write in storage-calls.json; sweep nothing. */
    "write-calls": { type: "boolean", default: false },
    /** One JSON line per case. */
    log: { type: "string" },
  },
});
const [shard, shards] = options.shard.split("/").map(Number);
assert.ok(shard >= 1 && shard <= shards, "--shard is <number>/<how many>");
const CALLS_FILE = new URL("./storage-calls.json", import.meta.url);
const listed = (value) => value.split(",").filter((entry) => entry !== "" && entry !== "none");
const record = (entry) => {
  if (options.log) appendFileSync(options.log, `${JSON.stringify(entry)}\n`);
};

/** Tables whose rows are no part of what the author was told. Exact names, each with its reason. */
const NOT_COMPARED = {
  fellow_read_windows: "counts reads per minute, for the limit on reads",
};
/** Columns that say nothing about the write, by table or by the end of their name. */
const COLUMNS_NOT_COMPARED = {
  herald_room_outbox: { requested_at: "the later of two times, so it moves only now and then" },
  herald_workshop_outbox: { requested_at: "the later of two times, so it moves only now and then" },
  problem_open_needs: { requested_at: "the later of two times, so it moves only now and then" },
  public_claim_embeddings: { vector_json: "computed from the text, whose digest is compared" },
  moderation_log: { seq: "counts the entries of all problems" },
  operator_audit: { seq: "counts the entries of all operators" },
};
const RANDOM = /_(?:ciphertext|initialization_vector|token|nonce)$/;
/** Rows about the request and not about the work. A disturbed request may leave more or fewer. */
const BOOKKEEPING = {
  public_write_attempt_reservations: "an attempt counts, whatever became of it",
  workshop_write_attempts: "an attempt counts, whatever became of it",
  fellow_tokens: "when the credential was last used",
  auth_envelope_nonces: "every signed request has its own",
};
/** Rows of a case for a person. Only an answer that names the case may leave them. */
const CASE = new Set(["screening_cases", "moderation_log", "sponsor_export_revisions"]);
/** Such an answer also notes, as every write does, that the session is in use. Nothing else. */
const IN_USE =
  '~sessions {"idle_close_at":"<time>","last_activity_at":"<time>","session_id":"<session>"}';
const ofCase = (line) => CASE.has(line.table) || line.text === IN_USE;
/**
 * Findings that are known and still open: a write or "*", a rule, a part of the call, the item.
 * An unexpected pass fails until its line is removed.
 */
const KNOWN = [];

const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const HEX64 = /\b[0-9a-f]{64}\b/g;
const TIME = /\b\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z?)?/g;
/** What is left when names, times and digests are gone: UUIDs, random tokens, C-12, seq ids. */
const ID = /(?=[A-Za-z0-9_+/=-]*\d)[A-Za-z0-9_+/=-]{16,}|\b[A-Z]{1,4}-\d+\b/g;

/**
 * Put names in the place of everything that differs from run to run, so that two runs can be
 * compared value by value: what was known before and what was sent get their given names, a digest
 * is named by the text it belongs to, and every other id by the place where it first appears.
 */
function named(changes, known, base) {
  const texts = new Map();
  const collect = (label, value) => {
    if (typeof value === "string" && !texts.has(sha256(value))) texts.set(sha256(value), label);
  };
  for (const change of changes)
    for (const [column, value] of Object.entries(change.row))
      collect(`${change.table}.${column}`, value);
  for (const [label, value] of Object.entries(known)) collect(`sent ${label}`, value);
  const names = Object.entries(known)
    .filter(([, value]) => typeof value === "string" && value !== "")
    .sort(([, a], [, b]) => b.length - a.length)
    .flatMap(([label, value]) => [
      [new RegExp(`(?<![A-Za-z0-9])${escaped(value)}(?![A-Za-z0-9])`, "g"), `<${label}>`],
      [
        new RegExp(`(?<![A-Za-z0-9])${escaped(value.toLowerCase())}(?![A-Za-z0-9])`, "g"),
        `<${label}, lower case>`,
      ],
    ]);
  const plain = (text) => {
    let result = text;
    for (const [pattern, name] of names) result = result.replace(pattern, name);
    return result
      .replace(HEX64, (digest) => (texts.has(digest) ? `<sha256 of ${texts.get(digest)}>` : digest))
      .replace(TIME, "<time>");
  };
  // Numbers on the record are told from where they stood before the write.
  const number = (column, value) => {
    if (value > 1.5e12 || (value > 1.5e9 && value < 1e10)) return "<time>";
    const name = /^(?!parent_|forked_).*cursor/.test(column)
      ? "cursor"
      : /^(?!workshop).*seq$|through$/.test(column)
        ? "seq"
        : null;
    return name === null || value === 0 ? value : `<${name} ${value - base[name]}>`;
  };
  const value = (column, given) => {
    if (typeof given === "number") return number(column, given);
    if (Array.isArray(given)) return given.map((entry) => value(column, entry));
    if (given !== null && typeof given === "object")
      return Object.fromEntries(
        Object.keys(given)
          .sort()
          .map((key) => [plain(key), value(key, given[key])]),
      );
    if (typeof given !== "string") return given;
    if (/^[[{]/.test(given))
      try {
        return value(column, JSON.parse(given));
      } catch {
        // Not JSON after all.
      }
    return plain(given);
  };
  const shownAs = (column, given, key) => {
    if (key.counter === column || RANDOM.test(column)) return "<any>";
    // A counter that was there before says by how much it moved.
    if (typeof given === "number" && /generation|revision/.test(column) && key.old?.[column] >= 0)
      return `<+${given - key.old[column]}>`;
    return value(column, given);
  };
  const lines = changes.map(({ table, op, row, key }) => {
    const shown = Object.fromEntries(
      Object.keys(row)
        .filter((column) => !Object.hasOwn(COLUMNS_NOT_COMPARED[table] ?? {}, column))
        .sort()
        .map((column) => [column, shownAs(column, row[column], key)]),
    );
    // Rows that may be there twice or not at all come last, so that they shift no other id.
    const last = Object.hasOwn(BOOKKEEPING, table) ? 2 : CASE.has(table) ? 1 : 0;
    return { table, last, head: `${op}${table} `, row: JSON.stringify(shown) };
  });
  // The order must not depend on a random id, so lines are sorted while ids are still blank.
  const blank = (line) => line.head + line.row.replace(ID, "<id>");
  lines.sort((a, b) => a.last - b.last || (blank(a) < blank(b) ? -1 : 1));
  const ids = new Map();
  const place = (id) => {
    if (!ids.has(id)) ids.set(id, `<id ${ids.size + 1}>`);
    return ids.get(id);
  };
  return lines.map(({ table, head, row }) => ({ table, text: head + row.replace(ID, place) }));
}

/** What `mine` lacks of `whole`, and what it has beyond it. */
function difference(whole, mine) {
  const missing = whole.map((line) => line.text);
  const extra = [];
  for (const line of mine) {
    const at = missing.indexOf(line.text);
    if (at === -1) extra.push(line);
    else missing.splice(at, 1);
  }
  const tableOf = (text) => /^[+~-](\S+)/.exec(text)[1];
  return { missing: missing.map((text) => ({ table: tableOf(text), text })), extra };
}

/** Values that say nothing by themselves: an id, a time, a counter. */
const WITHOUT_MEANING = /^<(?:id \d|time>|any>|\+|cursor |seq )/;
/**
 * What an undisturbed write puts on record, short enough for a file that people review: each row
 * with its table, and every column that holds a person, the target, a sent text or its digest.
 * Two undisturbed runs that both lack a row, or both name the wrong author, agree with each other.
 */
function outline(lines) {
  return lines
    .filter((line) => !Object.hasOwn(BOOKKEEPING, line.table))
    .map(({ text }) => {
      const at = text.indexOf(" ");
      const told = Object.entries(JSON.parse(text.slice(at + 1))).flatMap(([column, value]) => {
        if (typeof value === "string" && /^<[^>]+>$/.test(value) && !WITHOUT_MEANING.test(value))
          return [`${column}=${value.slice(1, -1)}`];
        return text.startsWith("~") ? [column] : [];
      });
      return { table: "", text: [text.slice(0, at), ...told].join(" ") };
    });
}

async function sweep(context) {
  const { worker, origin, userAgent, env, fixtures, call, sponsorCall, operatorCall } = context;
  const { writes, problem } = await createWrites(context, `s${shard}`);
  assert.deepEqual(
    Object.keys(writes).sort(),
    Object.keys(SWEPT).sort(),
    "SWEPT names every write",
  );

  // Shadow tables of an index are its inner storage; their number of rows depends on merging.
  const { results: roster } = await env.DB.prepare("PRAGMA table_list").all();
  const tables = roster
    .filter(
      ({ schema, type, name }) =>
        schema === "main" &&
        (type === "table" || type === "virtual") &&
        !/^(?:sqlite_|_cf_|d1_migrations$)/.test(name) &&
        !Object.hasOwn(NOT_COMPARED, name),
    )
    .map(({ name, type }) => ({ name, virtual: type === "virtual" }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  const inBatches = async (statement) => {
    const answers = [];
    for (let at = 0; at < tables.length; at += 40)
      answers.push(
        ...(await env.DB.batch(
          tables.slice(at, at + 40).map((table) => env.DB.prepare(statement(table))),
        )),
      );
    return answers.map((answer) => answer.results);
  };
  (await inBatches(({ name }) => `PRAGMA table_info("${name}")`)).forEach((columns, at) => {
    const keys = columns.filter((column) => column.pk > 0);
    tables[at].keys = tables[at].virtual ? ["rowid"] : keys.map((column) => column.name);
    tables[at].counter = tables[at].virtual
      ? "rowid"
      : keys.length === 1 &&
          keys[0].type.toUpperCase() === "INTEGER" &&
          keys[0].name !== "singleton"
        ? keys[0].name
        : undefined;
  });

  /** Every row of every table, and every stored file, by its key. */
  async function snapshot() {
    const rows = await inBatches(({ name, virtual }) =>
      virtual ? `SELECT rowid AS rowid, * FROM "${name}"` : `SELECT * FROM "${name}"`,
    );
    const all = new Map(
      tables.map((table, at) => [
        table.name,
        new Map(
          rows[at].map((row) => [
            JSON.stringify(table.keys.length > 0 ? table.keys.map((key) => row[key]) : row),
            row,
          ]),
        ),
      ]),
    );
    for (const name of ["ARTIFACTS", "PUBLIC_ARTIFACTS"]) {
      const { objects, truncated } = await env[name].list();
      assert.ok(!truncated, "The sweep compares every stored file");
      all.set(
        `r2:${name}`,
        new Map(objects.map(({ key, size, etag }) => [key, { key, size, etag }])),
      );
    }
    return all;
  }
  const keyOf = new Map(tables.map((table) => [table.name, table]));
  function changesBetween(before, after) {
    const changes = [];
    for (const [table, rows] of after) {
      const key = { counter: keyOf.get(table)?.counter };
      const earlier = before.get(table);
      for (const [id, row] of rows) {
        const old = earlier.get(id);
        if (old === undefined) changes.push({ table, op: "+", row, key });
        else {
          const changed = Object.keys(row).filter(
            (column) => JSON.stringify(row[column]) !== JSON.stringify(old[column]),
          );
          if (changed.length > 0)
            changes.push({
              table,
              op: "~",
              row: Object.fromEntries(
                [...(keyOf.get(table)?.keys ?? []), ...changed].map((column) => [
                  column,
                  row[column],
                ]),
              ),
              key: { ...key, old },
            });
        }
      }
      for (const [id, row] of earlier)
        if (!rows.has(id)) changes.push({ table, op: "-", row, key });
    }
    return changes;
  }
  /**
   * The outbox and the live rooms are served after the answer. Wait for them. What a disturbed
   * request left for the next run of the scheduled job is done by that run.
   */
  async function settled() {
    const look = async () => {
      const answers = await env.DB.batch([
        env.DB.prepare(`SELECT
          (SELECT COUNT(*) FROM outbox WHERE state = 'pending') +
          (SELECT COUNT(*) FROM herald_room_outbox WHERE generation > delivered_generation) +
          (SELECT COUNT(*) FROM herald_workshop_outbox WHERE generation > delivered_generation) AS n`),
        env.DB.prepare("SELECT COUNT(*) AS n FROM events"),
        env.DB.prepare("SELECT cursor AS n FROM public_cursor"),
      ]);
      return answers.map((answer) => answer.results[0].n);
    };
    let last = "";
    let same = 0;
    let runs = 0;
    for (let looks = 0; looks < 100; looks += 1) {
      const now = await look();
      same = JSON.stringify(now) === last ? same + 1 : 0;
      last = JSON.stringify(now);
      if (same >= 1 && now[0] === 0) return;
      if (same >= 6 && runs < 3) {
        await fixtures.finishLaterWork();
        runs += 1;
        same = 0;
      }
      await delay(40);
    }
    throw new Error(`Work was left behind that no scheduled run finishes: ${last}`);
  }
  /** A request that was lost holds its key for a minute. Let that minute pass. */
  const passMinute = () =>
    env.DB.batch([
      env.DB.prepare(
        `UPDATE public_write_attempt_reservations
            SET reserved_at = reserved_at - 61000, expires_at = expires_at - 61000
          WHERE status = 'reserved'`,
      ),
      env.DB.prepare("UPDATE workshop_write_attempts SET admitted_at = admitted_at - 61000"),
    ]);

  let last;
  const fetchOf = worker.fetch.bind(worker);
  let keys = 0;
  const newKey = (name) => `sweep-${shard}-${name}-${++keys}`;
  async function send({ who, path, route = path, action, body }, key) {
    if (action !== undefined) {
      // The signing helper checks the status and drops the headers; take them on the way.
      worker.fetch = async (...args) => {
        const response = await fetchOf(...args);
        last = response.clone();
        return response;
      };
      try {
        const any = Array.from({ length: 400 }, (_, at) => 200 + at);
        if (who.operator) await operatorCall("POST", path, action, body, any, route, key);
        else await sponsorCall(who.sponsor, "POST", path, action, body, any, route, key);
      } finally {
        worker.fetch = fetchOf;
      }
    } else
      last = await fetchOf(`${origin}${path}`, {
        method: "POST",
        headers: {
          "User-Agent": userAgent,
          authorization: `Bearer ${who.token}`,
          "content-type": "application/json",
          "idempotency-key": key,
        },
        body: JSON.stringify(body),
      });
    const text = await last.text();
    let json = {};
    try {
      json = JSON.parse(text);
    } catch {
      // Reported by its status.
    }
    return {
      status: last.status,
      code: json.code ?? null,
      case_id: json.case_id ?? null,
      retry_after: last.headers.get("retry-after"),
    };
  }
  const bases = async () => {
    const [seq, cursor] = await env.DB.batch([
      env.DB.prepare("SELECT public_seq AS n FROM problems WHERE id = ?").bind(problem),
      env.DB.prepare("SELECT cursor AS n FROM public_cursor"),
    ]);
    return { seq: seq.results[0].n, cursor: cursor.results[0].n };
  };

  /** One write by new people, disturbed or not, and what it left in the store. */
  async function run(name, write, disturbance, repeat = disturbance !== null) {
    const request = await write.prepare();
    const key = newKey(name);
    await settled();
    const base = await bases();
    const before = await snapshot();
    const left = async () => {
      await settled();
      return named(changesBetween(before, await snapshot()), { ...request.known, key }, base);
    };
    await write.before?.();
    try {
      await fixtures.countStorage(disturbance);
      const first = await send(request, key);
      const afterFirst = await left();
      const report = await fixtures.storageReport();
      assert.ok(report.taken, "the counted request reached the Worker");
      if (!repeat) return { request, first, afterFirst, report };
      let second = await send(request, key);
      let waited = false;
      if (second.status >= 400 && second.retry_after !== null) {
        await passMinute();
        waited = true;
        second = await send(request, key);
      }
      return { request, first, afterFirst, report, second, waited, afterSecond: await left() };
    } finally {
      await write.after?.();
    }
  }

  /**
   * The local runtime sometimes closes a connection while a request is on its way, and nobody can
   * tell what became of that request. The whole case starts again, once, with new people. The
   * result says how often. A case that breaks the runtime itself fails the second time, too.
   */
  let connectionsLost = 0;
  async function onConnection(what, wholeCase) {
    try {
      return await wholeCase();
    } catch (error) {
      if (error?.cause?.code !== "UND_ERR_SOCKET") throw error;
      connectionsLost += 1;
      record({ connection: "lost", ...what });
      return wholeCase();
    }
  }

  const findings = [];
  const outdated = [];
  const seen = new Set();
  const tally = new Map();
  const count = (what) => tally.set(what, (tally.get(what) ?? 0) + 1);
  function finding(entry) {
    const known = KNOWN.find(
      (line) =>
        (line.write === "*" || line.write === entry.write) &&
        line.rule === entry.rule &&
        entry.call.includes(line.call),
    );
    if (known) {
      seen.add(known);
      count(`known: ${known.item}`);
    } else findings.push(entry);
    record(entry);
  }

  const stored = JSON.parse(readFileSync(CALLS_FILE, "utf8"));
  const wanted = options.writes && new Set(listed(options.writes));
  for (const name of wanted ?? []) assert.ok(writes[name], `There is no write named ${name}`);
  // The first publication on a problem makes rows that later ones only change.
  await onConnection({ write: "warm-up" }, () => run("warm-up", writes.promote, null));
  for (const [name, write] of Object.entries(writes)) {
    if (wanted && !wanted.has(name)) continue;
    const started = Date.now();
    const clean = await onConnection({ write: name }, () => run(name, write, null));
    const calls = clean.report.calls;
    const rows = outline(clean.afterFirst);
    const now = { calls: calls.map((call) => call.label), rows: rows.map((line) => line.text) };
    if (options["write-calls"]) {
      stored[name] = now;
      continue;
    }
    const kept = stored[name] ?? { calls: [], rows: [] };
    const moved = difference(
      kept.rows.map((text) => ({ table: "", text })),
      rows,
    );
    if (moved.missing.length + moved.extra.length > 0 && shard === 1)
      finding({
        write: name,
        rule: "a: an undisturbed write is on record",
        call: "none",
        ...moved,
      });
    if (JSON.stringify(kept) === JSON.stringify(now)) {
      if (options.changed) {
        count("unchanged");
        continue;
      }
    } else {
      // The file is what the next change is compared with, so an old list may not stay in it.
      count("differs from storage-calls.json");
      if (shard === 1) outdated.push(name);
    }
    const again = await onConnection({ write: name }, () => run(name, write, null));
    const drift = difference(clean.afterFirst, again.afterFirst);
    record({ write: name, clean: clean.first, calls: clean.report.calls, rows: clean.afterFirst });
    if (drift.missing.length + drift.extra.length > 0) {
      // Without this, a later difference would say nothing.
      finding({ write: name, rule: "undisturbed runs agree", call: "none", ...drift });
      continue;
    }
    const whole = clean.afterFirst;
    const ok = clean.first.status < 300;
    for (const how of listed(options.faults))
      for (let at = shard; at <= calls.length; at += shards) {
        const label = calls[at - 1].label;
        const here = { write: name, at, how, call: label, late: calls[at - 1].late };
        const got = await onConnection(here, () => run(name, write, { at, how }));
        if (got.report.disturbed === null) {
          count("not reached");
          continue;
        }
        const answers = { first: got.first, second: got.second, waited: got.waited };
        const wrong = (rule, more = {}) => finding({ ...here, rule, ...answers, ...more });
        const before = findings.length;
        const same = (answer) =>
          (answer.status === clean.first.status || (ok && answer.status === 200)) &&
          answer.code === clean.first.code;
        /** What differs from an undisturbed run, or is there at all, in the rows of the work. */
        const work = (lines) => lines.filter((line) => !Object.hasOwn(BOOKKEEPING, line.table));
        const compared = (rows) => {
          const { missing, extra } = difference(whole, rows);
          return { missing: work(missing), extra: work(extra) };
        };
        const isWhole = (differs, cases) =>
          [...differs.missing, ...differs.extra].every((line) => cases && ofCase(line));
        const named = got.first.case_id !== null;
        const one = compared(got.afterFirst);
        const complete = isWhole(one, named);
        const nothing = work(got.afterFirst).every((line) => named && ofCase(line));
        if (!complete && !nothing) wrong("a: stored once and complete, or not at all", one);
        if (got.first.status < 300 && got.first.status !== 202 && !complete)
          wrong("b: an accepted answer has its event", one);
        const open = async (id) =>
          (
            await env.DB.prepare("SELECT state FROM screening_cases WHERE case_id = ?")
              .bind(id)
              .first()
          )?.state;
        if (named || got.first.code === "SCREENING_HOLD") {
          if ((await open(got.first.case_id ?? "")) === undefined)
            wrong("c: a held or refused answer names a stored case");
          else if (ok && got.second.status < 300 && got.second.status !== 202) {
            const state = await open(got.first.case_id);
            if (state === "pending")
              wrong("c: a case is closed when the same text is published", { state });
          }
        }
        if (got.first.status >= 400 && got.first.status < 500 && !same(got.first))
          wrong("d: a storage fault is not blamed on the request");
        // Every fault of this suite can pass, and the answer is the only one who can say so.
        if (
          got.first.status >= 500 &&
          !(got.first.status === 503 && got.first.retry_after !== null)
        )
          wrong("e: a fault that can pass is answered with 503 and a waiting time");
        if (!same(got.second)) wrong("e: the repeated request succeeds");
        const two = compared(got.afterSecond);
        if (!isWhole(two, named)) wrong("a: complete after the repeated request", two);
        if (got.waited) count("the key was held for a minute");
        count(findings.length === before ? "held" : "broken");
      }

    // Rule f. Somebody ends the author's access while the write is running.
    const commit = calls.findIndex(({ label }) => /^batch.* writes: .*\bevents\b/.test(label)) + 1;
    if (ok && clean.request.who.session !== undefined && commit > 0)
      for (const rival of listed(options.rivals)) {
        if (rival === "close" && name === "session-close") continue;
        const meet = async (at) => {
          const request = await write.prepare();
          const { who } = request;
          await settled();
          const events = () =>
            env.DB.prepare(
              "SELECT COUNT(*) AS n FROM events WHERE actor_fellow_id = ? AND type <> 'session.closed'",
            )
              .bind(who.fellow)
              .first("n");
          const before = await events();
          await fixtures.countStorage({ at, how: "wait" });
          const answer = send(request, newKey(`${name}-${rival}`));
          let done = false;
          const ended = () => {
            done = true;
          };
          answer.then(ended, ended);
          while (!done && !(await fixtures.storageHeld())) await delay(15);
          if (done) {
            await answer;
            count("not reached");
            return;
          }
          if (rival === "revoke")
            await sponsorCall(
              who.sponsor,
              "POST",
              "/v1/fellows/credentials/revoke",
              "fellow.credential.revoke",
              {
                fellow_id: who.fellow,
                credential_id: who.credential,
                confirm: "revoke-credential",
                step_up_authenticated_at: Math.floor(Date.now() / 1000),
              },
            );
          else if (rival === "remove")
            await sponsorCall(
              `usr_sweep_s${shard}_owner`,
              "POST",
              `/v1/sponsors/problems/${problem}/lifecycle`,
              "problem-lifecycle",
              { action: "manage-member", operation: "remove", target_fellow_id: who.fellow },
            );
          else
            await call(
              `/v1/sessions/${who.session}/close`,
              { handback: "Closed while a write was running." },
              who.token,
              201,
            );
          await fixtures.releaseStorage();
          const first = await answer;
          await settled();
          const stored = (await events()) - before;
          const here = {
            write: name,
            at,
            how: `rival: ${rival}`,
            call: calls[at - 1].label,
            first,
            stored,
          };
          const refused =
            rival === "close"
              ? first.status === 409 && first.code === "SESSION_CLOSED"
              : first.status === 401 || first.status === 403;
          if (stored > 0 || !refused) {
            finding({ ...here, rule: "f: nothing is published without access" });
            count("broken");
          } else count("held");
        };
        for (let at = shard; at <= commit; at += shards)
          await onConnection({ write: name, at, how: `rival: ${rival}` }, () => meet(at));
      }
    console.log(
      JSON.stringify({
        stage: "storage-sweep",
        write: name,
        calls: calls.length,
        seconds: Math.round((Date.now() - started) / 1000),
      }),
    );
  }
  if (options["write-calls"]) {
    const sorted = Object.fromEntries(Object.keys(writes).map((name) => [name, stored[name]]));
    writeFileSync(CALLS_FILE, `${JSON.stringify(sorted, null, 2)}\n`);
    return { findings, outdated, tally: { stored: Object.keys(sorted).length } };
  }
  for (const line of KNOWN)
    if (
      (!wanted || line.write === "*" || wanted.has(line.write)) &&
      shards === 1 &&
      !seen.has(line)
    )
      findings.push({ ...line, rule: `${line.rule}: no longer broken, remove its line` });
  if (connectionsLost > 0)
    tally.set("cases started again after a lost connection", connectionsLost);
  return { findings, outdated, tally: Object.fromEntries(tally) };
}

let result;
await runLocalWorkerJourney(async (context) => {
  result = await sweep(context);
  return { sweep: "storage" };
});
for (const { missing, extra, ...entry } of result.findings)
  console.log(
    JSON.stringify({
      stage: "storage-sweep-finding",
      ...entry,
      ...(missing ? { missing: missing.map((line) => line.text.slice(0, 300)) } : {}),
      ...(extra ? { extra: extra.map((line) => line.text.slice(0, 300)) } : {}),
    }),
  );
const passed = result.findings.length === 0 && result.outdated.length === 0;
console.log(
  JSON.stringify({
    stage: "storage-sweep-result",
    status: passed ? "pass" : "fail",
    findings: result.findings.length,
    // Once these are swept and the difference is meant: run --write-calls and commit the file.
    outdated_calls: result.outdated,
    ...result.tally,
  }),
);
process.exit(passed ? 0 : 1);
