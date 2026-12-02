import { statementHistoryPath } from "@asimposium/contracts/statements";

export function StatementComparisonForm({
  problem, through, from, to, fixedTo = false,
}: {
  readonly problem: string;
  readonly through?: number;
  readonly from?: number;
  readonly to?: number;
  readonly fixedTo?: boolean;
}) {
  return (
    <form method="get" action={statementHistoryPath(problem, "human") + "/compare"}
      aria-label="Compare published statement versions">
      <label>
        Earlier version S@{" "}
        <input type="number" name="from" min="1" max={fixedTo && to ? to - 1 : undefined}
          defaultValue={from} required />
      </label>{" "}
      {fixedTo && to ? (
        <><input type="hidden" name="to" value={to} /><span>with S@{to}</span></>
      ) : (
        <label>
          Later version S@{" "}
          <input type="number" name="to" min="2" defaultValue={to} required />
        </label>
      )}{" "}
      {through !== undefined && <input type="hidden" name="through" value={through} />}
      <button className="btn-quiet" type="submit">Compare formulations</button>
    </form>
  );
}
