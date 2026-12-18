import { MigrationInterface, QueryRunner } from 'typeorm';

const REASON = 'programmatic-listing-seo';

/**
 * Listing pages take all their SEO from code (listing-copy.ts). The hand-made
 * listing rule tables go (both empty on prod, checked before dropping) and the
 * template:listing:* rows are kept as version snapshots, then deleted.
 */
export class ProgrammaticListingSeo1787400000000 implements MigrationInterface {
  name = 'ProgrammaticListingSeo1787400000000';

  public async up(q: QueryRunner): Promise<void> {
    for (const table of ['seo_listing_pages', 'listing_page_seo'])
      if (await q.hasTable(table)) {
        const [row] = await q.query(`SELECT COUNT(*) AS n FROM ${table}`);
        if (Number(row?.n) > 0)
          throw new Error(
            `${table} is not empty: move or back up its rows first`,
          );
      }
    const templates = await q.query(
      "SELECT * FROM seo_configs WHERE config_key LIKE 'template:listing:%'",
    );
    for (const config of templates)
      await q.query(
        'INSERT INTO seo_config_versions (config_key,revision,snapshot,actor_id) VALUES (?,?,?,NULL)',
        [
          config.config_key,
          config.revision,
          JSON.stringify({ reason: REASON, config }),
        ],
      );
    await q.query(
      "DELETE FROM seo_configs WHERE config_key LIKE 'template:listing:%'",
    );
    await q.query('DROP TABLE IF EXISTS seo_listing_pages');
    await q.query('DROP TABLE IF EXISTS listing_page_seo');
  }

  public async down(q: QueryRunner): Promise<void> {
    // Final shapes after 1756540000000, 1784600000000, 1784700000000 and 1784800000000.
    await q.query(`CREATE TABLE IF NOT EXISTS listing_page_seo (
      id int unsigned NOT NULL AUTO_INCREMENT,
      page_key varchar(512) NOT NULL,
      meta_title varchar(255) NULL,
      meta_description varchar(320) NULL,
      h1 varchar(255) NULL,
      og_title varchar(255) NULL,
      og_description varchar(320) NULL,
      og_image_url varchar(1024) NULL,
      robots_index tinyint NOT NULL DEFAULT 1,
      robots_follow tinyint NOT NULL DEFAULT 1,
      custom_content text NULL,
      created_at timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      updated_at timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
      PRIMARY KEY (id),
      UNIQUE KEY idx_listing_page_seo_page_key (page_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await q.query(`CREATE TABLE IF NOT EXISTS seo_listing_pages (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      seo_config_id INT UNSIGNED NOT NULL,
      transaction_intent ENUM('buy','rent') NOT NULL DEFAULT 'buy',
      inventory_kind ENUM('property','project') NOT NULL DEFAULT 'property',
      property_type VARCHAR(32) NULL, project_type VARCHAR(32) NULL,
      city_id INT UNSIGNED NOT NULL, sublocation_id INT UNSIGNED NULL,
      bedrooms TINYINT UNSIGNED NULL,
      filter_key VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      intro_content TEXT NULL, bottom_content LONGTEXT NULL, faqs JSON NULL,
      auto_stats_faqs BOOLEAN NOT NULL DEFAULT TRUE,
      thin_content_guard_enabled BOOLEAN NOT NULL DEFAULT TRUE,
      minimum_active_listings INT UNSIGNED NOT NULL DEFAULT 2,
      pinned_indexable BOOLEAN NOT NULL DEFAULT FALSE,
      show_live_market_snapshot BOOLEAN NOT NULL DEFAULT TRUE,
      created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
      updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
      UNIQUE KEY uq_seo_listing_config (seo_config_id), UNIQUE KEY uq_seo_listing_filter (filter_key),
      CONSTRAINT fk_listing_config FOREIGN KEY (seo_config_id) REFERENCES seo_configs(id) ON DELETE CASCADE,
      CONSTRAINT fk_listing_city FOREIGN KEY (city_id) REFERENCES cities(id) ON DELETE RESTRICT,
      CONSTRAINT fk_listing_locality FOREIGN KEY (sublocation_id) REFERENCES sublocations(id) ON DELETE RESTRICT,
      CONSTRAINT chk_listing_inventory CHECK (inventory_kind IN ('property','project'))
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    const rows = await q.query(
      `SELECT config_key,snapshot FROM seo_config_versions
       WHERE config_key LIKE 'template:listing:%' AND JSON_UNQUOTE(JSON_EXTRACT(snapshot,'$.reason'))=?
       ORDER BY id DESC`,
      [REASON],
    );
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.config_key)) continue;
      seen.add(row.config_key);
      const snapshot =
        typeof row.snapshot === 'string'
          ? JSON.parse(row.snapshot)
          : row.snapshot;
      // Timestamps take their defaults; JSON columns go back as JSON text.
      const config = Object.fromEntries(
        Object.entries(snapshot.config).filter(
          ([key]) => !['created_at', 'updated_at'].includes(key),
        ),
      );
      const columns = Object.keys(config);
      await q.query(
        `INSERT IGNORE INTO seo_configs (${columns.map((c) => `\`${c}\``).join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
        columns.map((c) => {
          const value = config[c];
          return value !== null && typeof value === 'object'
            ? JSON.stringify(value)
            : value;
        }),
      );
    }
  }
}
