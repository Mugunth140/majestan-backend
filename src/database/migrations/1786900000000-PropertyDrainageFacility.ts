import type { MigrationInterface, QueryRunner } from 'typeorm';
/** "Drainage Facility" on every property type: a plain yes/no, off by default. */
export class PropertyDrainageFacility1786900000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    if (!await q.hasColumn('properties', 'drainage_facility')) await q.query('ALTER TABLE properties ADD COLUMN drainage_facility TINYINT(1) NOT NULL DEFAULT 0');
  }
  async down(q: QueryRunner): Promise<void> {
    if (await q.hasColumn('properties', 'drainage_facility')) await q.query('ALTER TABLE properties DROP COLUMN drainage_facility');
  }
}
