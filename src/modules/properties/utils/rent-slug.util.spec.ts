import {
  buildRentSlug,
  rentDisplayName,
  RENT_SLUG_MAX_LENGTH,
} from './rent-slug.util';

const base = { id: 2417, city: 'Coimbatore' };

describe('buildRentSlug', () => {
  it('builds the apartment pattern with building, locality, road, area and kept code', () => {
    expect(
      buildRentSlug({
        ...base,
        slug: 'mayflower-caladium-ap2417',
        propertyType: 'apartment',
        bedrooms: 5,
        areaSqft: '3153.00',
        areaUnit: 'Sq Ft',
        projectName: 'Mayflower Caladium',
        ownerName: 'Ravi',
        locality: 'Peelamedu',
        roadName: 'Avinashi Road',
      }),
    ).toBe(
      '5-bhk-apartment-for-rent-in-mayflower-caladium-peelamedu-avinashi-road-coimbatore-3153-sq-ft-ap2417',
    );
  });

  it('never puts the owner name in the URL', () => {
    const slug = buildRentSlug({
      ...base,
      id: 152,
      slug: 'kanagaraj-is152',
      propertyType: 'industrial',
      propertyUse: 'Warehouse',
      projectName: 'Kanagaraj',
      ownerName: 'Kanagaraj',
      areaSqft: 15000,
      locality: 'Arasur',
      roadName: 'avinashi road',
    });
    expect(slug).toBe(
      'warehouse-for-rent-in-arasur-avinashi-road-coimbatore-15000-sq-ft-is152',
    );
    expect(slug).not.toContain('kanagaraj');
  });

  it('ignores commercial project names that are not buildings', () => {
    expect(
      buildRentSlug({
        ...base,
        propertyType: 'commercial',
        propertyUse: 'office',
        projectName: 'Nithish',
        locality: 'Peelamedu',
      }),
    ).toBe('office-space-for-rent-in-peelamedu-coimbatore-cs2417');
    expect(
      buildRentSlug({
        ...base,
        propertyType: 'commercial',
        propertyUse: 'shop',
        projectName: 'Nillan Square',
        locality: 'Peelamedu',
      }),
    ).toBe('shop-for-rent-in-nillan-square-peelamedu-coimbatore-cs2417');
  });

  it('drops a building name that repeats the owner name', () => {
    const slug = buildRentSlug({
      ...base,
      propertyType: 'commercial',
      propertyUse: 'office',
      projectName: 'Selvakumar Complex',
      ownerName: 'R. Selvakumar',
      locality: 'Gandhipuram',
    });
    expect(slug).toBe('office-space-for-rent-in-gandhipuram-coimbatore-cs2417');
  });

  it.each([
    ['office', 'office-space'],
    ['Shop', 'shop'],
    ['showrooms', 'showroom'],
    ['warehouse', 'warehouse'],
    ['salons/gym/hotels', 'commercial-space'],
    [null, 'commercial-space'],
  ])('maps commercial use %s to %s', (use, word) => {
    expect(
      buildRentSlug({
        ...base,
        propertyType: 'commercial',
        propertyUse: use,
        locality: 'Peelamedu',
      }),
    ).toMatch(new RegExp(`^${word}-for-rent-in-peelamedu-`));
  });

  it('uses BHK only for homes, hyphenated', () => {
    expect(
      buildRentSlug({
        ...base,
        propertyType: 'portion',
        bedrooms: 2,
        locality: 'Nehru Nagar West',
      }),
    ).toMatch(
      /^2-bhk-individual-portion-for-rent-in-nehru-nagar-west-coimbatore-pn2417$/,
    );
    expect(
      buildRentSlug({
        ...base,
        propertyType: 'commercial',
        bedrooms: 2,
        locality: 'X',
      }),
    ).not.toContain('bhk');
  });

  it('normalises misspelt roads and ignores junk road values', () => {
    expect(
      buildRentSlug({
        ...base,
        propertyType: 'villa',
        locality: 'Saibaba Colony',
        roadName: 'metupalayam road',
      }),
    ).toContain('-saibaba-colony-mettupalayam-road-coimbatore-');
    expect(
      buildRentSlug({
        ...base,
        propertyType: 'villa',
        locality: 'Saibaba Colony',
        roadName: 'ante',
      }),
    ).toBe('villa-for-rent-in-saibaba-colony-coimbatore-v2417');
  });

  it('does not repeat a road already named by the locality', () => {
    expect(
      buildRentSlug({
        ...base,
        propertyType: 'shop',
        locality: 'Avinashi Road',
        roadName: 'Avinashi Road',
      }),
    ).not.toContain('avinashi-road-avinashi-road');
  });

  it('skips area in non-sqft units', () => {
    expect(
      buildRentSlug({
        ...base,
        propertyType: 'farm_house',
        areaSqft: 2,
        areaUnit: 'Acres',
        locality: 'Thondamuthur',
      }),
    ).not.toContain('sq-ft');
  });

  it('stays within the length cap by dropping road, then building', () => {
    const slug = buildRentSlug({
      ...base,
      slug: 'x-ap2602',
      propertyType: 'apartment',
      bedrooms: 2,
      areaSqft: 958,
      projectName: 'Vruksha Properties Premium Residency Towers',
      locality: 'Nehru Nagar West Saravanampatti',
      roadName: 'Mettupalayam Road',
    });
    expect(slug.length).toBeLessThanOrEqual(RENT_SLUG_MAX_LENGTH);
    expect(slug).toMatch(/^2-bhk-apartment-for-rent-in-.*-958-sq-ft-ap2602$/);
    expect(slug).not.toContain('mettupalayam');
  });
});

describe('rentDisplayName', () => {
  it('names owner-titled listings by what they are', () => {
    expect(
      rentDisplayName({
        ...base,
        propertyType: 'industrial',
        propertyUse: 'warehouse',
        title: 'Kanagaraj',
        ownerName: 'Kanagaraj',
        areaSqft: 15000,
      }),
    ).toBe('15,000 Sq.Ft Warehouse');
    expect(
      rentDisplayName({
        ...base,
        propertyType: 'commercial',
        propertyUse: 'office',
        title: 'VIGNESH',
        projectName: 'VIGNESH',
        ownerName: 'VIGNESH',
      }),
    ).toBe('Office Space');
    expect(
      rentDisplayName({
        ...base,
        propertyType: 'individual_portion',
        title: 'Jhansi House',
        projectName: 'Jhansi House',
        ownerName: 'Jhansi Owner',
        bedrooms: 4,
        areaSqft: 1400,
      }),
    ).toBe('4 BHK Independent House (1,400 Sq.Ft)');
  });

  it('keeps building names for flats and villas', () => {
    expect(
      rentDisplayName({
        ...base,
        propertyType: 'apartment',
        title: 'Mayflower caladium',
        projectName: 'Mayflower Caladium',
        ownerName: 'Ravi',
      }),
    ).toBe('Mayflower Caladium');
    expect(
      rentDisplayName({
        ...base,
        propertyType: 'apartment',
        title: 'Asha Apartment',
        ownerName: 'Meena',
      }),
    ).toBe('Asha Apartment');
  });
});
