jest.mock('../storage/storage.service', () => ({ StorageService: class {} }));

import { BadRequestException } from '@nestjs/common';
import { SeoEngineService } from './seo-engine.service';

function serviceWith(organization: Record<string, unknown>) {
  const service = new SeoEngineService({} as any);
  jest
    .spyOn(service, 'technical' as any)
    .mockResolvedValue({ settings: { organization } } as never);
  return service;
}

describe('organization schema', () => {
  it('falls back to the footer profiles and the contact-page hours', async () => {
    const org: any = await serviceWith({ addressLocality: 'Coimbatore' }).organization();
    expect(org.sameAs).toContain('https://www.youtube.com/@MajestanRealty');
    expect(org.openingHours).toBe('Mo-Sa 09:00-18:00');
    expect(org.areaServed).toEqual([{ '@type': 'City', name: 'Coimbatore' }]);
  });

  it('serves every active city, the office city first', async () => {
    const service = new SeoEngineService({
      query: jest.fn(async () => [
        { city_name: 'Coimbatore' },
        { city_name: 'Chennai' },
        { city_name: 'Bangalore' },
      ]),
    } as any);
    jest
      .spyOn(service, 'technical' as any)
      .mockResolvedValue({ settings: { organization: { addressLocality: 'Coimbatore' } } } as never);
    const org: any = await service.organization();
    expect(org.areaServed.map((c: any) => c.name)).toEqual(['Coimbatore', 'Chennai', 'Bangalore']);
  });

  it('uses admin profiles, ignoring blank lines', async () => {
    const org: any = await serviceWith({
      sameAs: ['https://g.page/majestan', '  ', ''],
      latitude: '11.01',
      longitude: '76.96',
    }).organization();
    expect(org.sameAs).toEqual(['https://g.page/majestan']);
    expect(org.geo).toMatchObject({ latitude: '11.01', longitude: '76.96' });
  });
});

describe('organization settings validation', () => {
  const validate = (sameAs: unknown) =>
    (new SeoEngineService({} as any) as any).validateConfig({
      settings: { organization: { sameAs } },
    });
  it('accepts https links and blank lines', () => {
    expect(() => validate(['https://www.facebook.com/x', ''])).not.toThrow();
  });
  it('rejects anything else', () => {
    expect(() => validate(['facebook.com/x'])).toThrow(BadRequestException);
    expect(() => validate('https://x.com')).toThrow(BadRequestException);
  });
});
