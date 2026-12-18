import { applyPublicSlugs, propertyPublicSlugs } from './public-slug.util';

const db = (rows: any[]) => ({ query: jest.fn(async () => rows) });

describe('propertyPublicSlugs', () => {
  it('skips the query for no ids', async () => {
    const d = db([]);
    expect((await propertyPublicSlugs(d, [])).size).toBe(0);
    expect(d.query).not.toHaveBeenCalled();
  });

  it('maps each property to its public path without the slash', async () => {
    const d = db([{ id: 642, public_path: '/industrial-shed-for-rent-in-vellanaipatti-coimbatore-is642' }]);
    const slugs = await propertyPublicSlugs(d, [642, 642, 7]);
    expect(slugs.get(642)).toBe('industrial-shed-for-rent-in-vellanaipatti-coimbatore-is642');
    expect((d.query.mock.calls[0] as unknown[])[1]).toEqual(['property', 642, 7]);
  });
});

describe('applyPublicSlugs', () => {
  it('replaces moved listings and keeps the rest', async () => {
    const d = db([{ id: 1, public_path: '/new-path-ap1' }]);
    const items = await applyPublicSlugs(
      d,
      [
        { id: 1, canonicalSlug: 'owner-name-ap1' },
        { id: 2, canonicalSlug: 'flat-ap2' },
      ],
      'canonicalSlug',
    );
    expect(items.map((i) => i.canonicalSlug)).toEqual(['new-path-ap1', 'flat-ap2']);
  });
});
