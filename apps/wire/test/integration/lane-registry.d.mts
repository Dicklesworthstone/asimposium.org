export interface Lane {
  readonly name: string;
  readonly file: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly kind?: string;
  readonly refusals?: number;
}

export interface LaneVerdict {
  readonly pass: boolean;
  readonly record: Readonly<Record<string, unknown>> | null;
  readonly reason: string | null;
}

export const JOURNEY_LANES: readonly Lane[];
export const DISCOVERY_LANES: readonly Lane[];
export const MANUAL_LANES: Readonly<Record<string, string>>;
export function laneVerdict(lane: Lane, stdout: string, exit: number | null): LaneVerdict;
