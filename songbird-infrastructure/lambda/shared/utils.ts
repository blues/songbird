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
  // mapboxToken, access-token, x-amz-security-token, and any other key
  // whose name contains "token" (case-insensitive).
  if (lower.includes('token')) return true;
  const ingest = configuredIngestHeader();
  return ingest !== null && lower === ingest;
}

function maskBearer(value: string): string {
  return value.replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, `$1${REDACTED}`);
}

// Mapbox public/secret/temporary tokens. Masked in any string value, not
// only under a sensitive key. pk.eyJ... style tokens are long enough that
// the length bounds avoid ordinary dotted words.
function maskMapboxTokens(value: string): string {
  return value.replace(
    /\b(?:pk|sk|tk)\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\b/g,
    REDACTED
  );
}

/**
 * After the first `_wifi` in a string, mask every JSON array of exactly two
 * strings. Notehub stores Wi-Fi credentials as a positional
 * `["SSID","PASSWORD"]` value, and error text echoes that array after the
 * key with arbitrary words in between (`invalid _wifi value ["s","p"]`).
 * Arrays that appear before `_wifi` are left alone.
 */
function maskWifiPositional(value: string): string {
  const marker = '_wifi';
  const idx = value.indexOf(marker);
  if (idx === -1) return value;
  const splitAt = idx + marker.length;
  const tail = value.slice(splitAt).replace(
    /\[\s*"(?:[^"\\]|\\.)*"\s*,\s*"(?:[^"\\]|\\.)*"\s*\]/g,
    REDACTED
  );
  return value.slice(0, splitAt) + tail;
}

interface WalkState {
  seen: WeakSet<object>;
  /** Set once `_wifi` has been seen earlier in document order. */
  wifiSeen: boolean;
}

function markWifi(text: string, state: WalkState): void {
  if (text.includes('_wifi')) state.wifiSeen = true;
}

function isTwoStringArray(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'string' &&
    typeof value[1] === 'string'
  );
}

function binaryLabel(byteLength: number): string {
  return `[REDACTED: binary ${byteLength} bytes]`;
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
 * Mask bearer tokens, Mapbox tokens, credential query params, and `_wifi`
 * positional arrays. JSON object/array strings (API Gateway `event.body`)
 * are parsed and redacted.
 *
 * A string whose trimmed text starts with `{` or `[` is treated as JSON.
 * Truncated (`{"password":"x"`) and trailing-garbage (`{...} extra`) input
 * fails closed: the original text is never returned.
 */
function redactString(value: string, depth: number, state: WalkState): string {
  let masked: string;
  try {
    masked = maskMapboxTokens(maskBearer(value));
  } catch {
    return REDACTED_UNPARSEABLE;
  }

  const trimmed = masked.trim();
  const looksLikeJson = trimmed.startsWith('{') || trimmed.startsWith('[');

  if (!looksLikeJson) {
    try {
      const withWifi = maskWifiPositional(masked);
      markWifi(value, state);
      return redactQueryParams(withWifi);
    } catch {
      return REDACTED_UNPARSEABLE;
    }
  }

  // A bare JSON array of exactly two strings is the `_wifi` positional
  // value when it shows up after `_wifi` earlier in the document.
  if (state.wifiSeen && trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isTwoStringArray(parsed)) {
        markWifi(value, state);
        return REDACTED;
      }
    } catch {
      return REDACTED_UNPARSEABLE;
    }
  }

  try {
    return JSON.stringify(redactValue(JSON.parse(trimmed), depth + 1, state));
  } catch {
    return REDACTED_UNPARSEABLE;
  }
}

/**
 * API Gateway sets `isBase64Encoded` when `body` is base64. Decode it and
 * redact the plaintext. The raw base64 string is never returned.
 */
function redactBase64Body(encoded: string, depth: number, state: WalkState): string {
  try {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    return redactString(decoded, depth, state);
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
 *   (including `_wifi`) is replaced with `[REDACTED]`. Keys that contain
 *   `token` (for example `mapboxToken`) are masked the same way.
 * - `Authorization`/`Bearer` tokens and Mapbox-style `pk.`/`sk.`/`tk.`
 *   tokens embedded in any string value are masked.
 * - A `_wifi` positional `["SSID","PASSWORD"]` array is masked in free text
 *   after `_wifi`, and a bare two-string JSON array/string is masked when it
 *   appears after `_wifi` earlier in the value.
 * - JSON object/array strings (API Gateway `event.body`) are parsed and
 *   redacted. A string that merely starts with `{` or `[` and does not parse
 *   (truncated or trailing garbage) returns `[REDACTED: unparseable]`.
 * - When `isBase64Encoded` is true, `body` is base64-decoded and redacted as
 *   a body string. The raw base64 is never logged. `Buffer` and `Uint8Array`
 *   values become `[REDACTED: binary N bytes]`.
 * - Nesting beyond {@link MAX_REDACT_DEPTH} becomes `[REDACTED: too deep]`.
 *   Circular references become `[Circular]` and do not throw.
 */
export function redact(value: unknown, depth = 0, seen?: WeakSet<object>): unknown {
  return redactValue(value, depth, {
    seen: seen ?? new WeakSet<object>(),
    wifiSeen: false,
  });
}

function redactValue(value: unknown, depth: number, state: WalkState): unknown {
  if (depth > MAX_REDACT_DEPTH) return REDACTED_TOO_DEEP;
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    return redactString(value, depth, state);
  }

  if (typeof value !== 'object') return value;

  // Buffer is a Uint8Array. Do not walk bytes; that would log the payload
  // as numeric indices.
  if (value instanceof Uint8Array) {
    return binaryLabel(value.byteLength);
  }

  if (state.seen.has(value)) return CIRCULAR;
  state.seen.add(value);

  try {
    if (Array.isArray(value)) {
      if (state.wifiSeen && isTwoStringArray(value)) return REDACTED;
      return value.map((item) => redactValue(item, depth + 1, state));
    }

    const record = value as Record<string, unknown>;
    const decodeBody = record.isBase64Encoded === true;
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(record)) {
      markWifi(key, state);
      if (decodeBody && key === 'body' && typeof val === 'string') {
        out[key] = redactBase64Body(val, depth, state);
      } else if (key.toLowerCase() === 'rawquerystring' && typeof val === 'string') {
        try {
          out[key] = redactQueryParams(maskWifiPositional(maskMapboxTokens(maskBearer(val))));
          markWifi(val, state);
        } catch {
          out[key] = REDACTED_UNPARSEABLE;
        }
      } else if (isSensitiveKey(key)) {
        out[key] = REDACTED;
      } else {
        out[key] = redactValue(val, depth + 1, state);
      }
    }
    return out;
  } finally {
    state.seen.delete(value);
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
