import { describe, expect, it } from 'vitest';
import { fwSupportsIntervals } from './fwSupportsIntervals';

describe('fwSupportsIntervals', () => {
  it.each([
    '1.7.18',
    '1.7.18-reva',
    '1.7.18-RevA',
    '1.7.18-reva.2',
    '1.7.18+build',
    '  1.7.18-reva  ',
    '1.7.19',
    '1.7.18.1',
    '1.8.0',
    '1.10.0',
    '2.0.0',
    '01.07.018',
  ])('accepts %s', (firmwareHost) => {
    expect(fwSupportsIntervals(firmwareHost)).toBe(true);
  });

  it.each([
    undefined,
    null,
    '',
    '   ',
    'not-a-version',
    '1.7.18reva',
    'v1.7.18',
    '1.7',
    '1.7.9',
    '1.7.17',
    '1.7.17-reva',
    '1.6.99',
    '0.7.18',
    1.7,
    true,
    {},
    [],
    { version: '' },
    { version: '1.7.17-reva' },
  ])('rejects %j', (firmwareHost) => {
    expect(fwSupportsIntervals(firmwareHost)).toBe(false);
  });

  it('accepts a raw firmware_host object and a single-quoted host dict', () => {
    expect(fwSupportsIntervals({ org: 'Blues Inc.', product: 'Songbird', version: '1.7.18-reva' })).toBe(true);
    expect(
      fwSupportsIntervals("{'org':'Blues Inc.','product':'Songbird','version':'1.7.18-reva'}")
    ).toBe(true);
  });

  it('rejects an unparsable firmware_host blob', () => {
    expect(fwSupportsIntervals("{'org':'Blues Inc.', 'product':")).toBe(false);
  });
});
