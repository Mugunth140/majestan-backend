jest.mock('../storage/storage.service', () => ({ StorageService: class {} }));
import {
  displayName,
  renderTitleTemplate,
  pathValue,
  isInventorySlugPath,
  intentWhere,
  renderTemplate,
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
    // Mixed case: every word starts upper case.
    ['Thottipalayam pirivu', 'Thottipalayam Pirivu'],
    ['Saibaba colony', 'Saibaba Colony'],
    // Shouted names are title-cased; short single-word acronyms are kept.
    ['VELLAKINAR VILLAGE', 'Vellakinar Village'],
    ['GOBALAPURAM', 'Gobalapuram'],
    ['RACE COURSE', 'Race Course'],
    ['SIDCO', 'SIDCO'],
    ['OMR', 'OMR'],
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

describe('renderTitleTemplate', () => {
  const tpl = '{Project_Name} in {Sub_Locality}, {City} | {BHK} {Project_Type} for Sale from {Min_Price} | Majestan Realty';
  const vars = (over: Record<string, string> = {}) => ({
    Project_Name: 'Prestige White Meadows', Sub_Locality: 'Whitefield', City: 'Bangalore',
    BHK: '4, 5 BHK', Project_Type: 'Apartments', Min_Price: '₹7.91 Cr', ...over,
  });

  it('keeps_a_title_that_fits', () => {
    expect(renderTitleTemplate(tpl, vars({ Project_Name: 'Aura', BHK: '2 BHK', Sub_Locality: 'Hoodi' }), 200))
      .toBe('Aura in Hoodi, Bangalore | 2 BHK Apartments for Sale from ₹7.91 Cr | Majestan Realty');
  });

  it('shortens_a_long_title_step_by_step', () => {
    expect(renderTitleTemplate(tpl, vars())).toBe('Prestige White Meadows in Whitefield | 4, 5 BHK Apartments');
    expect(renderTitleTemplate(tpl, vars({ Project_Name: 'Sobha Dream' }))).toBe(
      'Sobha Dream in Whitefield | 4, 5 BHK Apartments from ₹7.91 Cr');
    expect(renderTitleTemplate(tpl, vars({ Project_Name: 'Aura' }), 80)).toBe(
      'Aura in Whitefield, Bangalore | 4, 5 BHK Apartments for Sale from ₹7.91 Cr');
  });

  it('drops_a_missing_price_and_a_repeated_city', () => {
    expect(renderTitleTemplate(tpl, vars({ Project_Name: 'Aura', Min_Price: '', Sub_Locality: 'Bangalore' }), 200))
      .toBe('Aura in Bangalore | 4, 5 BHK Apartments for Sale | Majestan Realty');
  });
});
