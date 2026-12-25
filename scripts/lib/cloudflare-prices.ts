/**
 * The one table of Cloudflare prices (Workers Paid plan), for every calculation
 * in this repository. `quote` is the text on the page that states the price;
 * `bun scripts/verify-cost-model.ts --check-sources` compares it with the page.
 * Whoever renews `read_on` runs that command first.
 */
export interface CloudflarePrice {
  /** What one billed unit is: a million requests, a thousand neurons. */
  readonly unit: number;
  readonly included_per_month: number;
  readonly usd_per_unit: number;
  readonly read_on: string;
  readonly source: string;
  readonly quote: string;
}

const DOCS = "https://developers.cloudflare.com";
const MILLION = 1_000_000;

export const CLOUDFLARE_PRICES = {
  worker_requests: {
    unit: MILLION,
    included_per_month: 10 * MILLION,
    usd_per_unit: 0.3,
    read_on: "2026-12-25",
    source: `${DOCS}/workers/platform/pricing/`,
    quote: "+$0.30 per additional million",
  },
  worker_cpu_ms: {
    unit: MILLION,
    included_per_month: 30 * MILLION,
    usd_per_unit: 0.02,
    read_on: "2026-12-25",
    source: `${DOCS}/workers/platform/pricing/`,
    quote: "+$0.02 per additional million CPU milliseconds",
  },
  d1_rows_read: {
    unit: MILLION,
    included_per_month: 25_000 * MILLION,
    usd_per_unit: 0.001,
    read_on: "2026-12-25",
    source: `${DOCS}/d1/platform/pricing/`,
    quote: "First 25 billion / month included + $0.001 / million rows",
  },
  d1_rows_written: {
    unit: MILLION,
    included_per_month: 50 * MILLION,
    usd_per_unit: 1,
    read_on: "2026-12-25",
    source: `${DOCS}/d1/platform/pricing/`,
    quote: "First 50 million / month included + $1.00 / million rows",
  },
  r2_class_a: {
    unit: MILLION,
    included_per_month: MILLION,
    usd_per_unit: 4.5,
    read_on: "2026-12-25",
    source: `${DOCS}/r2/pricing/`,
    quote: "$4.50 / million requests",
  },
  r2_class_b: {
    unit: MILLION,
    included_per_month: 10 * MILLION,
    usd_per_unit: 0.36,
    read_on: "2026-12-25",
    source: `${DOCS}/r2/pricing/`,
    quote: "$0.36 / million requests",
  },
  durable_object_requests: {
    unit: MILLION,
    included_per_month: MILLION,
    usd_per_unit: 0.15,
    read_on: "2026-12-25",
    source: `${DOCS}/durable-objects/platform/pricing/`,
    quote: "1 million / month, + $0.15/million",
  },
  durable_object_gb_seconds: {
    unit: MILLION,
    included_per_month: 400_000,
    usd_per_unit: 12.5,
    read_on: "2026-12-25",
    source: `${DOCS}/durable-objects/platform/pricing/`,
    quote: "400,000 GB-s / month, + $12.50/million GB-s",
  },
  // The page includes 10,000 neurons a day. Thirty days of even use come to this.
  ai_neurons: {
    unit: 1_000,
    included_per_month: 300_000,
    usd_per_unit: 0.011,
    read_on: "2026-12-25",
    source: `${DOCS}/workers-ai/platform/pricing/`,
    quote: "$0.011 / 1,000 Neurons",
  },
} as const satisfies Record<string, CloudflarePrice>;

export type CloudflareUsage = Readonly<Record<keyof typeof CLOUDFLARE_PRICES, number>>;

export const CLOUDFLARE_PLAN_USD_PER_MONTH = 5;
/** Prices change. An older table proves nothing about today's bill. */
export const CLOUDFLARE_PRICES_MAX_AGE_DAYS = 90;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The prices that nobody has compared with their page for too long, or that lie in the future. */
export function outdatedPrices(
  now: Date,
  prices: Readonly<Record<string, CloudflarePrice>> = CLOUDFLARE_PRICES,
): string[] {
  return Object.entries(prices)
    .filter(([, { read_on }]) => {
      const age = (now.getTime() - Date.parse(`${read_on}T00:00:00.000Z`)) / DAY_MS;
      return !(age >= 0 && age <= CLOUDFLARE_PRICES_MAX_AGE_DAYS);
    })
    .map(([name]) => name);
}

/**
 * The bill for one month. Cloudflare takes off what the plan includes and rounds
 * the rest up to the next whole unit (stated for R2 and for Durable Objects, and
 * assumed for the others, where it can only make the result higher).
 */
export function monthlyBillUsd(usage: CloudflareUsage): {
  readonly total: number;
  readonly lines: Readonly<Record<keyof CloudflareUsage, number>>;
} {
  const names = Object.keys(CLOUDFLARE_PRICES) as (keyof CloudflareUsage)[];
  const lines = Object.fromEntries(
    names.map((name) => {
      const { unit, included_per_month, usd_per_unit } = CLOUDFLARE_PRICES[name];
      return [name, Math.ceil(Math.max(0, usage[name] - included_per_month) / unit) * usd_per_unit];
    }),
  ) as Record<keyof CloudflareUsage, number>;
  return {
    lines,
    total: names.reduce((sum, name) => sum + lines[name], CLOUDFLARE_PLAN_USD_PER_MONTH),
  };
}

/** What a usage costs by itself, before anything is included. For comparing two usages. */
export function grossUsd(usage: Partial<CloudflareUsage>): number {
  return (Object.entries(usage) as [keyof CloudflareUsage, number][]).reduce(
    (sum, [name, used]) =>
      sum + (used / CLOUDFLARE_PRICES[name].unit) * CLOUDFLARE_PRICES[name].usd_per_unit,
    0,
  );
}
