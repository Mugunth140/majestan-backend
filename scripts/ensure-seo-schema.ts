import { PropertyPetFriendly1786700000000 } from '../src/database/migrations/1786700000000-PropertyPetFriendly';
import { PropertyUploadAttribution1786600000000 } from '../src/database/migrations/1786600000000-PropertyUploadAttribution';
import { LegacyIndividualBathrooms1786500000000 } from '../src/database/migrations/1786500000000-LegacyIndividualBathrooms';
import { CommercialGeneralAreaMapping1786400000000 } from '../src/database/migrations/1786400000000-CommercialGeneralAreaMapping';
import { PropertyCurationTwo1786300000000 } from '../src/database/migrations/1786300000000-PropertyCurationTwo';
import { CommercialRentalSpecialPurpose1786200000000 } from '../src/database/migrations/1786200000000-CommercialRentalSpecialPurpose';
import { IndustrialLandAndFarmHouse1786100000000 } from '../src/database/migrations/1786100000000-IndustrialLandAndFarmHouse';
import { PropertySpecificationRefinements1786000000000 } from '../src/database/migrations/1786000000000-PropertySpecificationRefinements';
import { AddInvestmentPropertyType1785700000000 } from '../src/database/migrations/1785700000000-AddInvestmentPropertyType';
import { AddPgServiceApartmentType1785800000000 } from '../src/database/migrations/1785800000000-AddPgServiceApartmentType';
import { AddPropertyPricePerSqft1785900000000 } from '../src/database/migrations/1785900000000-AddPropertyPricePerSqft';
import { PropertyTypeSeoTemplates1785100000000 } from '../src/database/migrations/1785100000000-PropertyTypeSeoTemplates';
import { SeoAuditRemediation1785200000000 } from '../src/database/migrations/1785200000000-SeoAuditRemediation';
import { SanitizePropertySlugs1785500000000 } from '../src/database/migrations/1785500000000-SanitizePropertySlugs';
import { NoindexPhotoSubpages1787000000000 } from '../src/database/migrations/1787000000000-NoindexPhotoSubpages';
import dataSource from '../src/database/data-source';
import { SeoCanonicalType1785000000000 } from '../src/database/migrations/1785000000000-SeoCanonicalType';

async function run() {
  dataSource.setOptions({ migrations: [NoindexPhotoSubpages1787000000000,PropertyPetFriendly1786700000000,PropertyUploadAttribution1786600000000,LegacyIndividualBathrooms1786500000000,CommercialGeneralAreaMapping1786400000000, PropertyCurationTwo1786300000000, SeoCanonicalType1785000000000, PropertyTypeSeoTemplates1785100000000, SeoAuditRemediation1785200000000, SanitizePropertySlugs1785500000000, AddInvestmentPropertyType1785700000000, AddPgServiceApartmentType1785800000000, AddPropertyPricePerSqft1785900000000, PropertySpecificationRefinements1786000000000, IndustrialLandAndFarmHouse1786100000000, CommercialRentalSpecialPurpose1786200000000] });
  await dataSource.initialize();
  try {
    const applied = await dataSource.runMigrations({ transaction: 'none' });
    console.log(`SEO schema ready (${applied.length} migration applied).`);
  } finally { await dataSource.destroy(); }
}
void run().catch(error => { console.error(error); process.exitCode = 1; });
