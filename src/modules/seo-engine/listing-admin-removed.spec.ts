jest.mock('../storage/storage.service', () => ({ StorageService: class {} }));
import { BadRequestException } from '@nestjs/common';
import { SeoEngineService } from './seo-engine.service';

describe('listing pages are automatic', () => {
  const service = () => {
    const query = jest.fn(async () => []);
    const db: any = { query, transaction: (fn: any) => fn({ query }) };
    return new SeoEngineService(db);
  };

  it('listing_scope_save_rejected', async () => {
    const save = service().saveConfig(
      'listing:x',
      { public_path: '/apartments-for-sale-in-coimbatore', meta_title: 'x' },
      1,
    );
    await expect(save).rejects.toBeInstanceOf(BadRequestException);
    await expect(save).rejects.toThrow('Listing pages are automatic');
  });

  it('configs_listing_scope_rejected', async () => {
    await expect(service().configs('listing')).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('routing_ignores_listing_rows', async () => {
    const query = jest.fn(async () => []);
    await new SeoEngineService({ query } as any).routing();
    const sql = (query.mock.calls as any[])
      .map(([s]) => s)
      .find((s: string) => s.includes('FROM seo_configs c'));
    expect(sql).toContain("c.scope IN ('property','project')");
  });
});
