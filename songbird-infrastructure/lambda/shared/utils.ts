/**
 * Shared utility helpers for Lambda handlers
 */

/**
 * Safely parse an integer query-string parameter.
 *
 * Returns `defaultVal` when the value is missing, non-numeric, less than 1,
 * or not finite — preventing NaN from propagating into DynamoDB Limit params.
 * Optionally clamps the result to `max`.
 */
export function parseIntParam(
  value: string | undefined,
  defaultVal: number,
  max?: number
): number {
  const parsed = parseInt(value || String(defaultVal), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return defaultVal;
  return max !== undefined ? Math.min(parsed, max) : parsed;
}

const REDACTED = '[REDACTED]';
const REDACTED_UNPARSEABLE = '[REDACTED: unparseable]';
const REDACTED_TOO_DEEP = '[REDACTED: too deep]';
const CIRCULAR = '[Circular]';

// API Gateway events and Notehub bodies are shallow. Past this depth the
// walk stops and the subtree is replaced, so a hostile or accidental cycle
// of nesting cannot blow the stack or leak a secret by failing open.
const MAX_REDACT_DEPTH = 16;

// Header names (lower-cased) whose values must never reach CloudWatch.
const SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-amz-security-token',
  'x-session-token',
  // Default Notehub ingest shared-secret header (#22). A renamed
  // INGEST_SECRET_HEADER is matched exactly in isSensitiveKey(), even when
  // the configured name does not contain "secret".
  'x-songbird-ingest-secret',
]);

// Body/field names (lower-cased) that carry secrets or credentials.
const SENSITIVE_FIELDS = new Set([
  'authorization',
  'authorizationtoken',
  'password',
  'passwd',
  'secret',
  'token',
  'accesstoken',
  'access_token',
  'refreshtoken',
  'refresh_token',
  'idtoken',
  'id_token',
  'apikey',
  'api_key',
  'ssid',
  'wifi',
  // Notehub Wi-Fi env var. The value is a positional ["SSID","PASSWORD"]
  // array (or that array encoded as a string), so the key must be masked
  // whole — there is no `password` field name to match inside it.
  '_wifi',
  'credentials',
  'authtoken',
  'auth_token',
  // HTTP API payload v2.0 sends the cookie jar here, not only in `headers.cookie`.
  'cookies',
]);

function configuredIngestHeader(): string | null {
  const raw = process.env.INGEST_SECRET_HEADER;
  if (typeof raw !== 'string') return null;
  const name = raw.trim().toLowerCase();
  return name.length > 0 ? name : null;
}

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_HEADERS.has(lower) || SENSITIVE_FIELDS.has(lower)) return true;
  if (lower.includes('secret')) return true;
  const ingest = configuredIngestHeader();
  return ingest !== null && lower === ingest;
}

function maskBearer(value: string): string {
  return value.replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, `$1${REDACTED}`);
}

/**
 * Query-parameter names that carry credentials when they appear in a URL or
 * in HTTP API `rawQueryString` (which has no `?` prefix).
 */
function isSensitiveQueryParam(name: string): boolean {
  const normalized = name.toLowerCase().replace(/-/g, '_');
  if (normalized === 'code' || normalized === 'client_secret') return true;
  if (isSensitiveKey(name) || isSensitiveKey(normalized)) return true;
  if (normalized === 'token' || normalized.endsWith('_token')) return true;
  if (
    normalized.includes('password') ||
    normalized.includes('passwd') ||
    normalized.includes('api_key') ||
    normalized === 'apikey'
  ) {
    return true;
  }
  return false;
}

function redactQueryParams(value: string): string {
  return value.replace(
    /(^|[?&#])([A-Za-z0-9_\-]+)=([^&#\s]*)/g,
    (match, prefix: string, key: string) => {
      if (!isSensitiveQueryParam(key)) return match;
      return `${prefix}${key}=${REDACTED}`;
    }
  );
}

/**
 * Mask bearer tokens and credential query params. JSON object/array strings
 * (API Gateway `event.body`, the `_wifi` positional array) are parsed and
 * redacted. A body that cannot be parsed or walked fails closed: the original
 * text is never returned.
 */
function redactString(value: string, depth: number, seen: WeakSet<object>): string {
  let masked: string;
  try {
    masked = maskBearer(value);
  } catch {
    return REDACTED_UNPARSEABLE;
  }

  const trimmed = masked.trim();
  const looksLikeJson =
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'));
  if (!looksLikeJson) {
    try {
      return redactQueryParams(masked);
    } catch {
      return REDACTED_UNPARSEABLE;
    }
  }

  try {
    return JSON.stringify(redact(JSON.parse(trimmed), depth + 1, seen));
  } catch {
    return REDACTED_UNPARSEABLE;
  }
}

/**
 * Recursively redact sensitive header and body fields from an arbitrary value
 * so it is safe to `console.log`. Never mutates the input.
 *
 * - Header objects (`headers`/`multiValueHeaders`) have their sensitive
 *   entries replaced case-insensitively, including the Notehub ingest
 *   shared-secret header, whatever name `INGEST_SECRET_HEADER` is set to,
 *   and any key whose name contains "secret".
 * - HTTP API payload v2 `cookies` is masked whole. `rawQueryString` keeps
 *   non-sensitive parameters and masks access_token-style ones. The same
 *   masking applies to URL strings.
 * - Any property whose (lower-cased) name is in {@link SENSITIVE_FIELDS}
 *   (including `_wifi`) is replaced with `[REDACTED]`.
 * - `Authorization`/`Bearer` tokens embedded in string values are masked.
 * - JSON object/array strings (API Gateway `event.body`) are parsed and
 *   redacted. Parse or walk failures return `[REDACTED: unparseable]`
 *   instead of the original text.
 * - Nesting beyond {@link MAX_REDACT_DEPTH} becomes `[REDACTED: too deep]`.
 *   Circular references become `[Circular]` and do not throw.
 */
export function redact(value: unknown, depth = 0, seen?: WeakSet<object>): unknown {
  if (depth > MAX_REDACT_DEPTH) return REDACTED_TOO_DEEP;
  if (value === null || value === undefined) return value;

  const objects = seen ?? new WeakSet<object>();

  if (typeof value === 'string') {
    return redactString(value, depth, objects);
  }

  if (typeof value !== 'object') return value;

  if (objects.has(value)) return CIRCULAR;
  objects.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item) => redact(item, depth + 1, objects));
    }

    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (key.toLowerCase() === 'rawquerystring' && typeof val === 'string') {
        try {
          out[key] = redactQueryParams(maskBearer(val));
        } catch {
          out[key] = REDACTED_UNPARSEABLE;
        }
      } else if (isSensitiveKey(key)) {
        out[key] = REDACTED;
      } else {
        out[key] = redact(val, depth + 1, objects);
      }
    }
    return out;
  } finally {
    objects.delete(value);
  }
}

/**
 * Serialize an object for logging with all sensitive fields redacted.
 * Drop-in replacement for `JSON.stringify(event)` in handler entry logs.
 * Never throws: a value that still cannot be serialized fails closed.
 */
export function safeStringify(value: unknown, space?: number): string {
  try {
    return JSON.stringify(redact(value), null, space);
  } catch {
    return REDACTED_UNPARSEABLE;
  }
}
