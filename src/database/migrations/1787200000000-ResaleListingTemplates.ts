import { MigrationInterface, QueryRunner } from 'typeorm';

const RESALE_TYPES = [
  'properties',
  'apartment',
  'villa',
  'individual_portion',
  'portion',
  'farm_house',
  'farmland',
  'plot',
  'commercial',
  'industrial',
];
const SALE_RENT_TYPES = ['portion', 'farm_house'];

// down() removes only the resale keys: the :buy and :rent rows may predate this
// migration (INSERT IGNORE) and carry admin edits.
const resaleKeys = (): string[] =>
  RESALE_TYPES.map((t) => `template:listing:${t}:resale`);

export class ResaleListingTemplates1787200000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    for (const type of RESALE_TYPES) {
      await q.query(
        `INSERT INTO seo_configs (config_key,scope,meta_title,meta_description,h1,settings)
        VALUES (?,'template',?,?,?,?)
        ON DUPLICATE KEY UPDATE meta_title=VALUES(meta_title),meta_description=VALUES(meta_description),h1=VALUES(h1),settings=VALUES(settings)`,
        [
          `template:listing:${type}:resale`,
          '{Size} {Property_Type} for Resale in {Sub_Locality}, {City} | Majestan Realty',
          'Explore {Size} {Property_Type} for resale in {Sub_Locality}, {City}. Compare second-hand listings and prices with Majestan Realty.',
          '{Size} {Property_Type} for Resale in {Sub_Locality}, {City}',
          JSON.stringify({
            scope: 'listing',
            property_type: type === 'properties' ? null : type,
            intent: 'resale',
          }),
        ],
      );
    }
    // Sale and rent templates for the new types, worded as the sibling types'
    // rows in SeoSaleRentTemplates1784700000000; IGNORE keeps any admin-edited rows.
    for (const type of SALE_RENT_TYPES) {
      for (const intent of ['buy', 'rent']) {
        const transaction = intent === 'buy' ? 'Sale' : 'Rent';
        await q.query(
          `INSERT IGNORE INTO seo_configs (config_key,scope,meta_title,meta_description,h1,settings)
          VALUES (?,'template',?,?,?,?)`,
          [
            `template:listing:${type}:${intent}`,
            `{Property_Type} for ${transaction} in {Sub_Locality}, {City} | Majestan Realty`,
            `Explore {Property_Type} for ${transaction} in {Sub_Locality}, {City}. Compare current listings and prices with Majestan Realty.`,
            `{Property_Type} for ${transaction} in {Sub_Locality}, {City}`,
            JSON.stringify({ scope: 'listing', property_type: type, intent }),
          ],
        );
      }
    }
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(
      `DELETE FROM seo_configs WHERE scope='template' AND config_key IN (?)`,
      [resaleKeys()],
    );
  }
}
