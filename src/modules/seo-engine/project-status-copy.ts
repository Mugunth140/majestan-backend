import { priceLabel } from './seo-utils';

/**
 * Project pages by possession status: "new-launch-projects-in-chennai",
 * "ready-to-move-projects-in-sholinganallur-chennai". A city page exists with
 * one project in that status; a locality page only with LOCALITY_MIN.
 */
export const PROJECT_STATUSES = [
  { status: 'new_launch', slug: 'new-launch', label: 'New Launch' },
  { status: 'under_construction', slug: 'under-construction', label: 'Under Construction' },
  { status: 'ready_to_move', slug: 'ready-to-move', label: 'Ready to Move' },
] as const;
export type ProjectStatusKey = (typeof PROJECT_STATUSES)[number]['status'];
export const PROJECT_STATUS_PATH = /^\/(new-launch|under-construction|ready-to-move)-projects-in-([a-z0-9-]+)$/;
/** A locality page needs this many projects in the status. */
export const LOCALITY_MIN = 5;
/** Below this a city page is shown but not indexed. */
export const CITY_INDEX_MIN = 3;

export type ProjectStatusFacts = {
  status: ProjectStatusKey;
  city: string;
  locality: string;
  total: number;
  builders: number;
  minPrice: number | null;
  maxPrice: number | null;
  /** Project counts by type label, largest first: [["Apartments", 12], …]. */
  types: [string, number][];
  /** City pages only: localities with the most projects, largest first. */
  topLocalities: [string, number][];
};

const WHAT: Record<ProjectStatusKey, string> = {
  new_launch:
    'New launch projects have just opened for booking, often at introductory prices, with possession a few years away.',
  under_construction:
    'Under-construction projects are being built now; each project page lists its expected possession date and RERA details.',
  ready_to_move:
    'Ready-to-move projects are complete, so you can inspect the finished home and move in soon after registration.',
};

const list = (items: [string, number][]) => {
  const parts = items.map(([name, n]) => `${name} (${n})`);
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] || '';
};

/** Title, description, heading, intro and FAQs of one status page, from its live facts. */
export function projectStatusCopy(f: ProjectStatusFacts) {
  const label = PROJECT_STATUSES.find((s) => s.status === f.status)!.label;
  const lower = label.toLowerCase();
  const place = f.locality ? `${f.locality}, ${f.city}` : f.city;
  const h1 = `${label} Projects in ${place}`;
  const suffix = ' | Majestan Realty';
  const meta_title = h1.length + suffix.length <= 65 ? h1 + suffix : h1;
  const count = `${f.total} ${lower} project${f.total === 1 ? '' : 's'}`;
  const from = f.minPrice ? ` from ${priceLabel(f.minPrice)}` : '';
  const kinds = f.types.map(([t]) => t.toLowerCase());
  const kindText = kinds.length > 1 ? `${kinds.slice(0, -1).join(', ')} and ${kinds[kinds.length - 1]}` : kinds[0] || 'homes';
  const meta_description = `Explore ${count} in ${place}: ${kindText}${from}. Compare prices, BHK options, floor plans and RERA details with Majestan Realty.`.slice(0, 160);

  const range =
    f.minPrice && f.maxPrice && f.maxPrice > f.minPrice
      ? `Prices range from ${priceLabel(f.minPrice)} to ${priceLabel(f.maxPrice)}.`
      : f.minPrice
        ? `Prices start from ${priceLabel(f.minPrice)}.`
        : '';
  const intro = [
    `Majestan Realty lists ${count} in ${place}${f.builders > 1 ? ` by ${f.builders} builders` : ''}.`,
    range,
    f.types.length > 1 ? `By type: ${list(f.types)}.` : '',
    f.topLocalities.length ? `Localities with the most ${lower} projects: ${list(f.topLocalities.slice(0, 3))}.` : '',
    WHAT[f.status],
  ]
    .filter(Boolean)
    .join(' ');

  const faqs = [
    {
      question: `How many ${lower} projects are there in ${place}?`,
      answer: `Majestan Realty currently lists ${count} in ${place}.`,
    },
    ...(f.minPrice
      ? [{ question: `What is the starting price of ${lower} projects in ${place}?`, answer: range }]
      : []),
    ...(f.topLocalities.length
      ? [
          {
            question: `Which localities in ${f.city} have the most ${lower} projects?`,
            answer: `Most ${lower} projects are in ${list(f.topLocalities.slice(0, 3))}.`,
          },
        ]
      : []),
    { question: `What does ${lower} mean?`, answer: WHAT[f.status] },
  ];
  return { h1, meta_title, meta_description, intro, faqs };
}
