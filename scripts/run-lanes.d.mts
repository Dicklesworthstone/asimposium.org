export interface LaneRun {
  readonly status: "pass" | "fail" | "timed-out" | "interrupted" | "not-run";
  readonly reason?: string | null;
  readonly exit?: number | null;
  readonly seconds?: number;
  readonly record?: Readonly<Record<string, unknown>> | null;
  readonly source?: string;
  readonly output?: string;
  readonly outputSha256?: string;
}

export interface LaneEntry {
  readonly name: string;
  readonly file: string;
  readonly status: LaneRun["status"];
  readonly reason: string | null;
  readonly exit_code: number | null;
  readonly seconds: number | null;
  readonly record: Readonly<Record<string, unknown>> | null;
  readonly record_withheld?: string;
  readonly source_sha256: string | null;
  readonly output: string | null;
  readonly output_sha256: string | null;
}

export interface LaneReceipt {
  readonly schema: "asimposium.lane-receipt.v1";
  readonly run_id: string;
  readonly revision: string;
  readonly runner: string;
  readonly harness: string;
  readonly command: string;
  readonly started_at: string;
  readonly ended_at: string;
  readonly versions: Readonly<Record<"node" | "bun" | "workerd", string | null>>;
  readonly lanes_at_once: number;
  readonly export_changed: readonly string[];
  readonly counts: Readonly<Record<"registered" | "passed" | "not_passed" | "not_run", number>>;
  readonly lanes: readonly LaneEntry[];
}

export function lanesAtOnce(cores: number, override?: string): number;
export function laneEntry(
  lane: { readonly name: string; readonly file: string },
  run: LaneRun,
): LaneEntry;
export function checkReceipt(folder: string): {
  readonly receipt: LaneReceipt;
  readonly changed: readonly string[];
};
