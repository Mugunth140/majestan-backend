/**
 * Shared resale condition + size step definitions for resale PSEO pages.
 * Pure: no DB access. SQL helpers take column names so they work in both
 * TypeORM query builders (entity aliases) and raw SQL (snake_case).
 */

export type SizeKind = 'bhk' | 'acre' | 'cent' | 'sqft';

export type SizeStep = {
  key: string;
  kind: SizeKind;
  bedrooms?: number;
  minSqft: number | null; // inclusive
  maxSqft: number | null; // exclusive
  label: string;
};

export const SQFT_PER_ACRE = 43560;
export const SQFT_PER_CENT = 435.6;
export const SQFT_PER_GROUND = 2400;
export const SQFT_PER_SQYD = 9;

/** apiValues that have resale pages (no coworking). */
export const RESALE_TYPES: string[] = [
  'apartment',
  'villa',
  'individual_portion',
  'portion',
  'farm_house',
  'farmland',
  'plot',
  'commercial',
  'industrial',
];

const BHK_TYPES = ['apartment', 'villa', 'individual_portion', 'portion', 'farm_house'];

const round = (n: number) => Math.round(n * 100) / 100;
const fmt = (n: number) => n.toLocaleString('en-US');

/** Build below / range / above steps from ascending bounds in a given unit. */
function rangeSteps(
  kind: SizeKind,
  bounds: number[],
  factor: number,
  slug: (n: number) => string,
  unitLabel: string,
  numLabel: (n: number) => string,
): SizeStep[] {
  const sqft = (n: number) => round(n * factor);
  const steps: SizeStep[] = [];
  const first = bounds[0];
  steps.push({
    key: `below-${slug(first)}`,
    kind,
    minSqft: null,
    maxSqft: sqft(first),
    label: `Below ${numLabel(first)} ${unitLabel}`,
  });
  for (let i = 0; i < bounds.length - 1; i++) {
    const a = bounds[i];
    const b = bounds[i + 1];
    steps.push({
      key: `${slug(a)}-to-${slug(b)}`,
      kind,
      minSqft: sqft(a),
      maxSqft: sqft(b),
      label: `${numLabel(a)}–${numLabel(b)} ${unitLabel}`,
    });
  }
  const last = bounds[bounds.length - 1];
  steps.push({
    key: `above-${slug(last)}`,
    kind,
    minSqft: sqft(last),
    maxSqft: null,
    label: `Above ${numLabel(last)} ${unitLabel}`,
  });
  return steps;
}

const BHK_STEPS: SizeStep[] = [1, 2, 3, 4].map((n) => ({
  key: `${n}-bhk`,
  kind: 'bhk' as const,
  bedrooms: n,
  minSqft: null,
  maxSqft: null,
  label: `${n} BHK`,
}));

const ACRE_STEPS = rangeSteps('acre', [1, 2, 5, 10], SQFT_PER_ACRE, (n) => `${n}-acre${n === 1 ? '' : 's'}`, 'Acre', String);
const CENT_STEPS = rangeSteps('cent', [3, 5, 10], SQFT_PER_CENT, (n) => `${n}-cents`, 'Cent', String);
const SQFT_STEPS = rangeSteps('sqft', [1000, 2000, 5000, 10000], 1, (n) => `${n}-sq-ft`, 'Sq Ft', fmt);

export function sizeStepsFor(propertyType: string): SizeStep[] {
  if (BHK_TYPES.includes(propertyType)) return BHK_STEPS;
  if (propertyType === 'farmland') return ACRE_STEPS;
  if (propertyType === 'plot') return CENT_STEPS;
  if (propertyType === 'commercial' || propertyType === 'industrial') return SQFT_STEPS;
  return [];
}

export function findSizeStep(propertyType: string, key: string): SizeStep | null {
  return sizeStepsFor(propertyType).find((s) => s.key === key) ?? null;
}

/**
 * SQL boolean: normalised condition (condition, else transaction type;
 * lower-cased, underscores to spaces) starts with "resale". Covers
 * "Resale", "Resale Occupied", "Resale Tenant Occupied", "resale_..." etc.
 */
export function resaleConditionSql(conditionCol: string, transactionCol: string): string {
  return `LOWER(REPLACE(COALESCE(NULLIF(TRIM(${conditionCol}), ''), ${transactionCol}), '_', ' ')) LIKE 'resale%'`;
}

function unitFactorSql(unitCol: string): string {
  return (
    `(CASE ` +
    `WHEN LOWER(${unitCol}) LIKE '%acre%' THEN ${SQFT_PER_ACRE} ` +
    `WHEN LOWER(${unitCol}) LIKE '%cent%' THEN ${SQFT_PER_CENT} ` +
    `WHEN LOWER(${unitCol}) LIKE '%ground%' THEN ${SQFT_PER_GROUND} ` +
    `WHEN LOWER(${unitCol}) LIKE '%yard%' OR LOWER(${unitCol}) LIKE '%yd%' THEN ${SQFT_PER_SQYD} ` +
    `ELSE 1 END)`
  );
}

/** SQL expression for the listing area in sq ft, honouring area_unit. */
export function normalisedAreaSql(
  kind: 'land' | 'built',
  d: {
    plotArea: string;
    areaSqft: string;
    superBuiltUp: string;
    carpet: string;
    areaUnit: string;
    plotSizeCents: string;
  },
): string {
  const f = unitFactorSql(d.areaUnit);
  if (kind === 'land') {
    return (
      `COALESCE(NULLIF(${d.plotArea}, 0) * ${f}, ` +
      `NULLIF(${d.plotSizeCents}, 0) * ${SQFT_PER_CENT}, ` +
      `NULLIF(${d.areaSqft}, 0) * ${f})`
    );
  }
  return (
    `COALESCE(NULLIF(${d.superBuiltUp}, 0), NULLIF(${d.areaSqft}, 0), NULLIF(${d.carpet}, 0)) * ${f}`
  );
}

/** WHERE fragment for a size step with `?` placeholders. */
export function sizeStepSql(
  step: SizeStep,
  areaExpr: string,
  bedroomsCol: string,
): { sql: string; params: number[] } {
  if (step.kind === 'bhk') {
    const n = step.bedrooms as number;
    return n >= 4
      ? { sql: `${bedroomsCol} >= ?`, params: [n] }
      : { sql: `${bedroomsCol} = ?`, params: [n] };
  }
  const parts: string[] = [];
  const params: number[] = [];
  if (step.minSqft !== null) {
    parts.push(`(${areaExpr}) >= ?`);
    params.push(step.minSqft);
  }
  if (step.maxSqft !== null) {
    parts.push(`(${areaExpr}) < ?`);
    params.push(step.maxSqft);
  }
  return { sql: parts.join(' AND '), params };
}
