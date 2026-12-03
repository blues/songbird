import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NOTEHUB_PROJECT_UID,
  resolveNotehubProjectUID,
} from './notehubProject';

const FROM_CONFIG = 'app:from-config';
const FROM_ENV = 'app:from-env';

describe('resolveNotehubProjectUID', () => {
  it('prefers config over env', () => {
    expect(
      resolveNotehubProjectUID(
        { notehubProjectUID: FROM_CONFIG },
        { VITE_NOTEHUB_PROJECT_UID: FROM_ENV },
      ),
    ).toBe(FROM_CONFIG);
  });

  it('falls back to env when config is an empty string', () => {
    expect(
      resolveNotehubProjectUID(
        { notehubProjectUID: '' },
        { VITE_NOTEHUB_PROJECT_UID: FROM_ENV },
      ),
    ).toBe(FROM_ENV);
  });

  it('falls back to env when config omits the project UID', () => {
    expect(
      resolveNotehubProjectUID({}, { VITE_NOTEHUB_PROJECT_UID: FROM_ENV }),
    ).toBe(FROM_ENV);
  });

  it('uses the built-in project when config and env are unset', () => {
    expect(DEFAULT_NOTEHUB_PROJECT_UID).toBe(
      'app:b5b8fc4a-d8ca-4bd8-84ad-39563006635d',
    );
    expect(resolveNotehubProjectUID({}, {})).toBe(DEFAULT_NOTEHUB_PROJECT_UID);
    expect(resolveNotehubProjectUID({}, { VITE_NOTEHUB_PROJECT_UID: '' })).toBe(
      DEFAULT_NOTEHUB_PROJECT_UID,
    );
    expect(
      resolveNotehubProjectUID(
        { notehubProjectUID: '' },
        { VITE_NOTEHUB_PROJECT_UID: '' },
      ),
    ).toBe(DEFAULT_NOTEHUB_PROJECT_UID);
    expect(resolveNotehubProjectUID(undefined, undefined)).toBe(
      DEFAULT_NOTEHUB_PROJECT_UID,
    );
  });
});
