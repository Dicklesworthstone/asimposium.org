import { describe, expect, test } from "bun:test";
import { ProblemDocumentSchema } from "@asimposium/contracts";
import type { ExecutionContext } from "@cloudflare/workers-types";
import * as fc from "fast-check";
import {
  BodyTextScan,
  checkedWriteBody,
  unshowableTextProblem,
} from "../../src/http/write-body.ts";
import worker from "../../src/index.ts";
import { artifactRoute } from "../../src/krater/artifact-http.ts";
import { problemWithWork } from "../support/problem-with-work.ts";

const ORIGIN = "https://a.asimposium.org";
const bytesOf = (text: string) => new TextEncoder().encode(text);

const scan = (bytes: Uint8Array, cuts: readonly number[] = []) => {
  const reader = new BodyTextScan();
  let from = 0;
  for (const cut of [...cuts, bytes.length]) {
    const found = reader.push(bytes.subarray(from, cut));
    if (found !== undefined) return found;
    from = cut;
  }
  return undefined;
};

/** What a face cannot show, asked of the parsed text and not of its bytes. */
function firstUnshowable(text: string): number | undefined {
  for (const sign of text) {
    const code = sign.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) return code;
    if (/\p{Cc}/u.test(sign) && !"\t\n\r".includes(sign)) return code;
  }
  return undefined;
}

describe("characters that no page can show", () => {
  // Every sign in a spelling that JSON allows: as itself, as \uXXXX, or short.
  const unit = fc
    .oneof(
      fc.integer({ min: 0, max: 0xff }),
      fc.integer({ min: 0xd7fe, max: 0xe001 }),
      fc.constantFrom(0x5c, 0x22, 0x75, 0x62, 0x66, 0x30, 0xc2, 0xfffd),
    )
    .chain((code) =>
      fc.constantFrom("raw", "escape", "ESCAPE").map((spelling) => {
        const sign = String.fromCharCode(code);
        const hex = code.toString(16).padStart(4, "0");
        // Raw text cannot carry half a pair, and JSON wants these escaped.
        return spelling === "raw" && (code < 0xd800 || code > 0xdfff)
          ? JSON.stringify(sign).slice(1, -1)
          : `\\u${spelling === "ESCAPE" ? hex.toUpperCase() : hex}`;
      }),
    );

  test("the bytes give the same verdict as the parsed text, however they are cut", () => {
    let clean = 0;
    let refused = 0;
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof({ weight: 6, arbitrary: fc.constantFrom("a", "\\\\", "\\n", "é", "🧮") }, unit),
          {
            maxLength: 14,
          },
        ),
        fc.array(fc.nat(80), { maxLength: 6 }),
        (pieces, cuts) => {
          const body = `{"body_md":"${pieces.join("")}"}`;
          const bytes = bytesOf(body);
          const expected = firstUnshowable(JSON.parse(body).body_md);
          const found = scan(
            bytes,
            cuts.filter((cut) => cut < bytes.length).sort((left, right) => left - right),
          );
          expect(found?.codeUnit).toBe(expected);
          if (found === undefined) clean += 1;
          else refused += 1;
        },
      ),
      { numRuns: 4_000, seed: 20261223 },
    );
    expect(Math.min(clean, refused)).toBeGreaterThan(500);
  });

  test("the position is the byte where the character or its escape starts", () => {
    expect(scan(bytesOf('{"a":"é\\u0000"}'))).toEqual({ codeUnit: 0, at: 8 });
    expect(scan(bytesOf('{"a":"\\beta"}'))).toEqual({ codeUnit: 8, at: 6 });
    expect(scan(bytesOf('{"a":"\\ud83dx"}'))).toEqual({ codeUnit: 0xd83d, at: 6 });
    expect(scan(bytesOf('{"a":"x\u0085"}'))).toEqual({ codeUnit: 0x85, at: 7 });
  });

  test("text that only looks like it is accepted", () => {
    for (const text of [
      "The escape \\u0000 as text, \\\\b and \\ud800 too.",
      "$\\beta = \\frac{1}{2}$, a tab\t, and\r\nlines.",
      "Signs from two units: 🧮 𝔸, and a no-break space:\u00a0.",
    ])
      expect(scan(bytesOf(JSON.stringify({ body_md: text })))).toBeUndefined();
  });
});

