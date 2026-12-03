/**
 * Strip device-owner identity from API payloads for viewer-only callers.
 *
 * Viewer-only matches the dashboard role hook: the caller has no Cognito
 * groups, or every group is "Viewer". A missing `cognito:groups` claim
 * redacts (fail closed). Admin, Sales, and FieldEngineering still receive
 * `assigned_to` (email) and `assigned_to_name`, including when one of those
 * groups is combined with Viewer.
 */

export const DEVICE_OWNER_FIELDS = ['assigned_to', 'assigned_to_name'] as const;

export type DeviceOwnerField = (typeof DEVICE_OWNER_FIELDS)[number];

/**
 * Normalize the JWT `cognito:groups` claim.
 *
 * API Gateway may deliver one group as a string, several as an array, or a
 * stringified list (`Admin,Sales` or `[Admin, Viewer]`).
 */
export function parseCognitoGroups(raw: unknown): string[] {
  if (raw == null) return [];
  if (Array.isArray(raw)) {
    const groups: string[] = [];
    for (const entry of raw) {
      groups.push(...parseCognitoGroups(entry));
    }
    return groups;
  }
  if (typeof raw !== 'string') return [];

  let text = raw.trim();
  if (!text) return [];
  if (text.startsWith('[') && text.endsWith(']')) {
    text = text.slice(1, -1).trim();
  }
  if (!text) return [];

  const parts = text.includes(',')
    ? text.split(',')
    : text.includes(' ')
      ? text.split(/\s+/)
      : [text];

  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

/** True when the caller must not see who a device is assigned to. */
export function isViewerOnly(groups: readonly string[] | null | undefined): boolean {
  if (!groups || groups.length === 0) return true;
  return groups.every((group) => group === 'Viewer');
}

export function shouldRedactOwner(groups: readonly string[] | null | undefined): boolean {
  return isViewerOnly(groups);
}

interface AuthorizerClaims {
  authorizer?: { jwt?: { claims?: Record<string, unknown> } };
}

/** Groups from an HTTP API JWT authorizer event. Missing claims → []. */
export function cognitoGroupsFromEvent(event: { requestContext?: unknown }): string[] {
  const ctx = event.requestContext as AuthorizerClaims | undefined;
  const claims = ctx?.authorizer?.jwt?.claims;
  if (!claims) return [];
  return parseCognitoGroups(claims['cognito:groups']);
}

export function redactOwnerFields<T extends object>(record: T): T {
  const copy = { ...record } as T & Record<string, unknown>;
  for (const field of DEVICE_OWNER_FIELDS) {
    delete copy[field];
  }
  return copy;
}

/**
 * Return `record` unchanged for privileged roles. Viewer-only and missing
 * groups get a copy without owner fields.
 */
export function redactDeviceForRole<T extends object>(
  record: T,
  groups: readonly string[] | null | undefined,
): T {
  if (!shouldRedactOwner(groups)) return record;
  return redactOwnerFields(record);
}
