jest.mock('../storage/storage.service', () => ({ StorageService: class {} }));
import { SeoEngineService } from './seo-engine.service';
import { intentWhere } from './seo-utils';

const cities = [{ id: 1, city_name: 'Coimbatore' }];
const subs: Record<number, any[]> = { 1: [{ id: 10, locality_name: 'Saravanampatti' }] };

// Route mocked responses by SQL substring.
const makeService = (properties: any[] = []) => {
  const query = jest.fn(async (sql: string, args: any[] = []) => {
    if (sql.includes('FROM cities')) return cities;
    if (sql.includes('FROM sublocations')) return subs[args[0]] ?? [];
    if (sql.includes('config_key=?') && args[0] === 'template:listing:apartment:resale')
      return [{
        config_key: args[0],
        meta_title: '{Size} {Property_Type} for Resale in {Sub_Locality}, {City} | Majestan Realty',
        h1: '{Size} {Property_Type} for Resale in {Sub_Locality}, {City}',
        meta_description: 'Explore {Size} {Property_Type} for resale in {Sub_Locality}, {City}. Compare second-hand listings and prices with Majestan Realty.',
      }];
    if (sql.includes('FROM properties p LEFT JOIN property_details d')) return properties;
    // Road existence check: a road "exists" when the test passes properties.
    if (sql.startsWith('SELECT 1 FROM properties p')) return properties.length ? [{ 1: 1 }] : [];
    return [];
  });
  return { svc: new SeoEngineService({ query } as any), query };
};

