jest.mock('../storage/storage.service', () => ({ StorageService: class {} }));
import { SeoEngineService, singleTypeListingPath } from './seo-engine.service';

const cities = [
  { id: 1, city_name: 'Coimbatore' },
  { id: 2, city_name: 'Chennai' },
];
const subs: Record<number, any[]> = {
  1: [
    { id: 10, locality_name: 'Peelamedu' },
    { id: 11, locality_name: 'ganapathy' },
  ],
  2: [{ id: 20, locality_name: 'Medavakkam, Chennai' }],
};
const item = (over: any = {}) => ({
  id: Math.random(),
  title: 'x',
  slug: 'x',
  type: 'apartment',
  price: 5000000,
  max_price: 5000000,
  area_sqft: 1000,
  bedrooms: 2,
  locality_name: 'Peelamedu',
  ...over,
});

/**
 * Routes resolve()'s queries by SQL text. `properties(sql)` answers the
 * property inventory query, `projects` the project one.
 */
function service(opts: {
  properties: (sql: string) => any[];
  projects?: any[];
  config?: any;
}) {
  const query = jest.fn(async (sql: string, args: any[] = []) => {
    if (sql.includes('FROM seo_redirects')) return [];
    if (sql.includes('FROM seo_configs WHERE public_path'))
      return opts.config ? [opts.config] : [];
    if (sql.includes('FROM cities')) return cities;
    if (sql.includes('FROM sublocations')) return subs[args[0]] ?? [];
    if (sql.includes('SELECT 1 FROM properties p')) return [{ 1: 1 }];
    if (sql.includes('FROM projects p')) return opts.projects ?? [];
    if (sql.includes('FROM properties p')) return opts.properties(sql);
    return [];
  });
  return { svc: new SeoEngineService({ query } as any), query };
}
const inventoryCalls = (query: jest.Mock) =>
  query.mock.calls.filter(
    ([sql]) =>
      /FROM (properties|projects) p\b/.test(sql) && !sql.startsWith('SELECT 1'),
  );

