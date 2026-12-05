import { AdPlacement } from '../../database/entities/ad.entity';
import { placementSpec } from './ad-placement-specs';

describe('ad placement specs', () => {
  it('takes one 2:1 image for the phone home banner', () => {
    const spec = placementSpec(AdPlacement.HeroMobile);
    expect(spec).toEqual({
      desktop: { ratio: [2, 1], bounds: { width: 1080, height: 540 } },
      audiences: [],
    });
    expect(spec.mobile).toBeUndefined();
  });
});
