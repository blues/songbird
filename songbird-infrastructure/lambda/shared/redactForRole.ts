/**
 * Strip device-owner identity from API payloads for viewer-only callers.
 *
 * Viewer-only matches the dashboard role hook: the caller has no Cognito
 * groups, or every group is "Viewer" (any case). A missing or unreadable
 * `cognito:groups` claim redacts (fail closed). Admin, Sales, and
 * FieldEngineering still receive `assigned_to` (email) and
 * `assigned_to_name`, including when one of those groups is combined with
 * Viewer. A well-formed group name that is not Viewer is left intact so a
 * future role is not stripped by accident.
 */

export const DEVICE_OWNER_FIELDS = ['assigned_to', 'assigned_to_name'] as const;

export type DeviceOwnerField = (typeof DEVICE_OWNER_FIELDS)[number];

const PRIVILEGED_GROUPS = new Set(['admin', 'sales', 'fieldengineering']);

/** Cognito group names are alphanumeric. Brackets and quotes are claim syntax. */
const GROUP_NAME = /^[a-z0-9_+-]+$/i;

function unquote(part: string): string {
  const text = part.trim();
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith("'") && text.endsWith("'")))
  ) {
    return text.slice(1, -1).trim();
  }
  return text;
}

/**
 * Normalize the JWT `cognito:groups` claim.
 *
 * API Gateway HTTP APIs stringify one group as `Viewer` or `[Viewer]`, and
 * several as `[Admin Viewer]` or `Viewer,Admin`. A decoded JWT sends a JSON
 * array. A JSON-encoded array string (`["Viewer"]`) is accepted too.
 * Non-strings other than arrays become no groups.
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

  return parts.map((part) => unquote(part)).filter((part) => part.length > 0);
}

/**
 * True when the caller must not see who a device is assigned to.
 *
 * Missing groups, Viewer in any case, and claim tokens that are not group
 * names all redact. Admin, Sales, or FieldEngineering anywhere in the claim
 * does not, so a messy claim cannot hide the assignment UI from an admin.
 */
export function isViewerOnly(groups: readonly string[] | null | undefined): boolean {
  if (!groups || groups.length === 0) return true;

  const names = groups
    .filter((group): group is string => typeof group === 'string')
    .map((group) => group.trim())
    .filter((group) => group.length > 0);
  if (names.length === 0) return true;

  const lower = names.map((group) => group.toLowerCase());
  if (lower.some((group) => PRIVILEGED_GROUPS.has(group))) return false;
  if (lower.every((group) => group === 'viewer')) return true;
  if (lower.some((group) => !GROUP_NAME.test(group))) return true;
  return false;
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