describe('listing pages resolve from inventory facts', () => {
  it('rent_page_with_two_listings_noindex', async () => {
    const { svc } = service({ properties: () => [item(), item()] });
    const seo = await svc.resolve(
      '/apartments-for-rent-in-peelamedu-coimbatore',
    );
    expect(seo.scope).toBe('listing');
    expect(seo.robots_index).toBe(false);
    const three = service({ properties: () => [item(), item(), item()] });
    expect(
      (await three.svc.resolve('/apartments-for-rent-in-peelamedu-coimbatore'))
        .robots_index,
    ).toBe(true);
  });

  it('hub_counts_exclude_projects', async () => {
    const { svc, query } = service({
      properties: () => [
        item({ type: 'commercial' }),
        item({ type: 'commercial' }),
        item({ type: 'commercial' }),
      ],
      projects: [item(), item()],
    });
    const seo = await svc.resolve('/office-spaces-for-rent-in-coimbatore');
    expect(
      query.mock.calls.some(([sql]) => sql.includes('FROM projects p')),
    ).toBe(false);
    expect(seo.faqs[0].answer).toContain('3 matching listings');
    expect(seo.faqs[0].answer).not.toContain('project');
  });

  it('sale_page_counts_projects_in_copy', async () => {
    const { svc } = service({
      properties: () => [],
      projects: [
        item({ price: 4500000, max_price: 21000000, price_sqft: 7000 }),
      ],
    });
    const seo = await svc.resolve('/apartments-for-sale-in-chennai');
    expect(seo.robots_index).toBe(true);
    expect(seo.meta_title).toBe(
      'Apartments for Sale in Chennai | Majestan Realty',
    );
    expect(seo.intro_content).toContain('1 new project');
  });

  it('size_page_identical_to_parent_noindex', async () => {
    const four = [
      item({ bedrooms: 3 }),
      item({ bedrooms: 3 }),
      item({ bedrooms: 3 }),
      item({ bedrooms: 3 }),
    ];
    const same = service({ properties: () => four });
    expect(
      (
        await same.svc.resolve(
          '/3-bhk-apartments-for-sale-in-peelamedu-coimbatore',
        )
      ).robots_index,
    ).toBe(false);
    const parentHasMore = service({
      properties: (sql) =>
        sql.includes('d.bedrooms=?') ? four : [...four, item(), item()],
    });
    const seo = await parentHasMore.svc.resolve(
      '/3-bhk-apartments-for-sale-in-peelamedu-coimbatore',
    );
    expect(seo.robots_index).toBe(true);
    expect(seo.h1).toBe('3 BHK Apartments for Sale in Peelamedu, Coimbatore');
  });

  it('listing_ignores_listing_scope_config', async () => {
    const { svc } = service({
      properties: () => [item(), item()],
      config: {
        id: 9,
        scope: 'listing',
        config_key: 'listing:x',
        public_path: '/apartments-for-sale-in-peelamedu-coimbatore',
        meta_title: 'Hand made',
        robots_index: 0,
      },
    });
    const seo = await svc.resolve(
      '/apartments-for-sale-in-peelamedu-coimbatore',
    );
    expect(seo.config_key).toBeUndefined();
    expect(seo.meta_title).toBe(
      'Apartments for Sale in Peelamedu, Coimbatore | Majestan Realty',
    );
    expect(seo.robots_index).toBe(true);
  });

  it('listing_resolve_is_cached', async () => {
    const { svc, query } = service({ properties: () => [item(), item()] });
    await svc.resolve('/apartments-for-sale-in-chennai');
    const first = inventoryCalls(query).length;
    expect(first).toBeGreaterThan(0);
    await svc.resolve('/apartments-for-sale-in-chennai');
    expect(inventoryCalls(query).length).toBe(first);
  });

  it('faqs_in_json_ld', async () => {
    const { svc } = service({
      properties: () => [item({ price: 4000000 }), item({ price: 6000000 })],
    });
    const seo = await svc.resolve(
      '/apartments-for-sale-in-peelamedu-coimbatore',
    );
    expect(seo.faqs.length).toBeGreaterThanOrEqual(2);
    const faq = seo.json_ld['@graph'].find(
      (n: any) => n['@type'] === 'FAQPage',
    );
    expect(faq.mainEntity).toHaveLength(seo.faqs.length);
  });

  it('city_page_names_top_localities', async () => {
    const { svc } = service({
      properties: () => [
        item({ locality_name: 'Medavakkam, Chennai' }),
        item({ locality_name: 'Medavakkam, Chennai' }),
        item({ locality_name: 'Porur' }),
      ],
    });
    const seo = await svc.resolve('/apartments-for-sale-in-chennai');
    expect(seo.intro_content).toContain('Medavakkam (2) and Porur (1)');
    expect(seo.intro_content).not.toMatch(/Chennai,\s*Chennai/);
  });
  it('sale_4_bhk_counts_exactly_4_like_the_grid', async () => {
    const { svc, query } = service({
      properties: () => [item({ bedrooms: 4 })],
      projects: [],
    });
    await svc.resolve('/4-bhk-villas-for-sale-in-coimbatore');
    const sqls = inventoryCalls(query).map(([sql]) => sql as string);
    expect(sqls.find((s) => s.includes('FROM properties p'))).toContain(
      'd.bedrooms=?',
    );
    expect(sqls.find((s) => s.includes('FROM projects p'))).toContain(
      'u.bedrooms=4',
    );
    const resale = service({ properties: () => [item({ bedrooms: 5 })] });
    await resale.svc.resolve('/4-bhk-apartments-for-resale-in-coimbatore');
    // Resale "4-bhk" means 4 and above on the grid too ("4+").
    expect(inventoryCalls(resale.query)[0][0]).toContain('d.bedrooms>=?');
  });
  it('lowercase_locality_is_title_cased', async () => {
    const { svc } = service({ properties: () => [item(), item()] });
    const seo = await svc.resolve(
      '/apartments-for-sale-in-ganapathy-coimbatore',
    );
    expect(seo.h1).toBe('Apartments for Sale in Ganapathy, Coimbatore');
    expect(seo.meta_description).toContain('in Ganapathy, Coimbatore');
  });

  it('implausible_prices_stay_out_of_the_copy', async () => {
    const { svc } = service({
      properties: () => [
        item({ price: 53.03, max_price: 53.03 }),
        item({ price: 5000000, max_price: 5000000 }),
        item({ price: 6000000, max_price: 6000000 }),
      ],
    });
    const seo = await svc.resolve(
      '/apartments-for-sale-in-peelamedu-coimbatore',
    );
    expect(seo.meta_description).toContain('₹50 Lakh to ₹60 Lakh');
    expect(seo.intro_content).not.toContain('₹53');
    const rent = service({
      properties: () => [
        item({ price: 500, max_price: 500 }),
        item({ price: 15000, max_price: 15000 }),
        item({ price: 25000, max_price: 25000 }),
      ],
    });
    expect(
      (await rent.svc.resolve('/apartments-for-rent-in-peelamedu-coimbatore'))
        .meta_description,
    ).toContain('₹15,000 to ₹25,000');
  });

  it('project_unit_prices_below_the_floor_are_skipped_in_sql', async () => {
    // A ₹53.03 unit must not become the project's MIN (hiding its real lowest
    // price) or drag its ₹/sq.ft average towards zero.
    const sale = service({ properties: () => [], projects: [item()] });
    await sale.svc.resolve('/plots-for-sale-in-coimbatore');
    const saleSql = inventoryCalls(sale.query).find(([sql]) =>
      sql.includes('FROM projects p'),
    )![0] as string;
    expect(saleSql.match(/u\.price>=100000/g)).toHaveLength(3);
    const rent = service({ properties: () => [], projects: [item()] });
    await rent.svc.resolve('/apartments-for-rent-in-coimbatore');
    const rentSql = inventoryCalls(rent.query).find(([sql]) =>
      sql.includes('FROM projects p'),
    )![0] as string;
    expect(rentSql.match(/u\.monthly_rent>=1000/g)).toHaveLength(3);
  });

  it('implausible_price_per_sqft_stays_out_of_the_average', async () => {
    // ₹2 Cr for "200 sq.ft" (a wrong area) is ₹1 lakh/sq.ft.
    const { svc } = service({
      properties: () => [
        item({ type: 'industrial', price: 20000000, area_sqft: 200 }),
        item({ type: 'industrial', price: 25000000, area_sqft: 5000 }),
        item({ type: 'industrial', price: 25000000, area_sqft: 5000 }),
      ],
    });
    const seo = await svc.resolve('/industrial-spaces-for-sale-in-coimbatore');
    expect(seo.intro_content).toContain('₹5,000 per sq.ft');
  });
});


describe('singleTypeListingPath', () => {
  const rule = { transaction_intent: 'buy' };
  it('points_a_one_type_properties_page_at_that_type_page', () => {
    expect(singleTypeListingPath('/properties-for-sale-in-medavakkam-chennai', rule, ['apartment'])).toBe(
      '/apartments-for-sale-in-medavakkam-chennai');
  });
  it('keeps_mixed_typed_and_hub_pages_as_they_are', () => {
    expect(singleTypeListingPath('/properties-for-sale-in-chennai', rule, ['apartment', 'villa'])).toBeNull();
    expect(singleTypeListingPath('/apartments-for-sale-in-chennai', { ...rule, property_type: 'apartment' }, ['apartment'])).toBeNull();
    expect(singleTypeListingPath('/properties-for-rent-on-avinashi-road-coimbatore', { ...rule, road_slug: 'avinashi-road' }, ['apartment'])).toBeNull();
    expect(singleTypeListingPath('/properties-for-sale-in-chennai', rule, [])).toBeNull();
  });
  it('skips_resale_types_without_a_resale_page', () => {
    expect(singleTypeListingPath('/properties-for-resale-in-coimbatore', { transaction_intent: 'resale' }, ['coworking'])).toBeNull();
  });
});
