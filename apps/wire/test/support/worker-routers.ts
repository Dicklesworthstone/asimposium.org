import { createApp, enrollmentStack } from "../../src/app.ts";
import { InMemoryEnrollmentStore } from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";

/** Enough configuration to assemble the Worker's routers. Any read of the
 * database fails, so an answer from it can only be a refusal that came first. */
export const ROUTER_ENV = {
  DB: {
    prepare() {
      throw new Error("a route question must not read the database");
    },
  },
  STOA_ORIGIN: "https://a.asimposium.org",
  AGORA_ORIGIN: "https://asimposium.org",
  ENROLLMENT_REPLAY_KEY: "A".repeat(43),
} as unknown as Env;

export interface Routed {
  readonly routes: readonly { readonly method: string; readonly path: string }[];
  readonly request: (url: string, init: RequestInit, env: Env) => Response | Promise<Response>;
}

/** The routers the Worker itself assembles, so a new sub-app is seen too. */
export function workerRouters(): Routed[] {
  const stack = enrollmentStack(ROUTER_ENV, {
    createEnrollmentStore: () => new InMemoryEnrollmentStore(),
  });
  if (stack instanceof Response) throw new Error(`no router stack: ${stack.status}`);
  return [createApp(), ...Object.values(stack)];
}