describe('resale listing rules', () => {
  it('infers a resale rule without a size', async () => {
    expect(await makeService().svc.inferRule('/apartments-for-resale-in-coimbatore')).toMatchObject({
      transaction_intent: 'resale', property_type: 'apartment', city_id: 1, size_step: null, bedrooms: null,
    });
  });

  it('infers a BHK resale rule in a locality', async () => {
    const rule: any = await makeService().svc.inferRule('/2-bhk-apartments-for-resale-in-saravanampatti-coimbatore');
    expect(rule).toMatchObject({ transaction_intent: 'resale', bedrooms: 2, sublocation_id: 10, locality_name: 'Saravanampatti' });
    expect(rule.size_step.key).toBe('2-bhk');
  });

  it('infers a sq ft size step', async () => {
    const rule: any = await makeService().svc.inferRule('/1000-sq-ft-to-2000-sq-ft-commercial-spaces-for-resale-in-coimbatore');
    expect(rule).toMatchObject({ property_type: 'commercial', bedrooms: null });
    expect(rule.size_step).toMatchObject({ key: '1000-sq-ft-to-2000-sq-ft', minSqft: 1000, maxSqft: 2000 });
  });

  it('parses a multi-token size prefix before a locality', async () => {
    const rule: any = await makeService().svc.inferRule('/below-3-cents-plots-for-resale-in-saravanampatti-coimbatore');
    expect(rule).toMatchObject({ property_type: 'plot', sublocation_id: 10 });
    expect(rule.size_step.key).toBe('below-3-cents');
  });

  it('rejects size steps on the wrong type, coworking and non-BHK sizes on sale/rent', async () => {
    const { svc } = makeService();
    expect(await svc.inferRule('/2-bhk-plots-for-resale-in-coimbatore')).toBeNull();
    expect(await svc.inferRule('/below-3-cents-apartments-for-resale-in-coimbatore')).toBeNull();
    expect(await svc.inferRule('/coworking-for-resale-in-coimbatore')).toBeNull();
    expect(await svc.inferRule('/below-3-cents-plots-for-sale-in-coimbatore')).toBeNull();
    expect(await svc.inferRule('/2-bhk-properties-for-resale-in-coimbatore')).toBeNull();
  });

  it('buy rule unchanged', async () => {
    expect(await makeService().svc.inferRule('/4-bhk-apartments-for-sale-in-coimbatore')).toEqual({
      inventory_kind: 'property',
      transaction_intent: 'buy',
      property_type: 'apartment',
      city_id: 1,
      city_name: 'Coimbatore',
      sublocation_id: null,
      locality_name: null,
      bedrooms: 4,
      size_step: null,
      minimum_active_listings: 1,
    });
    // Any BHK count still works for sale/rent, on any type, as before.
    expect(await makeService().svc.inferRule('/5-bhk-villas-for-rent-in-coimbatore')).toMatchObject({ bedrooms: 5, transaction_intent: 'rent' });
  });

  it('intentWhere(resale) restricts to resale sell listings', () => {
    const sql = intentWhere('resale');
    expect(sql).toContain("p.listing_type='Sell'");
    expect(sql).toContain("LIKE 'resale%'");
    expect(intentWhere('buy')).toBe("p.listing_type='Sell'");
    expect(intentWhere('rent')).toBe("p.listing_type='Rent'");
  });

  it('never counts projects for resale pages', async () => {
    const { svc, query } = makeService([]);
    const rule = { inventory_kind: 'property', transaction_intent: 'resale', property_type: 'apartment', city_name: 'Coimbatore', minimum_active_listings: 1 };
    expect((await svc.listingFacts(rule)).facts).toMatchObject({ total: 0, projects: 0 });
    expect(query.mock.calls.some(([sql]) => String(sql).includes('FROM projects'))).toBe(false);
  });

  it('filters resale inventory by a non-BHK size step', async () => {
    const { svc, query } = makeService([]);
    const rule: any = await svc.inferRule('/1000-sq-ft-to-2000-sq-ft-commercial-spaces-for-resale-in-coimbatore');
    await svc.resolve('/1000-sq-ft-to-2000-sq-ft-commercial-spaces-for-resale-in-coimbatore', false);
    const [sql, args] = query.mock.calls.find(([s]) => String(s).includes('FROM properties p LEFT JOIN property_details d')) as any[];
    expect(sql).toContain("LIKE 'resale%'");
    expect(sql).toContain('d.super_built_up_area');
    expect(args).toEqual(['Coimbatore', 'commercial', 1000, 2000]);
    expect(rule.size_step.kind).toBe('sqft');
  });

  it('resolves an empty resale page as noindex with the resale template', async () => {
    const { svc, query } = makeService([]);
    const seo = await svc.resolve('/apartments-for-resale-in-coimbatore', false);
    expect(seo.scope).toBe('listing');
    expect(seo.robots_index).toBe(false);
    expect(seo.redirect).toBeUndefined();
    expect(seo.variables.Transaction_Type).toBe('Resale');
    expect(seo.variables.Size).toBe('');
    expect(seo.meta_title).toBe('Apartments for Resale in Coimbatore | Majestan Realty');
    // An empty page gets no FAQs and never prints "0".
    expect(seo.faqs).toEqual([]);
    expect(seo.meta_description).not.toMatch(/\b0\b/);
    expect(query.mock.calls.some(([sql]) => String(sql).includes('FROM projects p'))).toBe(false);
  });

  it('renders the size label and indexes a resale page with stock', async () => {
    const { svc } = makeService([{ id: 1, price: 5000000, type: 'apartment', area_sqft: 1000 }]);
    const seo = await svc.resolve('/apartments-for-resale-in-saravanampatti-coimbatore', false);
    expect(seo.h1).toBe('Apartments for Resale in Saravanampatti, Coimbatore');
    expect(seo.robots_index).toBe(true);
    const sized = await svc.resolve('/2-bhk-apartments-for-resale-in-saravanampatti-coimbatore', false);
    expect(sized.variables.Size).toBe('2 BHK');
    expect(sized.h1).toBe('2 BHK Apartments for Resale in Saravanampatti, Coimbatore');
    // The mock's parent page lists the same single listing: a duplicate, so noindex.
    expect(sized.robots_index).toBe(false);
  });

  it('sets Size for buy BHK pages and leaves it empty otherwise', async () => {
    const { svc } = makeService([]);
    expect((await svc.resolve('/4-bhk-apartments-for-sale-in-coimbatore', false)).variables).toMatchObject({ Size: '4 BHK', Transaction_Type: 'Sale' });
    expect((await svc.resolve('/apartments-for-rent-in-coimbatore', false)).variables).toMatchObject({ Size: '', Transaction_Type: 'Rent' });
  });
});

