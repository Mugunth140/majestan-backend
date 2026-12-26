import { priceLabel } from './seo-utils';
import { cleanSeoText } from './seo-quality';

/** What one listing page shows, gathered from live inventory. */
export type ListingFacts = {
  intent: 'buy' | 'rent' | 'resale';
  /** Plural label: "Apartments", "Office Spaces", "Properties". */
  typeLabel: string;
  /** "3 BHK", "1,200–1,500 sq.ft" or ''. */
  size: string;
  /** '' on city pages; already passed through localityLabel(). */
  locality: string;
  city: string;
  /** Road hub ("Avinashi Road"). */
  isRoad: boolean;
  /** What the grid shows (properties + projects where shown). */
  total: number;
  /** Projects inside total (0 for rent, resale and hubs). */
  projects: number;
  minPrice: number | null;
  maxPrice: number | null;
  pricedCount: number;
  avgPriceSqft: number | null;
  sqftSamples: number;
  /** Properties with bedrooms only, sorted by total desc. */
  bhkMix: { bedrooms: number; total: number }[];
  /** City pages only, at most 5, sorted by total desc. */
  topLocalities: { name: string; total: number }[];
};

export type ListingCopy = {
  meta_title: string;
  h1: string;
  meta_description: string;
  /** 1–3 plain sentences, no HTML. */
  intro: string;
  faqs: { question: string; answer: string }[];
};

const SUFFIX = ' | Majestan Realty';
// Whole title, brand included; longer ones drop the brand.
const TITLE_MAX = 70;
const DESCRIPTION_MAX = 160;

const list = (parts: string[]) =>
  parts.length < 2
    ? parts.join('')
    : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Title, description, H1, intro and FAQs of a listing page, from facts only.
 * Every sentence is included only when its data exists, so thin pages never
 * read "0 listings" or a one-point price range.
 */
export function listingCopy(f: ListingFacts): ListingCopy {
  const locality =
    f.locality &&
    f.locality.trim().toLowerCase() !== f.city.trim().toLowerCase()
      ? f.locality.trim()
      : '';
  const place = locality ? `${locality}, ${f.city}` : f.city;
  const word =
    f.intent === 'rent' ? 'Rent' : f.intent === 'resale' ? 'Resale' : 'Sale';
  const rent = f.intent === 'rent';
  const type = f.typeLabel.toLowerCase();
  const phrase = [f.size, type].filter(Boolean).join(' ');
  const heading =
    [f.size, f.typeLabel].filter(Boolean).join(' ') +
    ` for ${word} in ${place}`;
  const forPlace = `for ${word.toLowerCase()} in ${place}`;
  const priceNoun = rent ? 'monthly rent' : 'asking price';
  // One project can span a range by itself (its units), so the range does not
  // need two priced listings.
  const hasRange =
    Number(f.minPrice) > 0 && Number(f.maxPrice) > Number(f.minPrice);
  const range = hasRange
    ? `${priceLabel(f.minPrice)} to ${priceLabel(f.maxPrice)}`
    : '';
  const hasSqft = f.sqftSamples >= 2 && Number(f.avgPriceSqft) > 0;
  const sqft = hasSqft
    ? `₹${Math.round(Number(f.avgPriceSqft)).toLocaleString('en-IN')}`
    : '';

  const meta_title = heading.length + SUFFIX.length <= TITLE_MAX ? heading + SUFFIX : heading;

  // Description: count first, then price range, then the call to action;
  // trailing clauses go first when the text is too long.
  const counted =
    f.total <= 0
      ? `Browse ${phrase} ${forPlace} on Majestan Realty`
      : !f.size && f.total > 1
        ? `${f.total} ${phrase} ${forPlace}`
        : `${phrase.charAt(0).toUpperCase() + phrase.slice(1)} ${forPlace}: ${plural(f.total, 'listing')}`;
  const priced = range
    ? `${counted}, ${rent ? 'monthly rent' : 'asking prices'} ${range}`
    : counted;
  const candidates =
    f.total <= 0
      ? [`${counted}. Compare photos, prices and details.`, `${counted}.`]
      : [
          `${priced}. Compare photos, prices and details on Majestan Realty.`,
          `${priced} on Majestan Realty.`,
          `${priced}.`,
          `${counted} on Majestan Realty.`,
          `${counted}.`,
        ];
  const meta_description =
    candidates.find((text) => text.length <= DESCRIPTION_MAX) ??
    candidates[candidates.length - 1];

  const intro: string[] = [];
  if (f.total <= 0)
    intro.push(
      `There are no ${phrase} ${forPlace} listed right now. New listings appear here as soon as they are verified.`,
    );
  else {
    const listed =
      f.size || f.total === 1
        ? plural(f.total, 'listing') + ' of ' + phrase
        : `${f.total} ${phrase}`;
    intro.push(
      f.projects > 0 && f.projects === f.total
        ? `Majestan Realty lists ${plural(f.projects, 'new project')} with ${phrase} ${forPlace}.`
        : `Majestan Realty lists ${listed} ${forPlace}${f.projects > 0 ? `, including ${plural(f.projects, 'new project')}` : ''}.`,
    );
    if (range)
      intro.push(
        `${rent ? 'Monthly rents' : 'Asking prices'} range from ${range}.`,
      );
    else if (Number(f.minPrice) > 0)
      intro.push(`The listed ${priceNoun} is ${priceLabel(f.minPrice)}.`);
    if (sqft) intro.push(`The average ${priceNoun} is ${sqft} per sq.ft.`);
    if (!f.size && f.bhkMix.length >= 2)
      intro.push(
        `The largest groups are ${list(f.bhkMix.slice(0, 2).map((m) => `${m.bedrooms} BHK (${m.total})`))}.`,
      );
    if (!locality && f.topLocalities.length >= 2)
      intro.push(
        `Localities with the most listings: ${list(f.topLocalities.slice(0, 3).map((l) => `${l.name} (${l.total})`))}.`,
      );
  }

  const faqs: ListingCopy['faqs'] = [];
  if (f.total > 0) {
    faqs.push({
      question: `How many ${phrase} are available ${forPlace}?`,
      answer: `Majestan Realty currently lists ${plural(f.total, 'matching listing')}${f.projects > 0 ? `, including ${plural(f.projects, 'new project')}` : ''}.`,
    });
    if (range)
      faqs.push({
        question: `What is the ${rent ? 'monthly rent' : 'price'} range for ${phrase} ${forPlace}?`,
        answer: `${rent ? 'Monthly rents' : 'Asking prices'} range from ${range}, based on ${plural(f.pricedCount, 'listing')} with a stated ${rent ? 'rent' : 'price'}.`,
      });
    if (sqft)
      faqs.push({
        question: `What is the average ${priceNoun} per square foot for ${phrase} in ${place}?`,
        answer: `The average ${priceNoun} is ${sqft} per sq.ft, based on ${plural(f.sqftSamples, 'listing')} with known prices and areas.`,
      });
    if (!locality && f.topLocalities.length >= 2)
      faqs.push({
        question: `Which localities in ${f.city} have the most ${phrase} for ${word.toLowerCase()}?`,
        answer: `Localities with the most listings: ${list(f.topLocalities.map((l) => `${l.name} (${l.total})`))}.`,
      });
  }

  const clean = (text: string) => cleanSeoText(text, f.city);
  return {
    meta_title: clean(meta_title),
    h1: clean(heading),
    meta_description: clean(meta_description),
    intro: clean(intro.join(' ')),
    faqs: faqs.map((q) => ({
      question: clean(q.question),
      answer: clean(q.answer),
    })),
  };
}
