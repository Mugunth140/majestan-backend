/**
 * A listing's or project's public URL is its SEO config's public_path when it
 * has one (the rent URL move of 2026-12-15 changed 1,186 listings; 413 of 417
 * live projects differ from canonical_slug), else its raw slug. Cards that link
 * the raw slug send crawlers through a 301, and old raw listing slugs often
 * carry owners' names.
 */
type Queryable = { query: (sql: string, params?: unknown[]) => Promise<any> };

type Scope = 'property' | 'project';

export async function publicSlugs(
  db: Queryable,
  scope: Scope,
  ids: number[],
): Promise<Map<number, string>> {
  const unique = [...new Set(ids.filter((id) => Number.isSafeInteger(id)))];
  if (!unique.length) return new Map();
  const column = scope === 'project' ? 'project_id' : 'property_id';
  const rows: { id: number; public_path: string }[] = await db.query(
    `SELECT ${column} AS id,public_path FROM seo_configs
      WHERE scope=? AND public_path IS NOT NULL AND public_path<>''
        AND ${column} IN (${unique.map(() => '?').join(',')})`,
    [scope, ...unique],
  );
  return new Map(
    rows.map((r) => [Number(r.id), r.public_path.replace(/^\/+/, '')]),
  );
}

export const propertyPublicSlugs = (db: Queryable, ids: number[]) =>
  publicSlugs(db, 'property', ids);
export const projectPublicSlugs = (db: Queryable, ids: number[]) =>
  publicSlugs(db, 'project', ids);

/** Sets `field` to each item's public slug, where its SEO config moved it. */
export async function applyPublicSlugs<
  T extends { id: number },
  K extends string,
>(db: Queryable, items: T[], field: K, scope: Scope = 'property'): Promise<T[]> {
  const slugs = await publicSlugs(
    db,
    scope,
    items.map((i) => Number(i.id)),
  );
  if (!slugs.size) return items;
  return items.map((item) => {
    const slug = slugs.get(Number(item.id));
    return slug ? { ...item, [field]: slug } : item;
  });
}
