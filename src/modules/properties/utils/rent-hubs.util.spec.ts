import {
  canonicalRoadName,
  rentHubCounts,
  rentUseHub,
  roadFromSlug,
  roadSlugOf,
  roadVariants,
} from './rent-hubs.util';

describe('rent hub roads', () => {
  it('normalises CRM road zones', () => {
    expect(canonicalRoadName('  Avinashi   Road ')).toBe('avinashi road');
    expect(canonicalRoadName('metupalayam road')).toBe('mettupalayam road');
    expect(canonicalRoadName('ante')).toBe('');
    expect(roadSlugOf('L&T Byepass Road')).toBe('l-and-t-bypass-road');
  });
  it('reads a road from a URL location part', () => {
    expect(roadFromSlug('avinashi-road')).toEqual({
      slug: 'avinashi-road',
      label: 'Avinashi Road',
    });
    expect(roadFromSlug('l-and-t-bypass-road')?.label).toBe('L&T Bypass Road');
    expect(roadFromSlug('peelamedu')).toBeNull();
    expect(roadFromSlug('Avinashi Road')).toBeNull();
  });
  it('lists the stored names of a road, misspellings included', () => {
    expect(roadVariants('mettupalayam-road').sort()).toEqual([
      'mettupalayam road',
      'metupalayam road',
    ]);
    expect(roadVariants('sathy-road')).toEqual(['sathy road']);
  });
});

describe('rent use hubs', () => {
  const matches = (key: string, use: string) =>
    new RegExp(rentUseHub(key)!.pattern).test(use.toLowerCase());
  it('matches free-text CRM uses', () => {
    expect(matches('office', 'Office ,shop')).toBe(true);
    expect(matches('shop', 'Office ,shop')).toBe(true);
    expect(matches('shop', 'Workshop')).toBe(false);
    expect(matches('showroom', 'SHOWROOMS')).toBe(true);
    expect(matches('warehouse', 'WARE HOUSE , CNC')).toBe(true);
    expect(matches('warehouse', 'Godown')).toBe(true);
    expect(rentUseHub('office-spaces')?.use).toBe('office');
    expect(rentUseHub('flats')).toBeNull();
  });
});

describe('rentHubCounts', () => {
  it('counts road and use hubs per listing', () => {
    const row = (over: any) => ({
      city: 'coimbatore',
      typeSlug: 'commercial-spaces',
      propertyType: 'commercial',
      roadName: 'Avinashi Road',
      propertyUse: 'Office',
      localities: ['peelamedu'],
      ...over,
    });
    const counts = Object.fromEntries(
      rentHubCounts([
        row({}),
        row({ roadName: 'avinashi road ' }),
        row({
          propertyType: 'industrial',
          typeSlug: 'industrial-spaces',
          propertyUse: 'WAREHOUSE',
          roadName: 'ante',
        }),
      ]).map((c) => [c.path, c.total]),
    );
    expect(
      counts['/commercial-spaces-for-rent-in-avinashi-road-coimbatore'],
    ).toBe(2);
    expect(counts['/properties-for-rent-in-avinashi-road-coimbatore']).toBe(2);
    expect(counts['/office-spaces-for-rent-in-coimbatore']).toBe(2);
    expect(counts['/office-spaces-for-rent-in-avinashi-road-coimbatore']).toBe(
      2,
    );
    expect(counts['/office-spaces-for-rent-in-peelamedu-coimbatore']).toBe(2);
    expect(counts['/warehouses-for-rent-in-coimbatore']).toBe(1);
    expect(counts['/warehouses-for-rent-in-peelamedu-coimbatore']).toBe(1);
    expect(Object.keys(counts).some((p) => p.includes('ante'))).toBe(false);
  });
});
