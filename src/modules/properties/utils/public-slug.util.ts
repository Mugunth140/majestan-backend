/**
 * A listing's public URL is its SEO config's public_path when it has one (the
 * rent URL move of 2026-12-15 changed 1,186 of them), else its raw slug. Cards
 * that link the raw slug send crawlers through a 301, and old raw slugs often
 * carry owners' names.
 */
type Queryable = { query: (sql: string, params?: unknown[]) => Promise<any> };

export async function propertyPublicSlugs(
  db: Queryable,
  ids: number[],
): Promise<Map<number, string>> {
  const unique = [...new Set(ids.filter((id) => Number.isSafeInteger(id)))];
  if (!unique.length) return new Map();
  const rows: { property_id: number; public_path: string }[] = await db.query(
    `SELECT property_id,public_path FROM seo_configs
      WHERE scope='property' AND public_path IS NOT NULL AND public_path<>''
        AND property_id IN (${unique.map(() => '?').join(',')})`,
    unique,
  );
  return new Map(
    rows.map((r) => [Number(r.property_id), r.public_path.replace(/^\/+/, '')]),
  );
}

/** Sets `field` to each item's public slug, where its SEO config moved it. */
export async function applyPublicSlugs<
  T extends { id: number },
  K extends string,
>(db: Queryable, items: T[], field: K): Promise<T[]> {
  const slugs = await propertyPublicSlugs(
    db,
    items.map((i) => Number(i.id)),
  );
  if (!slugs.size) return items;
  return items.map((item) => {
    const slug = slugs.get(Number(item.id));
    return slug ? { ...item, [field]: slug } : item;
  });
}
