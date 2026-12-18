jest.mock('../storage/storage.service', () => ({ StorageService: class {} }));
import { SeoEngineService } from './seo-engine.service';
import { PublicSeoEngineController } from './seo-engine.controller';

// Rows of the grouped resale query: locality level and city level, one row per size bucket.
// 2 resale 2-BHK apartments in Saravanampatti, 1 farmland of 1.5 acres in Thondamuthur,
// 1 apartment with no bedrooms recorded (counts for the type, no step), 0 plots.
const RESALE_ROWS = [
  { city: 'Coimbatore', property_type: 'apartment', locality_name: 'Saravanampatti', resale_step: '2-bhk', total: 2 },
  { city: 'Coimbatore', property_type: 'apartment', locality_name: null, resale_step: '2-bhk', total: 2 },
  { city: 'Coimbatore', property_type: 'apartment', locality_name: null, resale_step: null, total: 1 },
  { city: 'Coimbatore', property_type: 'farmland', locality_name: 'Thondamuthur', resale_step: '1-acre-to-2-acres', total: 1 },
  { city: 'Coimbatore', property_type: 'farmland', locality_name: null, resale_step: '1-acre-to-2-acres', total: 1 },
];

const service = () => {
  const query = jest.fn(async (sql: string) => (sql.includes('resale_step') ? RESALE_ROWS : []));
  return { svc: new SeoEngineService({ query } as any), query };
};

describe('resale combinations', () => {
  it('puts resale pages with stock in the localities sitemap', async () => {
    const { svc } = service();
    const paths = (await svc.sitemapEntries('localities')).map((e: any) => e.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        '/apartments-for-resale-in-coimbatore',
        '/2-bhk-apartments-for-resale-in-coimbatore',
        '/properties-for-resale-in-coimbatore',
      ]),
    );
    // A size page listing exactly what its parent lists is noindex: not submitted.
    expect(paths).not.toContain('/2-bhk-apartments-for-resale-in-saravanampatti-coimbatore');
    expect(paths).not.toContain('/1-acre-to-2-acres-farmlands-for-resale-in-thondamuthur-coimbatore');
    expect(paths.filter((p: string) => p.startsWith('/plots-for-resale-'))).toEqual([]);
    expect(paths.filter((p: string) => p === '/apartments-for-resale-in-coimbatore')).toHaveLength(1);
  });

  it('counts every resale listing of a type, sized or not', async () => {
    const combos = await service().svc.resaleCombinations();
    const total = (path: string) => combos.find((c) => c.path === path)?.total;
    expect(total('/apartments-for-resale-in-coimbatore')).toBe(3);
    expect(total('/2-bhk-apartments-for-resale-in-coimbatore')).toBe(2);
    expect(total('/properties-for-resale-in-coimbatore')).toBe(4);
    expect(total('/properties-for-resale-in-saravanampatti-coimbatore')).toBe(2);
    expect(combos.find((c) => c.path === '/2-bhk-apartments-for-resale-in-saravanampatti-coimbatore')).toEqual({
      path: '/2-bhk-apartments-for-resale-in-saravanampatti-coimbatore',
      type: 'apartment',
      city: 'Coimbatore',
      locality: 'Saravanampatti',
      step: '2-bhk',
      total: 2,
    });
  });

  it('buckets sizes with the shared resale area expression in one grouped query', async () => {
    const { svc, query } = service();
    await svc.resaleCombinations();
    const calls = query.mock.calls.filter(([sql]) => sql.includes('resale_step'));
    expect(calls).toHaveLength(1);
    const [sql, params] = calls[0] as any[];
    expect(sql).toContain("LIKE 'resale%'");
    expect(sql).toContain("p.listing_type='Sell'");
    expect(sql).toContain('GROUP BY');
    expect(sql).toContain("THEN '4-bhk'");
    expect(sql).toContain('d.bedrooms >= ?');
    expect(sql).toContain("LOWER(d.area_unit) LIKE '%acre%'");
    expect(params).toEqual(expect.arrayContaining([43560, 87120, 1306.8, 1000]));
  });

  it('runs the resale aggregate once per minute, across links and sitemap', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-14T00:00:00Z') });
    try {
      const { svc, query } = service();
      const runs = () => query.mock.calls.filter(([sql]) => sql.includes('resale_step')).length;
      await svc.resaleLinks({ type: 'apartment', city: 'coimbatore' });
      await svc.resaleLinks({ type: 'farmland', city: 'coimbatore' });
      await svc.resaleCombinations();
      expect(runs()).toBe(1);
      jest.advanceTimersByTime(61_000);
      await svc.resaleCombinations();
      expect(runs()).toBe(2);
      await svc.removeRedirect(1);
      await svc.resaleCombinations();
      expect(runs()).toBe(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('lists size steps and localities with stock for a resale page', async () => {
    const links = await service().svc.resaleLinks({ type: 'apartment', city: 'coimbatore' });
    expect(links).toEqual({
      total: 3,
      steps: [{ key: '2-bhk', label: '2 BHK', path: '/2-bhk-apartments-for-resale-in-coimbatore', total: 2 }],
      localities: [{ name: 'Saravanampatti', path: '/apartments-for-resale-in-saravanampatti-coimbatore', total: 2 }],
    });
  });

  it('gives all-type totals for an empty type', async () => {
    const links = await service().svc.resaleLinks({ type: '', city: 'coimbatore' });
    expect(links.total).toBe(4);
    expect(links.steps).toEqual([]);
    expect(links.localities.map((l) => l.path)).toEqual([
      '/properties-for-resale-in-saravanampatti-coimbatore',
      '/properties-for-resale-in-thondamuthur-coimbatore',
    ]);
  });

  it('scopes to a locality and leaves it out of the locality links', async () => {
    const links = await service().svc.resaleLinks({ type: 'apartment', city: ' Coimbatore ', locality: 'saravanampatti' });
    expect(links.total).toBe(2);
    expect(links.steps.map((s) => s.path)).toEqual(['/2-bhk-apartments-for-resale-in-saravanampatti-coimbatore']);
    expect(links.localities).toEqual([]);
  });

  it('returns zero totals for an unknown city or type', async () => {
    const empty = { total: 0, steps: [], localities: [] };
    expect(await service().svc.resaleLinks({ type: 'apartment', city: 'atlantis' })).toEqual(empty);
    expect(await service().svc.resaleLinks({ type: 'coworking', city: 'coimbatore' })).toEqual(empty);
    expect(await service().svc.resaleLinks({ type: 'plot', city: 'coimbatore' })).toEqual(empty);
  });
});

describe('GET /seo-engine/resale-links', () => {
  it('trims params and treats a missing type as all types', async () => {
    const seo = { resaleLinks: jest.fn(async () => ({ total: 0, steps: [], localities: [] })) };
    const controller = new PublicSeoEngineController(seo as any);
    await controller.resaleLinks(undefined, ' coimbatore ', undefined);
    expect(seo.resaleLinks).toHaveBeenCalledWith({ type: '', city: 'coimbatore', locality: undefined });
    await controller.resaleLinks(' apartment ', 'coimbatore', ' rs-puram ');
    expect(seo.resaleLinks).toHaveBeenLastCalledWith({ type: 'apartment', city: 'coimbatore', locality: 'rs-puram' });
  });
});