describe("the body of a write", () => {
  const post = (body: string | null, path = "/v1/sessions", method = "POST") =>
    new Request(`${ORIGIN}${path}`, {
      method,
      body,
      headers: { "content-type": "application/json", "idempotency-key": "body-1" },
    });

  test("the route reads the same bytes, and nothing is read before the route asks", async () => {
    const chunks = ['{"a":"', "é", '\\u00e9"}'];
    const pulled: string[] = [];
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const next = chunks[pulled.length];
          if (next === undefined) return controller.close();
          pulled.push(next);
          controller.enqueue(bytesOf(next));
        },
      },
      { highWaterMark: 0 },
    );
    const request = new Request(`${ORIGIN}/v1/sessions`, {
      method: "POST",
      body: source,
      duplex: "half",
      headers: { "idempotency-key": "body-1" },
    } as RequestInit);
    const checked = checkedWriteBody(request);
    await Promise.resolve();
    expect(pulled).toEqual([]);
    expect(checked?.request.headers.get("idempotency-key")).toBe("body-1");
    expect(await checked?.request.text()).toBe(chunks.join(""));
    expect(checked?.found()).toBeUndefined();
  });

  test("a route that refuses without reading releases the sender", async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const checked = checkedWriteBody(
      new Request(`${ORIGIN}/v1/sessions`, {
        method: "POST",
        body: source,
        duplex: "half",
      } as RequestInit),
    );
    await checked?.request.body?.cancel();
    expect(cancelled).toBe(true);
  });

  test("the sender's stream is free again, however the reading ends", async () => {
    const endings = {
      complete: { rest: "}", read: (request: Request) => request.text() },
      "an unshowable character": { rest: "\0", read: (request: Request) => request.text() },
      "the sender breaks off": { rest: undefined, read: (request: Request) => request.text() },
      "the route stops": {
        rest: "}",
        read: async (request: Request) => {
          const reader = request.body?.getReader();
          await reader?.read();
          await reader?.cancel();
        },
      },
    };
    const free: Record<string, boolean> = {};
    for (const [ending, { rest, read }] of Object.entries(endings)) {
      const parts = ["{", rest];
      const source = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (parts.length === 0) return controller.close();
            const next = parts.shift();
            if (next === undefined) return controller.error(new DOMException("gone", "AbortError"));
            controller.enqueue(bytesOf(next));
          },
        },
        { highWaterMark: 0 },
      );
      const checked = checkedWriteBody(
        new Request(`${ORIGIN}/v1/sessions`, {
          method: "POST",
          body: source,
          duplex: "half",
        } as RequestInit),
      );
      if (checked === undefined) throw new Error("the body was not checked");
      await read(checked.request).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 0));
      free[ending] = !source.locked;
    }
    expect(free).toEqual(Object.fromEntries(Object.keys(endings).map((one) => [one, true])));
  });

  test("the one address of a file is the one that the upload router knows", () => {
    const upload = `/v1/artifacts/AU-${"0a".repeat(16)}`;
    const paths = [
      ...[0, 1, 2, 3, 4, 5, 11].map((part) => `${upload}/parts/${part}`),
      ...["complete", "content", "renew", "resumable", "resume"].map((end) => `${upload}/${end}`),
      upload,
      "/v1/artifacts",
      `${upload.toUpperCase()}/parts/1`,
      `${upload}/parts/1/`,
    ];
    const files = paths.filter((path) => checkedWriteBody(post("x", path, "PUT")) === undefined);
    expect(files).toEqual(paths.filter((path) => artifactRoute(path)?.operation === "part"));
    expect(files).toHaveLength(4);
  });

  test("a read, an empty write and the bytes of a file are left alone", () => {
    expect(checkedWriteBody(new Request(`${ORIGIN}/problems.json`))).toBeUndefined();
    expect(checkedWriteBody(post(null))).toBeUndefined();
    const part = `/v1/artifacts/AU-${"a".repeat(32)}/parts/1`;
    expect(checkedWriteBody(post("\0", part, "PUT"))).toBeUndefined();
    expect(
      checkedWriteBody(post("\0", `/v1/artifacts/AU-${"a".repeat(32)}/complete`)),
    ).toBeDefined();
  });

  test("the answer names the character and the way out", async () => {
    const hints: string[] = [];
    for (const codeUnit of [0x00, 0x08, 0x0c, 0x1b, 0x9b, 0xd800]) {
      const answer = unshowableTextProblem({ codeUnit, at: 12 });
      expect(answer.status).toBe(400);
      expect(answer.headers.get("cache-control")).toBe("private, no-store");
      const problem = ProblemDocumentSchema.parse(await answer.json());
      expect(problem.code).toBe("SCHEMA_INVALID");
      expect(problem.detail).toContain(
        `At byte 12 the body holds U+${codeUnit.toString(16).toUpperCase().padStart(4, "0")},`,
      );
      hints.push(problem.fix_hint);
    }
    expect(hints[1]).toBe(hints[2] as string);
    expect(hints[1]).toContain("\\\\beta");
    expect(new Set(hints).size).toBe(3);
  });

  test("every kind of session work is refused before anything is stored, and its key stays free", async () => {
    const work = await problemWithWork();
    const env = {
      DB: work.db,
      STOA_ORIGIN: ORIGIN,
      AGORA_ORIGIN: "https://asimposium.org",
      ENROLLMENT_REPLAY_KEY: "A".repeat(43),
    } as unknown as Parameters<typeof worker.fetch>[1];
    const send = async (path: string, body: string, key: string, by?: "peer") => {
      const later: Promise<unknown>[] = [];
      const answer = await worker.fetch(
        new Request(`${ORIGIN}${path}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${by ? work.peer.token : work.token}`,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body,
        }),
        env,
        { waitUntil: (one: Promise<unknown>) => later.push(one) } as unknown as ExecutionContext,
      );
      await Promise.allSettled(later);
      return {
        status: answer.status,
        retry: answer.headers.get("retry-after"),
        text: await answer.text(),
      };
    };
    const stored = async () =>
      (
        await work.db
          .prepare(
            "SELECT (SELECT COUNT(*) FROM events) || '/' || (SELECT COUNT(*) FROM workshop_objects) || '/' || (SELECT COUNT(*) FROM session_write_replays) AS counts",
          )
          .first<{ counts: string }>()
      )?.counts;
    const before = await stored();
    // The release of a lease has no body, and its route reads none.
    const kinds = [...work.newWork, ...work.stays].filter((one) => one.kind !== "lease-release");
    expect(kinds.length).toBeGreaterThan(20);
    for (const write of kinds) {
      const good = JSON.stringify(write.body ?? {});
      const spoiled = good.replace(/\}$/, `${good === "{}" ? "" : ","}"note":"\\u0000"}`);
      const { status, retry, text } = await send(
        write.path,
        spoiled,
        `spoiled-${write.kind}`,
        write.by,
      );
      expect({ kind: write.kind, status, retry, title: JSON.parse(text).title }).toEqual({
        kind: write.kind,
        status: 400,
        retry: null,
        title: "The body holds a character that no page can show",
      });
    }
    expect(await stored()).toBe(before as string);
    // The same key with a repaired body is a first attempt.
    const note = work.stays.find((one) => one.kind === "workshop-note");
    const repaired = await send(
      note?.path ?? "",
      JSON.stringify(note?.body),
      "spoiled-workshop-note",
    );
    expect(repaired.status, repaired.text).toBe(201);
  });
});
