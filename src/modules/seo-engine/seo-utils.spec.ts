jest.mock('../storage/storage.service', () => ({ StorageService: class {} }));
import {
  displayName,
  pathValue,
  isInventorySlugPath,
  intentWhere,
  renderTemplate,
  filterKey,
  priceLabel,
  TYPE_SLUGS,
  TYPE_LABELS,
  SINGULAR_TYPES,
  urlOnlyConfig,
} from './seo-utils';
import { SeoEngineService } from './seo-engine.service';

describe('SEO routing and intent boundaries', () => {
  it('formats project minimum prices in Indian units', () => {
    expect(priceLabel(13000000)).toBe('₹1.3 Cr');
    expect(priceLabel(4500000)).toBe('₹45 Lakh');
    expect(priceLabel(15000)).toBe('₹15,000');
    expect(priceLabel(null)).toBe('Price on request');
  });
  it('maps Sale to all Sell inventory and Rent to Rent inventory', () => {
    expect(intentWhere('buy')).toBe("p.listing_type='Sell'");
    expect(intentWhere('rent')).toBe("p.listing_type='Rent'");
  });
  it.each([
    '//example.com',
    '/admin/users',
    '/api/v1/auth',
    '/x/../y',
    '/x%2fy',
    '/x\\y',
    'https://example.com',
    '/x?query=1',
  ])('rejects unsafe public path %s', (path) =>
    expect(() => pathValue(path)).toThrow(),
  );
  it('only accepts URL-safe single-segment inventory paths', () => {
    expect(isInventorySlugPath('/pandk-heritage-farms-fl028')).toBe(true);
    expect(isInventorySlugPath('/p&k-heritage-farms-fl028')).toBe(false);
    expect(isInventorySlugPath("/sree-daksha's-praktva-v082")).toBe(false);
    expect(isInventorySlugPath('/Upper-ap1')).toBe(false);
    expect(isInventorySlugPath('/property/old-path')).toBe(false);
    expect(isInventorySlugPath('/double--hyphen')).toBe(false);
  });
  it('accepts indexed ASCII paths up to 512 characters', () => {
    expect(pathValue('/' + 'a'.repeat(511))).toHaveLength(512);
    expect(() => pathValue('/' + 'a'.repeat(512))).toThrow();
    expect(pathValue('/projects/coimbatore/saravanampatti/test/')).toBe(
      '/projects/coimbatore/saravanampatti/test',
    );
  });
  it('does not collide city-wide rules through SQL NULL uniqueness', () => {
    expect(
      filterKey({
        inventory_kind: 'property',
        transaction_intent: 'buy',
        city_id: 2,
      }),
    ).toBe('property:buy:all:2:0:0');
    expect(
      filterKey({
        inventory_kind: 'property',
        transaction_intent: 'rent',
        city_id: 2,
      }),
    ).not.toBe(
      filterKey({
        inventory_kind: 'property',
        transaction_intent: 'buy',
        city_id: 2,
      }),
    );
  });
  it('renders known variables with safe unknown fallbacks', () =>
    expect(
      renderTemplate('{BHK} {Property_Type} in {Location}', {
        Property_Type: 'Apartment',
        Location: 'Coimbatore',
      }),
    ).toBe('Apartment in Coimbatore'));
});

describe('displayName', () => {
  it.each([
    ['peelamedu', 'Peelamedu'],
    ['sai baba colony', 'Sai Baba Colony'],
    ['r.s. puram', 'R.S. Puram'],
    ['RS Puram', 'RS Puram'],
    ['Saravanampatti', 'Saravanampatti'],
    ['', ''],
  ])('%s -> %s', (name, shown) => {
    expect(displayName(name)).toBe(shown);
  });
});

describe('farm house type', () => {
  it('has slug and labels', () => {
    expect(TYPE_SLUGS.farm_house).toBe('farm-houses');
    expect(TYPE_LABELS.farm_house).toBe('Farm Houses');
    expect(SINGULAR_TYPES.farm_house).toBe('Farm House');
  });

  it('infers the farm_house rule from its listing path', async () => {
    const query = jest.fn(async () => [{ id: 1, city_name: 'Coimbatore' }]);
    const svc = new SeoEngineService({ query } as any);
    const rule = await svc.inferRule('/farm-houses-for-sale-in-coimbatore');
    expect(rule?.property_type).toBe('farm_house');
  });
});

describe('urlOnlyConfig', () => {
  it('keeps the public URL and drops hand-written SEO', () => {
    const config = {
      id: 7,
      config_key: 'property:12',
      scope: 'property',
      property_id: 12,
      public_path: '/2-bhk-apartment-for-rent-in-peelamedu-coimbatore-abc',
      meta_title: 'Owner name flat',
      meta_description: 'x',
      h1: 'Owner name',
      canonical_type: 'custom',
      canonical_url: 'https://example.com',
      robots_index: 1,
      robots_follow: 1,
      faqs: [{ question: 'q', answer: 'a' }],
      highlights: ['h'],
      section_seo: { photos: { meta_title: 't' } },
      settings: {
        auto_redirect: false,
        intro_content: 'i',
        nearby_landmarks: [],
      },
    };
    const out = urlOnlyConfig(config);
    expect(out.public_path).toBe(config.public_path);
    expect(out.meta_title).toBeUndefined();
    expect(out.h1).toBeUndefined();
    expect(out.canonical_type).toBeUndefined();
    expect(out.faqs).toEqual([]);
    expect(out.section_seo).toEqual({});
    expect(out.settings).toEqual({ auto_redirect: false });
    expect(urlOnlyConfig(null)).toBeNull();
  });
});
