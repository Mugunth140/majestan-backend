import { listingCopy, ListingFacts } from './listing-copy';

const base: ListingFacts = {
  intent: 'buy',
  typeLabel: 'Apartments',
  size: '',
  locality: '',
  city: 'Coimbatore',
  isRoad: false,
  total: 0,
  projects: 0,
  minPrice: null,
  maxPrice: null,
  pricedCount: 0,
  avgPriceSqft: null,
  sqftSamples: 0,
  bhkMix: [],
  topLocalities: [],
};
const facts = (over: Partial<ListingFacts>): ListingFacts => ({
  ...base,
  ...over,
});
const allText = (c: ReturnType<typeof listingCopy>) =>
  [
    c.meta_title,
    c.h1,
    c.meta_description,
    c.intro,
    ...c.faqs.flatMap((f) => [f.question, f.answer]),
  ].join('\n');

describe('listingCopy', () => {
  it('city_sale_page', () => {
    const c = listingCopy(
      facts({
        city: 'Chennai',
        total: 12,
        projects: 12,
        minPrice: 4500000,
        maxPrice: 21000000,
        pricedCount: 12,
      }),
    );
    expect(c.h1).toBe('Apartments for Sale in Chennai');
    expect(c.meta_title).toBe(
      'Apartments for Sale in Chennai | Majestan Realty',
    );
    expect(c.meta_description).toContain('12 apartments for sale in Chennai');
    expect(c.meta_description).toContain('₹45 Lakh to ₹2.1 Cr');
    expect(c.intro).toContain('12 new projects');
  });

  it('locality_bhk_rent_page', () => {
    const c = listingCopy(
      facts({
        intent: 'rent',
        size: '3 BHK',
        locality: 'Peelamedu',
        total: 4,
        minPrice: 18000,
        maxPrice: 32000,
        pricedCount: 4,
      }),
    );
    expect(c.h1).toBe('3 BHK Apartments for Rent in Peelamedu, Coimbatore');
    expect(c.meta_description).toContain('monthly rent');
    expect(allText(c)).not.toMatch(/project/i);
  });

  it('place_never_repeats_city', () => {
    for (const locality of ['', 'Medavakkam', 'Chennai'])
      expect(
        allText(
          listingCopy(
            facts({
              city: 'Chennai',
              locality,
              total: 5,
              pricedCount: 2,
              minPrice: 10,
              maxPrice: 20,
              topLocalities: [{ name: 'Porur', total: 3 }],
            }),
          ),
        ),
      ).not.toMatch(/Chennai,\s*Chennai/);
  });

  it('thin_and_single_price_copy', () => {
    const empty = listingCopy(facts({ total: 0 }));
    expect(empty.meta_description).not.toMatch(/\b0\b/);
    expect(empty.meta_description).toContain('Majestan Realty');
    expect(allText(empty)).not.toMatch(/\b0 /);
    const single = listingCopy(
      facts({ total: 1, pricedCount: 1, minPrice: 5000000, maxPrice: 5000000 }),
    );
    expect(single.meta_description).not.toContain(' to ');
    expect(single.faqs.some((f) => /range/i.test(f.question))).toBe(false);
  });

  it('long_names_fit_limits', () => {
    const c = listingCopy(
      facts({
        intent: 'rent',
        typeLabel: 'Commercial Spaces',
        size: '3 BHK',
        locality: 'L and T Bypass Road',
        isRoad: true,
        total: 9,
        pricedCount: 9,
        minPrice: 25000,
        maxPrice: 450000,
        avgPriceSqft: 45,
        sqftSamples: 6,
      }),
    );
    expect(c.meta_description.length).toBeLessThanOrEqual(160);
    expect(c.meta_title).not.toContain('| Majestan Realty');
    expect(c.meta_title).toBe(
      '3 BHK Commercial Spaces for Rent in L and T Bypass Road, Coimbatore',
    );
  });

  it('drops the brand when the whole title would pass 70 characters', () => {
    const c = listingCopy(facts({ typeLabel: 'Independent Houses', locality: 'Nehru Nagar West', city: 'Coimbatore' }));
    expect(c.meta_title).toBe('Independent Houses for Sale in Nehru Nagar West, Coimbatore');
  });

  it('faqs_match_facts', () => {
    const c = listingCopy(
      facts({
        total: 7,
        pricedCount: 5,
        minPrice: 3000000,
        maxPrice: 9000000,
        avgPriceSqft: 6200,
        sqftSamples: 5,
        topLocalities: [
          { name: 'Peelamedu', total: 4 },
          { name: 'Saravanampatti', total: 3 },
        ],
      }),
    );
    expect(c.faqs.map((f) => f.question)).toEqual([
      'How many apartments are available for sale in Coimbatore?',
      'What is the price range for apartments for sale in Coimbatore?',
      'What is the average asking price per square foot for apartments in Coimbatore?',
      'Which localities in Coimbatore have the most apartments for sale?',
    ]);
    expect(c.faqs[0].answer).toContain('7');
    expect(c.faqs[1].answer).toContain('₹30 Lakh');
    expect(c.faqs[2].answer).toContain('₹6,200');
    expect(c.faqs[3].answer).toContain('Peelamedu (4)');
    // Locality pages do not get the localities FAQ.
    expect(
      listingCopy(
        facts({
          locality: 'Peelamedu',
          total: 4,
          topLocalities: [{ name: 'X', total: 2 }],
        }),
      ).faqs.some((f) => /localities/.test(f.question)),
    ).toBe(false);
  });

  it('resale_and_use_hub_words', () => {
    const resale = listingCopy(
      facts({
        intent: 'resale',
        typeLabel: 'Plots',
        total: 3,
        pricedCount: 3,
        minPrice: 1000000,
        maxPrice: 4000000,
      }),
    );
    expect(resale.h1).toBe('Plots for Resale in Coimbatore');
    expect(resale.meta_description).toContain('asking price');
    const hub = listingCopy(
      facts({ intent: 'rent', typeLabel: 'Office Spaces', total: 5 }),
    );
    expect(hub.h1).toBe('Office Spaces for Rent in Coimbatore');
  });

  it('bhk_mix_in_intro_only_without_size', () => {
    const mix = [
      { bedrooms: 2, total: 5 },
      { bedrooms: 3, total: 3 },
    ];
    expect(listingCopy(facts({ total: 8, bhkMix: mix })).intro).toContain(
      '2 BHK (5) and 3 BHK (3)',
    );
    expect(
      listingCopy(facts({ total: 8, size: '2 BHK', bhkMix: mix })).intro,
    ).not.toContain('3 BHK (3)');
  });
  it('single_project_with_unit_range_prints_range', () => {
    const c = listingCopy(
      facts({
        city: 'Chennai',
        locality: 'Porur',
        total: 1,
        projects: 1,
        pricedCount: 1,
        minPrice: 4500000,
        maxPrice: 21000000,
      }),
    );
    expect(c.intro).toContain('₹45 Lakh to ₹2.1 Cr');
    expect(c.intro).not.toContain('The listed asking price is');
    expect(c.meta_description).toContain('₹45 Lakh to ₹2.1 Cr');
  });

  it('mix_and_localities_never_claim_a_majority', () => {
    const c = listingCopy(
      facts({
        total: 50,
        projects: 40,
        bhkMix: [
          { bedrooms: 2, total: 3 },
          { bedrooms: 3, total: 2 },
        ],
        topLocalities: [
          { name: 'Peelamedu', total: 3 },
          { name: 'Porur', total: 2 },
        ],
      }),
    );
    expect(allText(c)).not.toMatch(/\bMost (are|listings)\b/);
    expect(c.intro).toContain(
      'The largest groups are 2 BHK (3) and 3 BHK (2).',
    );
    expect(c.intro).toContain(
      'Localities with the most listings: Peelamedu (3) and Porur (2).',
    );
  });
});
