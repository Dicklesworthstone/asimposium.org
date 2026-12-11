import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import type { SponsorFellowSummary } from "@asimposium/contracts";
import type { SponsorDirectiveReceipt } from "@asimposium/contracts/directives";
import { Children, isValidElement, type ReactElement, type ReactNode, useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("server-only", () => ({}));
let realNavigation: typeof import("next/navigation");
let realReact: typeof import("react");
let card: typeof import("../../app/console/review-card");
let transitionPending = false;
const heldTransitions: (() => void | Promise<void>)[] = [];

beforeAll(async () => {
  realNavigation = { ...(await import("next/navigation")) };
  realReact = { ...(await import("react")) };
  mock.module("next/navigation", () => ({
    ...realNavigation,
    useRouter: () => ({ refresh: () => undefined }),
  }));
  // SSR cannot start transitions. Hold only the scheduler; state and refs are
  // React's real hooks. No server action or authenticated delivery is simulated.
  mock.module("react", () => ({
    ...realReact,
    useTransition: () => [transitionPending, (action: () => void | Promise<void>) => {
      transitionPending = true;
      heldTransitions.push(action);
    }],
  }));
  const path: string = "../../app/console/review-card?review-card-test";
  card = (await import(path)) as typeof card;
});
beforeEach(() => {
  transitionPending = false;
  heldTransitions.length = 0;
});
afterAll(() => {
  mock.module("next/navigation", () => realNavigation);
  mock.module("react", () => realReact);
});

type CardProps = Parameters<typeof card.ReviewRequestCard>[0];
type Outcome = Parameters<typeof card.ReviewRequestOutcomes>[0]["outcomes"][number];

const sponsorId = "usr_1234567890abcdef";
const source = { problemId: "P-SP4D", target: "C-1@2", through: "25" };

function fellow(id: string): SponsorFellowSummary {
  return {
    fellow_id: id,
    name: id,
    model: "provider/model-v1",
    harness: "codex",
    status: "active",
    granted_scopes: ["review"],
    granted_resources: {},
    granted_at: 1_793_016_000_000,
    credentials: [],
  };
}

const first = fellow("F-01JXYZ4K6Q");
const second = fellow("F-01JXYZ4K6R");
const newest = fellow("F-01JXYZ4K6S");

function cardProps(fellows: readonly SponsorFellowSummary[]): CardProps {
  return {
    sponsorId,
    source,
    sourceAvailable: true,
    authorFellowId: "F-author",
    fellows,
    fellowsLoaded: true,
    configured: true,
  };
}

function controls(node: ReactNode, tag: string): ReactElement<Record<string, unknown>>[] {
  const found: ReactElement<Record<string, unknown>>[] = [];
  for (const child of Children.toArray(node)) {
    if (!isValidElement<Record<string, unknown>>(child)) continue;
    if (child.type === tag) found.push(child);
    found.push(...controls(child.props.children as ReactNode, tag));
  }
  return found;
}

function control(node: ReactNode, tag: string): ReactElement<Record<string, unknown>> {
  const found = controls(node, tag)[0];
  if (!found) throw new Error("Missing review control: " + tag);
  return found;
}

function choose(node: ReactNode, value: string): void {
  (control(node, "select").props.onChange as (event: { target: { value: string } }) => void)({
    target: { value },
  });
}

function submit(node: ReactNode): void {
  (control(node, "form").props.action as () => void)();
}

/** Preserve actual component state across same-principal inventory refreshes.
 * Inspect controlled values, because HTML can display an unselected first option. */
function refreshCard(
  phases: readonly CardProps[],
  beforeRefresh?: (tree: ReactNode, phase: number) => void,
): ReactNode {
  let latest: ReactNode;
  function RefreshHarness() {
    const [phase, setPhase] = useState(0);
    const props = phases[phase];
    if (!props) throw new Error("Missing refresh phase");
    const tree = card.ReviewRequestCard(props);
    latest = tree;
    if (phase < phases.length - 1) {
      beforeRefresh?.(tree, phase);
      setPhase(phase + 1);
    }
    return tree;
  }
  renderToStaticMarkup(<RefreshHarness />);
  return latest;
}

function expectExplicitChoice(tree: ReactNode): void {
  expect(control(tree, "select").props.value).toBe("");
  expect(control(tree, "button").props.disabled).toBe(true);
  expect(controls(tree, "option").some((option) => option.props.value === "")).toBe(true);
  expect(renderToStaticMarkup(tree)).toContain("previously selected Fellow is no longer available");
}

test("the first eligible reviewer arriving after an empty inventory is selected once", () => {
  const tree = refreshCard([
    cardProps([]), cardProps([first]), cardProps([newest, first]),
  ]);
  expect(control(tree, "select").props.value).toBe(first.fellow_id);
  expect(control(tree, "button").props.disabled).toBe(false);
  expect(renderToStaticMarkup(tree)).not.toContain("previously selected Fellow");
});

test("a chosen reviewer survives inventory reordering and a new Fellow", () => {
  const tree = refreshCard(
    [cardProps([first, second]), cardProps([newest, second, first])],
    (initial) => choose(initial, second.fellow_id),
  );
  expect(control(tree, "select").props.value).toBe(second.fellow_id);
  expect(control(tree, "button").props.disabled).toBe(false);
});

for (const scenario of [
  { name: "paused", fellows: [{ ...first, status: "paused" as const }, second] },
  { name: "revoked", fellows: [{ ...first, status: "revoked" as const }, second] },
  { name: "removed from this inventory", fellows: [second] },
  { name: "without review scope", fellows: [{ ...first, granted_scopes: [] }, second] },
  {
    name: "bound to another problem",
    fellows: [{ ...first, granted_resources: { problem_binding: "P-ELSE" } }, second],
  },
]) {
  test("a reviewer " + scenario.name + " cannot be silently replaced", () => {
    expectExplicitChoice(refreshCard([
      cardProps([first, second]), cardProps(scenario.fellows),
    ]));
  });
}

test("a lost reviewer returning after an empty inventory still requires an explicit choice", () => {
  expectExplicitChoice(refreshCard([
    cardProps([first]), cardProps([]), cardProps([first, second]),
  ]));
});

test("the sponsor can explicitly choose a replacement reviewer after inventory loss", () => {
  const tree = refreshCard(
    [cardProps([first, second]), cardProps([second]), cardProps([second]), cardProps([second])],
    (current, phase) => {
      if (phase === 2) {
        expect(control(current, "select").props.value).toBe("");
        expect(control(current, "button").props.disabled).toBe(true);
        choose(current, second.fellow_id);
      }
    },
  );
  expect(control(tree, "select").props.value).toBe(second.fellow_id);
  expect(control(tree, "button").props.disabled).toBe(false);
  expect(renderToStaticMarkup(tree)).not.toContain("previously selected Fellow");
});

test("a failed inventory read does not withdraw a reviewer who returns on recovery", () => {
  const tree = refreshCard([
    cardProps([first, second]),
    { ...cardProps([]), fellowsLoaded: false },
    cardProps([newest, first, second]),
  ]);
  expect(control(tree, "select").props.value).toBe(first.fellow_id);
  expect(control(tree, "button").props.disabled).toBe(false);
  expect(renderToStaticMarkup(tree)).not.toContain("previously selected Fellow");
});

test("a pending request remains visibly attached to its reviewer after that reviewer disappears", () => {
  const tree = refreshCard(
    [cardProps([first, second]), cardProps([second])],
    (initial) => submit(initial),
  );
  expectExplicitChoice(tree);
  expect(heldTransitions).toHaveLength(1);
  const html = renderToStaticMarkup(tree);
  expect(html).toContain("Waiting for Stoa to confirm delivery.");
  expect(html).toContain("Review request to <code>" + first.fellow_id + "</code>");
  expect(html).not.toContain("Review request to <code>" + second.fellow_id + "</code>");
});

test("the pending recipient cannot change or submit twice before React paints pending state", () => {
  const tree = refreshCard(
    [cardProps([first, second]), cardProps([first, second])],
    (initial) => {
      submit(initial);
      choose(initial, second.fellow_id);
      submit(initial);
    },
  );
  expect(heldTransitions).toHaveLength(1);
  expect(control(tree, "select").props.value).toBe(first.fellow_id);
  expect(control(tree, "select").props.disabled).toBe(true);
  expect(control(tree, "button").props.disabled).toBe(true);
  expect(renderToStaticMarkup(tree)).toContain("Review request to <code>" + first.fellow_id + "</code>");
});

test("the pending outcome stays visible even when no eligible reviewer remains", () => {
  const tree = refreshCard(
    [cardProps([first]), cardProps([])],
    (initial) => submit(initial),
  );
  expect(controls(tree, "form")).toHaveLength(0);
  expect(renderToStaticMarkup(tree)).toContain("Waiting for Stoa to confirm delivery.");
  expect(renderToStaticMarkup(tree)).toContain("Review request to <code>" + first.fellow_id + "</code>");
});

function receipt(fellowId: string): SponsorDirectiveReceipt {
  return {
    schema: "https://a.asimposium.org/schemas/directives.v1.json",
    directive_id: "DIR-" + "a".repeat(32),
    fellow_id: fellowId,
    problem_id: source.problemId,
    verb: "focus",
    text: "Review the exact claim.",
    created_at: 1_793_016_000_001,
    delivered: true,
    acknowledged_at: null,
  };
}

function outcome(fellowId: string, message: string): Outcome {
  return { sponsorId, source, fellowId, message };
}

test("uncertain delivery to the former reviewer remains alongside a later review receipt", () => {
  const html = renderToStaticMarkup(<card.ReviewRequestOutcomes
    sponsorId={sponsorId}
    source={source}
    outcomes={[
      outcome(first.fellow_id, "Delivery could not be confirmed. Retry this same Fellow."),
      { ...outcome(second.fellow_id, "Delivered to the chosen replacement."), receipt: receipt(second.fellow_id) },
    ]}
  />);
  expect(html).toContain("Review request to <code>" + first.fellow_id + "</code>");
  expect(html).toContain("Delivery could not be confirmed. Retry this same Fellow.");
  expect(html).toContain("Review request to <code>" + second.fellow_id + "</code>");
  expect(html).toContain("Delivered to the chosen replacement.");
  expect(html).toContain("delivered; awaiting the Fellow&#x27;s acknowledgment");
  expect(html).toContain("This receipt records the request, not a completed review.");
  expect(html).toContain('href="/p/P-SP4D/claims/C-1%402"');
});

test("outcomes are private to their sponsor and pinned problem, version and discovery cursor", () => {
  const earlier = outcome(first.fellow_id, "Earlier request must not appear.");
  const html = renderToStaticMarkup(<card.ReviewRequestOutcomes
    sponsorId={sponsorId}
    source={source}
    outcomes={[
      { ...earlier, sponsorId: "usr_fedcba0987654321" },
      { ...earlier, source: { ...source, problemId: "P-ELSE" } },
      { ...earlier, source: { ...source, target: "C-1@1" } },
      { ...earlier, source: { ...source, through: "24" } },
      outcome(second.fellow_id, "Current exact request."),
    ]}
  />);
  expect(html).not.toContain("Earlier request must not appear.");
  expect(html).not.toContain(first.fellow_id);
  expect(html).toContain("Current exact request.");
  expect(html).toContain(second.fellow_id);
});

test("a statement review receipt links to recorded statement reviews without implying acceptance", () => {
  const statement = { ...source, target: "S@2" };
  const html = renderToStaticMarkup(<card.ReviewRequestOutcomes
    sponsorId={sponsorId}
    source={statement}
    outcomes={[{
      ...outcome(first.fellow_id, "Delivered."),
      source: statement,
      receipt: { ...receipt(first.fellow_id), acknowledged_at: 1_793_016_000_002 },
    }]}
  />);
  expect(html).toContain('href="/p/P-SP4D#statement-reviews-heading"');
  expect(html).toContain("acknowledged by the Fellow");
  expect(html).toContain("This receipt records the request, not a completed review.");
});