describe('rent road and use hubs', () => {
  it('has no page for a road without rent listings', async () => {
    expect(await makeService().svc.inferRule('/commercial-spaces-for-rent-in-nowhere-road-coimbatore')).toBeNull();
  });
  it('infers a road hub', async () => {
    const rule: any = await makeService([{ id: 1 }]).svc.inferRule('/commercial-spaces-for-rent-in-avinashi-road-coimbatore');
    expect(rule).toMatchObject({
      transaction_intent: 'rent',
      property_type: 'commercial',
      sublocation_id: null,
      road_slug: 'avinashi-road',
      locality_name: 'Avinashi Road',
      minimum_active_listings: 3,
    });
  });
  it('infers use hubs city-wide and per locality', async () => {
    expect(await makeService().svc.inferRule('/office-spaces-for-rent-in-coimbatore')).toMatchObject({
      property_type: 'commercial',
      property_use: 'office',
    });
    expect(await makeService().svc.inferRule('/warehouses-for-rent-in-saravanampatti-coimbatore')).toMatchObject({
      property_type: null,
      property_use: 'warehouse',
      sublocation_id: 10,
    });
  });
  it('rejects roads and uses outside rent', async () => {
    const { svc } = makeService();
    expect(await svc.inferRule('/commercial-spaces-for-sale-in-avinashi-road-coimbatore')).toBeNull();
    expect(await svc.inferRule('/office-spaces-for-sale-in-coimbatore')).toBeNull();
    expect(await svc.inferRule('/2-bhk-office-spaces-for-rent-in-coimbatore')).toBeNull();
    expect(await svc.inferRule('/apartments-for-rent-in-nowhere-coimbatore')).toBeNull();
  });
  it('filters hub inventory by road and use', async () => {
    const { svc, query } = makeService();
    await (svc as any).matchingInventory({
      inventory_kind: 'property',
      transaction_intent: 'rent',
      city_name: 'Coimbatore',
      property_type: 'commercial',
      road_slug: 'mettupalayam-road',
      property_use: 'office',
    });
    const [sql, args] = query.mock.calls.at(-1)!;
    expect(sql).toContain("REPLACE(COALESCE(p.road_name,'')");
    expect(sql).toContain('REGEXP ?');
    expect(args).toEqual(expect.arrayContaining(['mettupalayam road', 'metupalayam road', 'office']));
  });
});

describe('rent hub titles', () => {
  it('names the use and the road', async () => {
    const query = jest.fn(async (sql: string, args: any[] = []) => {
      if (sql.includes('FROM cities')) return cities;
      if (sql.includes('FROM sublocations')) return [];
      if (sql.startsWith('SELECT 1 FROM properties p')) return [{ 1: 1 }];
      if (sql.includes('config_key=?') && args[0] === 'template:listing:commercial:rent')
        return [{ config_key: args[0], meta_title: '{Property_Type} for Rent in {Sub_Locality}, {City} | Majestan Realty', h1: '{Property_Type} for Rent in {Sub_Locality}, {City}' }];
      if (sql.includes('FROM properties p LEFT JOIN property_details d'))
        return [1, 2, 3].map((id) => ({ id, price: 30000, max_price: 30000, area_sqft: 1000, type: 'industrial' }));
      return [];
    });
    const svc = new SeoEngineService({ query } as any);
    const seo: any = await svc.resolve('/warehouses-for-rent-in-sathy-road-coimbatore');
    expect(seo.scope).toBe('listing');
    expect(seo.h1).toBe('Warehouses for Rent in Sathy Road, Coimbatore');
    expect(seo.robots_index).toBe(true);
    expect(seo.rule).toMatchObject({ road_slug: 'sathy-road', property_use: 'warehouse' });
  });
});
