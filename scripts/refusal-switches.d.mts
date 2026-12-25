/** One refusal of the Worker. `condition` is null for the refusal of a catch block. */
export interface Refusal {
  readonly file: string;
  readonly line: number;
  readonly code: string | null;
  readonly rule: string | null;
  readonly status: string | null;
  readonly condition: string | null;
}
export interface MeasuredRefusal extends Refusal {
  readonly group: "caught" | "doubled" | "unnoticed" | "never";
  /** The refusal that answers in its place, as file:line. */
  readonly next?: string;
  /** The test file, and the test in it, that fails without it. */
  readonly by?: string;
  readonly test?: string;
}
export interface DoubledRefusal {
  readonly file: string;
  readonly code: string | null;
  readonly rule: string | null;
  readonly condition: string | null;
  readonly reason: string;
}
/** What is measured: the sources that the entries reach, and the tests that run on them. */
export interface MeasureConfig {
  readonly entries: readonly string[];
  readonly sources: readonly string[];
  readonly packages: Readonly<Record<string, string>>;
  readonly tests: readonly {
    readonly dir: string;
    readonly folder: string;
    readonly skip?: RegExp;
  }[];
}
export declare const DOUBLED: readonly DoubledRefusal[];
export declare function findRefusals(
  sources: Iterable<readonly [path: string, text: string]>,
): Map<string, Refusal[]>;
export declare function measure(
  tree: string,
  choose: (refusal: Refusal) => boolean,
  options?: { readonly config?: MeasureConfig; readonly jobs?: number },
): Promise<{ readonly failing: readonly string[]; readonly results: readonly MeasuredRefusal[] }>;
/** The results that still need a test, or a reason in `doubled`. */
export declare function unsettled<
  Result extends Omit<DoubledRefusal, "reason"> & Pick<MeasuredRefusal, "group">,
>(results: readonly Result[], doubled?: readonly DoubledRefusal[]): Result[];
