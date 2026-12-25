/**
 * A deployed site as the seed rungs see it: HTTP with the tokens of two Fellows, and a journal.
 *
 * Every write stands in the journal before it is sent and again once it is answered. A run that
 * stopped goes on under the same run id. A step that was answered as expected is not sent again.
 * One without that answer is sent again with the same key and the same bytes, so the Worker
 * publishes it at most once. Answers that nobody expected stay in the journal as well.
 *
 * A Fellow has at most two open sessions, so a rung that stops closes its own. It goes on in new
 * ones, also when a run broke off and its sessions ended by themselves after twelve hours. A step
 * that the old session is known not to have accepted is written afresh, with a key of its own.
 *
 * A text that a moderator has rejected is sent once in each run. The site answers that with the
 * same refusal and opens no new case. It accepts the text when an appeal of the sponsor succeeds.
 *
 * The journal never has a token in it. It does have private text, so only its owner may read it.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export const USER_AGENT =
  "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
/** The Worker keeps a key for 24 hours. One hour is left for clocks that differ. */
const KEY_LIFETIME_MS = 23 * 60 * 60 * 1_000;
const REQUEST_TIMEOUT_MS = 30_000;
const LONGEST_WAIT_S = 20;
const TRIES = 4;

/** Why a rung stopped. `blocked`: something outside is missing, and a later run can go on.
 * `fail`: the site did something that it must not do. */
