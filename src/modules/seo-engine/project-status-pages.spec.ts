jest.mock('../storage/storage.service', () => ({ StorageService: class {} }));
import { SeoEngineService } from './seo-engine.service';
import { projectStatusCopy } from './project-status-copy';

const project = (over: any = {}) => ({
  id: Math.random(),
  city: 'Chennai',
  sublocation: 'Sholinganallur',
  status: 'new_launch',
  type: 'apartment',
  builder: 'Casagrand',
  updated_at: new Date('2026-12-01'),
  lo: 6000000,
  hi: 12000000,
  ...over,
});

function service(rows: any[]) {
  const query = jest.fn(async (sql: string) => {
    if (sql.includes('FROM seo_redirects')) return [];
    if (sql.includes('p.possession_status AS status')) return rows;
    return [];
  });
  return new SeoEngineService({ query } as any);
}

describe('project status pages', () => {
  const five = Array.from({ length: 5 }, () => project());

  it('locality_page_needs_five_projects', async () => {
    const pages = await service([...five, project({ sublocation: 'Navalur' })]).projectStatusPages();
    expect([...pages.keys()].sort()).toEqual([
      '/new-launch-projects-in-chennai',
      '/new-launch-projects-in-sholinganallur-chennai',
    ]);
    const four = await service(five.slice(1)).projectStatusPages();
    expect([...four.keys()]).toEqual(['/new-launch-projects-in-chennai']);
  });

  it('resolves_a_page_and_404s_the_rest', async () => {
    const svc = service([...five, project({ status: 'ready_to_move', sublocation: 'Navalur, Chennai' })]);
    const seo = await svc.resolve('/new-launch-projects-in-sholinganallur-chennai');
    expect(seo.scope).toBe('project_status');
    expect(seo.h1).toBe('New Launch Projects in Sholinganallur, Chennai');
    expect(seo.robots_index).toBe(true);
    expect(seo.project_status).toMatchObject({ status: 'new_launch', locality: 'Sholinganallur', total: 5 });
    // One ready-to-move project: a city page, but not indexed.
    const ready = await svc.resolve('/ready-to-move-projects-in-chennai');
    expect(ready.robots_index).toBe(false);
    await expect(svc.resolve('/ready-to-move-projects-in-navalur-chennai')).rejects.toThrow();
    await expect(svc.resolve('/under-construction-projects-in-chennai')).rejects.toThrow();
  });

  it('links_other_stages_and_localities', async () => {
    const svc = service([...five, project({ status: 'ready_to_move' })]);
    const city = await svc.resolve('/new-launch-projects-in-chennai');
    const links = city.related.flatMap((g: any) => g.links.map((l: any) => l.href));
    expect(links).toEqual(expect.arrayContaining([
      '/ready-to-move-projects-in-chennai',
      '/new-projects-in-chennai',
      '/new-launch-projects-in-sholinganallur-chennai',
    ]));
  });

  it('sitemap_lists_indexable_status_pages', async () => {
    const svc = service([...five, project({ status: 'ready_to_move' })]);
    jest.spyOn(svc as any, 'resaleCombinations').mockResolvedValue([]);
    jest.spyOn(svc, 'rentHubPaths').mockResolvedValue([]);
    const entries = await (svc as any).sitemapEntries('localities');
    const xml = JSON.stringify(entries);
    expect(xml).toContain('/new-launch-projects-in-sholinganallur-chennai');
    expect(xml).toContain('/new-launch-projects-in-chennai');
    expect(xml).not.toContain('/ready-to-move-projects-in-chennai');
  });
});

describe('projectStatusCopy', () => {
  it('writes_title_intro_and_faqs_from_facts', () => {
    const copy = projectStatusCopy({
      status: 'ready_to_move', city: 'Bangalore', locality: '', total: 31, builders: 12,
      minPrice: 4500000, maxPrice: 79100000, types: [['Apartments', 25], ['Villas', 6]],
      topLocalities: [['Whitefield', 6], ['Yelahanka', 4]],
    });
    expect(copy.meta_title).toBe('Ready to Move Projects in Bangalore | Majestan Realty');
    expect(copy.intro).toContain('31 ready to move projects in Bangalore by 12 builders');
    expect(copy.intro).toContain('Whitefield (6) and Yelahanka (4)');
    expect(copy.meta_description.length).toBeLessThanOrEqual(160);
    expect(copy.faqs.map((f) => f.question)).toContain('Which localities in Bangalore have the most ready to move projects?');
  });
});
