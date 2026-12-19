import {
  cleanLocalityName,
  localityKey,
  similarLocalities,
} from './locality-name';

describe('cleanLocalityName', () => {
  it('drops trailing commas and the city name', () => {
    expect(cleanLocalityName('Sarjapur Road,', 'Bangalore')).toBe(
      'Sarjapur Road',
    );
    expect(cleanLocalityName('Whitefield, Bangalore', 'Bangalore')).toBe(
      'Whitefield',
    );
    expect(cleanLocalityName('Whitefield, Bengaluru.', 'Bangalore')).toBe(
      'Whitefield',
    );
    expect(cleanLocalityName('Perungudi Chennai', 'Chennai')).toBe('Perungudi');
  });

  it('keeps names that only contain the city or mean another place', () => {
    expect(cleanLocalityName('Chennai', 'Chennai')).toBe('Chennai');
    expect(cleanLocalityName('North Chennai', 'Chennai')).toBe('North Chennai');
    expect(cleanLocalityName('Egattur, OMR', 'Chennai')).toBe('Egattur, OMR');
  });
});

describe('similarLocalities', () => {
  it('finds spellings of the same place and leaves others alone', () => {
    const blr = ['Battarahall', 'J. P. Nagar,', 'Begur'];
    expect(similarLocalities('JP Nagar', 'Bangalore', blr)).toEqual([
      'J. P. Nagar,',
    ]);
    expect(similarLocalities('Battarahalli', 'Bangalore', blr)).toEqual([
      'Battarahall',
    ]);
    expect(similarLocalities('Begur Road', 'Bangalore', blr)).toEqual([]);
    expect(localityKey('J. P. Nagar,', 'Bangalore')).toBe('jpnagar');
  });
});
