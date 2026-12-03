import { describe, expect, it } from 'vitest';
import {
  cognitoGroupsFromEvent,
  isViewerOnly,
  parseCognitoGroups,
  redactDeviceForRole,
  redactOwnerFields,
  shouldRedactOwner,
} from './redactForRole';

const owned = {
  serial_number: 'sb-01',
  name: 'Lobby',
  assigned_to: 'pat@example.com',
  assigned_to_name: 'Pat Owner',
};

describe('parseCognitoGroups', () => {
  it('treats missing and blank claims as no groups', () => {
    expect(parseCognitoGroups(undefined)).toEqual([]);
    expect(parseCognitoGroups(null)).toEqual([]);
    expect(parseCognitoGroups('')).toEqual([]);
    expect(parseCognitoGroups('   ')).toEqual([]);
    expect(parseCognitoGroups(1)).toEqual([]);
    expect(parseCognitoGroups(true)).toEqual([]);
    expect(parseCognitoGroups({})).toEqual([]);
  });

  it('accepts a single group string, an array, and stringified lists', () => {
    expect(parseCognitoGroups('Viewer')).toEqual(['Viewer']);
    expect(parseCognitoGroups('[Viewer]')).toEqual(['Viewer']);
    expect(parseCognitoGroups(['Admin', 'Sales'])).toEqual(['Admin', 'Sales']);
    expect(parseCognitoGroups(['Viewer'])).toEqual(['Viewer']);
    expect(parseCognitoGroups('Admin,Sales')).toEqual(['Admin', 'Sales']);
    expect(parseCognitoGroups('Viewer,Admin')).toEqual(['Viewer', 'Admin']);
    expect(parseCognitoGroups('[Admin, Viewer]')).toEqual(['Admin', 'Viewer']);
    expect(parseCognitoGroups('[Admin Viewer]')).toEqual(['Admin', 'Viewer']);
    expect(parseCognitoGroups('["Viewer"]')).toEqual(['Viewer']);
    expect(parseCognitoGroups('["Viewer", "Admin"]')).toEqual(['Viewer', 'Admin']);
    expect(parseCognitoGroups('[Admin]')).toEqual(['Admin']);
  });
});

describe('isViewerOnly', () => {
  it('is true only for Viewer or missing groups', () => {
    expect(isViewerOnly(undefined)).toBe(true);
    expect(isViewerOnly(null)).toBe(true);
    expect(isViewerOnly([])).toBe(true);
    expect(isViewerOnly(['Viewer'])).toBe(true);
    expect(isViewerOnly(['viewer'])).toBe(true);
    expect(isViewerOnly(['VIEWER'])).toBe(true);
    expect(isViewerOnly(['Viewer', 'Viewer'])).toBe(true);

    expect(isViewerOnly(['Admin'])).toBe(false);
    expect(isViewerOnly(['ADMIN'])).toBe(false);
    expect(isViewerOnly(['Sales'])).toBe(false);
    expect(isViewerOnly(['FieldEngineering'])).toBe(false);
    expect(isViewerOnly(['Admin', 'Viewer'])).toBe(false);
    expect(isViewerOnly(['Viewer', 'Sales'])).toBe(false);
    expect(isViewerOnly(['CustomRole'])).toBe(false);
  });

  it('redacts claim tokens that are not group names unless a privileged group is present', () => {
    expect(isViewerOnly(['{"role":"Viewer"}'])).toBe(true);
    expect(isViewerOnly(['Admin', '{"role":"Viewer"}'])).toBe(false);
  });

  it('matches shouldRedactOwner', () => {
    expect(shouldRedactOwner(['Viewer'])).toBe(true);
    expect(shouldRedactOwner(['FieldEngineering'])).toBe(false);
  });
});

describe('redactOwnerFields', () => {
  it('drops assignee email and name without mutating the input', () => {
    const redacted = redactOwnerFields(owned);

    expect(redacted).toEqual({ serial_number: 'sb-01', name: 'Lobby' });
    expect(redacted).not.toHaveProperty('assigned_to');
    expect(redacted).not.toHaveProperty('assigned_to_name');
    expect(owned.assigned_to).toBe('pat@example.com');
  });
});

describe('redactDeviceForRole', () => {
  it('keeps owner fields for admin, sales, and field engineering', () => {
    expect(redactDeviceForRole(owned, ['Admin'])).toBe(owned);
    expect(redactDeviceForRole(owned, ['Sales']).assigned_to).toBe('pat@example.com');
    expect(redactDeviceForRole(owned, ['FieldEngineering']).assigned_to_name).toBe('Pat Owner');
    expect(redactDeviceForRole(owned, ['Admin', 'Viewer']).assigned_to).toBe('pat@example.com');
    expect(redactDeviceForRole(owned, parseCognitoGroups('[Admin]')).assigned_to).toBe('pat@example.com');
    expect(redactDeviceForRole(owned, parseCognitoGroups('Viewer,Admin')).assigned_to).toBe('pat@example.com');
    expect(redactDeviceForRole(owned, parseCognitoGroups('["Admin"]')).assigned_to).toBe('pat@example.com');
    expect(redactDeviceForRole(owned, parseCognitoGroups(['Admin'])).assigned_to_name).toBe('Pat Owner');
  });

  it('strips owner fields for viewers and when groups are missing', () => {
    for (const groups of [undefined, null, [], ['Viewer'], ['viewer']] as const) {
      const redacted = redactDeviceForRole(owned, groups);
      expect(redacted).not.toHaveProperty('assigned_to');
      expect(redacted).not.toHaveProperty('assigned_to_name');
      expect(redacted.serial_number).toBe('sb-01');
    }

    for (const claim of ['[Viewer]', '["Viewer"]', 'VIEWER']) {
      const redacted = redactDeviceForRole(owned, parseCognitoGroups(claim));
      expect(redacted).not.toHaveProperty('assigned_to');
      expect(redacted).not.toHaveProperty('assigned_to_name');
    }
  });
});

describe('cognitoGroupsFromEvent', () => {
  it('reads the jwt claim and defaults to none', () => {
    expect(cognitoGroupsFromEvent({})).toEqual([]);
    expect(cognitoGroupsFromEvent({
      requestContext: { authorizer: { jwt: { claims: { 'cognito:groups': 'Viewer' } } } },
    })).toEqual(['Viewer']);
    expect(cognitoGroupsFromEvent({
      requestContext: { authorizer: { jwt: { claims: { 'cognito:groups': ['Admin'] } } } },
    })).toEqual(['Admin']);
  });
});