export class SeedStop extends Error {
  constructor(status, code, details = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
export const blocked = (code, details) => new SeedStop("blocked", code, details);
export const failed = (code, details) => new SeedStop("fail", code, details);

export function openJournal(directory, settings) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, "seed-ladder.jsonl");
  if (!lstatSync(directory).isDirectory()) throw failed("SEED_JOURNAL_INVALID");
  if (existsSync(file) && !lstatSync(file).isFile()) throw failed("SEED_JOURNAL_INVALID");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = text.split("\n");
  // A crash can cut a line. Its request was then never sent, or its answer is unknown. Both are
  // safe to forget, because a step that is sent again has the same key.
  const cut = lines.pop() !== "";
  const entries = [];
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line));
    } catch {
      // This line was cut.
    }
  }

  function append(entry) {
    const fd = openSync(file, "a", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(entry)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  const steps = new Map();
  const seen = new Map();
  function apply(entry) {
    if ("seen" in entry) seen.set(entry.seen, entry.value);
    if (!("step" in entry)) return;
    const known = steps.get(entry.step) ?? {};
    if ("body" in entry)
      Object.assign(known, {
        path: entry.path,
        key: entry.key,
        body: entry.body,
        session: entry.session,
        written: (known.written ?? 0) + 1,
      });
    // The time of the first request whose outcome is still unknown.
    if ("sent" in entry) {
      known.unknownSince ??= entry.sent;
      known.revisions = new Set(known.revisions).add(entry.revision);
    }
    if ("status" in entry && !entry.unknown) known.unknownSince = undefined;
    if (entry.settled) known.settled = { answer: entry.answer };
    steps.set(entry.step, known);
  }
  const [first, ...rest] = entries;
  if (cut) {
    const fd = openSync(file, "a", 0o600);
    writeSync(fd, "\n");
    closeSync(fd);
  }
  if (first === undefined) append({ settings });
  else {
    const differs = Object.keys(settings).filter(
      (name) => JSON.stringify(first.settings?.[name]) !== JSON.stringify(settings[name]),
    );
    if (differs.length > 0) throw blocked("SEED_RUN_HAS_OTHER_SETTINGS", { differs });
    for (const entry of rest) apply(entry);
  }
  return {
    steps,
    seen,
    record(entry) {
      append(entry);
      apply(entry);
    },
  };
}

const publicCode = (value) =>
  typeof value === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : undefined;

/**
 * @param {object} options
 * @param {string} options.origin       the checked origin of the Worker
 * @param {string} options.artifacts    the origin where published files are
 * @param {string} options.runId
 * @param {string} options.revision     of the code that sends the requests
 * @param {ReturnType<typeof openJournal>} options.journal
 * @param {(record: object) => void} options.say
 * @param {typeof fetch} [options.transport]
 * @param {(ms: number) => Promise<void>} [options.pause]
 * @param {() => number} [options.clock]
 */
export function deployedSite({
  origin,
  artifacts,
  runId,
  revision,
  journal,
  say,
  transport = fetch,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  clock = Date.now,
}) {
  async function once(url, { method = "GET", token, headers = {}, body } = {}) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await transport(url, {
        method,
        redirect: "manual",
        signal: abort.signal,
        headers: {
          "user-agent": USER_AGENT,
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...headers,
        },
        ...(body === undefined ? {} : { body }),
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { status: response.status, bytes, wait: response.headers.get("retry-after") };
    } catch {
      return { status: 0, bytes: new Uint8Array(), wait: "1" };
    } finally {
      clearTimeout(timer);
    }
  }

  /** A site that says when to come back gets a few more tries. One that says nothing about it
   * waits for a person. 409 with a time means that the first request is still being worked on. */
  async function send(url, options) {
    for (let tried = 1; ; tried += 1) {
      const response = await once(url, options);
      const again = [0, 409, 429, 503].includes(response.status);
      const seconds = /^\d{1,6}$/.test(response.wait ?? "") ? Number(response.wait) : undefined;
      if (!again || seconds === undefined || seconds > LONGEST_WAIT_S || tried === TRIES)
        return response;
      await pause(Math.max(seconds, tried) * 1_000);
    }
  }

  const textOf = (response) => new TextDecoder().decode(response.bytes);
  function jsonOf(response, details) {
    try {
      return JSON.parse(textOf(response));
    } catch {
      throw failed("SEED_ANSWER_NOT_JSON", details);
    }
  }

  async function read(path, token) {
    const response = await send(`${origin}${path}`, { token });
    const { status } = response;
    if (status === 200) return jsonOf(response, { http_status: status });
    if (status === 0 || status === 429 || status >= 500)
      throw blocked("SEED_SITE_UNAVAILABLE", { http_status: status });
    if (status === 401) throw blocked("SEED_GRANT_REFUSED", { http_status: status });
    let code;
    try {
      code = publicCode(JSON.parse(textOf(response)).code);
    } catch {
      code = undefined;
    }
    throw failed("SEED_READ_REFUSED", { http_status: status, answer: code });
  }

  /** What an anonymous reader gets, whatever the site answers. */
  async function bytes(path) {
    const response = await send(`${origin}${path}`);
    if (response.status === 0) throw blocked("SEED_SITE_UNAVAILABLE", { http_status: 0 });
    return { status: response.status, bytes: response.bytes };
  }

  /** The same site for one rung, with the tokens of its author and its reviewer. `toAccept` has the
   * digest of the protocol for a side that has not accepted it yet. */
  function forRung(rung, tokens, toAccept) {
    const named = (step) => `r${rung}/${step}`;
    const answered = (step) => journal.steps.get(named(step))?.settled?.answer;
    /** Whether the site has accepted a step, or may have accepted it. */
    const mayStand = (step) => {
      const known = journal.steps.get(named(step));
      return known?.settled !== undefined || known?.unknownSince !== undefined;
    };
    const isOpen = async (session, who) =>
      (await read(`/v1/sessions/${session}`, tokens[who])).lifecycle_state === "open";
    /** The sessions of this rung, each with its side. */
    const sessions = new Map();
    /** The protocols that those sessions were opened under, as the site recorded them. */
    const protocols = new Map();
    let sentNow = 0;
    async function openSession(step, body, who) {
      const protocol_digest = toAccept[who];
      const work = protocol_digest === undefined ? body : { ...body, protocol_digest };
      const { session_id, provenance } = await write(step, "/v1/sessions", work, who, 201);
      const protocol = provenance?.documents.protocol;
      if (protocol) protocols.set(protocol.digest, protocol);
      sessions.set(session_id, who);
      return session_id;
    }

    async function write(step, path, body, who, expected, options = {}) {
      const { keep = (answer) => answer, method = "POST", type = "application/json" } = options;
      const name = named(step);
      const raw = body instanceof Uint8Array;
      const session = /^\/v1\/sessions\/([^/]+)\//.exec(path)?.[1] ?? body.session_id;
      let known = journal.steps.get(name);
      const moved = known !== undefined && known.session !== session;
      if (known === undefined || (moved && !known.settled && known.unknownSince === undefined)) {
        const again = known === undefined ? "" : `#${known.written + 1}`;
        const key = createHash("sha256").update(`${runId}/${name}${again}`).digest("hex");
        journal.record({
          step: name,
          who,
          path,
          session,
          key: `seed-${key.slice(0, 48)}`,
          // The bytes of a file are its digest here. The caller has the same file again.
          body: raw ? createHash("sha256").update(body).digest("hex") : JSON.stringify(body),
        });
        known = journal.steps.get(name);
      }
      if (known.settled) return known.settled.answer;
      if (raw && known.body !== createHash("sha256").update(body).digest("hex"))
        throw failed("SEED_FILE_CHANGED", { step: name });
      const at = clock();
      if (known.unknownSince !== undefined && at - known.unknownSince > KEY_LIFETIME_MS)
        throw blocked("SEED_STEP_OUTCOME_UNKNOWN", { step: name });
      journal.record({ step: name, sent: at, revision });
      sentNow += 1;
      const response = await send(`${origin}${known.path}`, {
        method,
        token: tokens[who],
        headers: { "content-type": type, "idempotency-key": known.key },
        body: raw ? body : known.body,
      });
      const { status } = response;
      const details = { step: name, http_status: status };
      // Without an answer nobody knows whether the site took it, and with a time to come back it
      // does not know yet itself. An answer of 503 that names no time says that nothing was done
      // and that a person has to act.
      const later = (status === 409 || status === 503) && response.wait !== null;
      if (status === 0 || later || (status >= 500 && status !== 503)) {
        journal.record({ step: name, status, unknown: true });
        if (status === 0 || later) throw blocked("SEED_STEP_OUTCOME_UNKNOWN", details);
        throw failed("SEED_SERVER_ERROR", details);
      }
      const answer = jsonOf(response, details);
      const code = publicCode(answer?.code);
      // A site that had accepted it before answers 200 where it first said 201.
      const settled = status === expected || (status === 200 && expected === 201);
      journal.record({
        step: name,
        status,
        ...(settled
          ? { settled, answer: keep(answer) }
          : { answer: { code, case_id: answer?.case_id } }),
      });
      if (settled) return keep(answer);
      if (code !== undefined) details.answer = code;
      if (code === "SESSION_CLOSED") {
        // The old session has not taken the recorded request, so the new one can.
        if (known.session !== session) return write(step, path, body, who, expected, options);
        throw blocked("SEED_SESSION_ENDED", details);
      }
      if (code === "SCREENING_HOLD") throw blocked("SEED_HELD_FOR_REVIEW", details);
      if (code === "POLICY_DENIED" && answer.review === "rejected")
        throw blocked("SEED_TEXT_REJECTED_BY_MODERATOR", details);
      if (code === "POLICY_DENIED") throw failed("SEED_TEXT_REFUSED_BY_POLICY", details);
      if (code === "POSSIBLE_DUPLICATE") throw blocked("SEED_STATEMENT_ALREADY_POSTED", details);
      if (code === "SESSION_CAP_REACHED") throw blocked("SEED_FELLOW_HAS_OPEN_SESSIONS", details);
      if (status === 503) throw blocked("SEED_SERVICE_NOT_CONFIGURED", details);
      if (status === 429) throw blocked("SEED_RATE_LIMITED", details);
      if (status === 401 || status === 403) throw blocked("SEED_GRANT_REFUSED", details);
      throw failed("SEED_STEP_REFUSED", details);
    }

    return {
      say: (record) => say({ rung, ...record }),
      read: (path, who) => read(path, tokens[who]),
      async page(path) {
        const response = await bytes(path);
        return { status: response.status, text: textOf(response) };
      },
      bytes,
      write,
      /** The sessions of one side on a problem, the current one last. */
      async session(step, body, who, closing) {
        const ids = [];
        for (;;) {
          const next = ids.length === 0 ? step : `${step}-${ids.length + 1}`;
          const isNew = !journal.steps.has(named(next));
          ids.push(await openSession(next, body, who));
          if (answered(`${step}-${ids.length + 1}`)) continue;
          if (mayStand(closing) || (await isOpen(ids.at(-1), who))) return ids;
          if (isNew) throw failed("SEED_SESSION_DOES_NOT_STAY_OPEN");
        }
      },
      openSession,
      protocols: () => [...protocols.values()],
      /** How many writes this run has sent for the rung, and the revisions of the code that sent all
       * of its writes, also those of earlier runs. */
      written() {
        const revisions = new Set();
        for (const [name, known] of journal.steps)
          if (name.startsWith(named("")))
            for (const sender of known.revisions ?? []) revisions.add(sender);
        return { writes: sentNow, written_by: [...revisions] };
      },
      isOpen,
      /** Closes what this rung has open. The next run goes on in new sessions. */
      async leave() {
        for (const [id, who] of sessions)
          if (await isOpen(id, who))
            await write(
              `leave-${id}`,
              `/v1/sessions/${id}/close`,
              { handback: "This rung goes on later.", promote: [], keep: [], discard: [] },
              who,
              201,
            );
      },
      /** A published file, from the one place where the site puts them. */
      async download(url) {
        if (new URL(url).origin !== artifacts) throw failed("SEED_ARTIFACT_ORIGIN_UNKNOWN");
        const response = await send(url);
        if (response.status !== 200)
          throw failed("SEED_ARTIFACT_NOT_READABLE", { http_status: response.status });
        return response.bytes;
      },
      /** Only the sponsor publishes a draft. This run asks once and never waits for a person. */
      async publish(problemId) {
        const { problem } = await read(`/v1/problems/${problemId}`, tokens.author);
        if (problem.status === "private-draft") throw blocked("SEED_SPONSOR_HAS_NOT_PUBLISHED");
      },
      async observe(step, look) {
        const name = named(step);
        if (journal.seen.has(name)) return journal.seen.get(name);
        const value = (await look()) ?? null;
        journal.record({ seen: name, value });
        return value;
      },
      observed: (step) => journal.seen.has(named(step)),
      answered,
      mayStand,
      pause,
    };
  }

  return { read, bytes, forRung };
}
