/**
 * Parse host / Notecard firmware version payloads into a version string.
 *
 * The host reports a JSON object via `dfu.status` (`notecardBuildVersionString`).
 * The Notecard echoes that object on `_session.qo` as `firmware_host` using
 * single-quoted Python-dict syntax. `firmware_notecard` is the card's own
 * version: a plain token such as `notecard-7.5.2.17004`, valid JSON, or the
 * same dict form. `JSON.parse` rejects the single-quoted form and throws on a
 * bare version token. This parser accepts those, a plain object, or a bare
 * version token, and never uses eval or throws.
 *
 * Ported from songbird-dashboard/src/utils/firmwareVersion.ts. The dashboard
 * keeps the full info object for display; ingest and the firmware API only
 * store the version string.
 */

interface FirmwareVersionInfo {
  version: string;
  product?: string;
  org?: string;
  built?: string;
  description?: string;
  builder?: string;
  ver_major?: number;
  ver_minor?: number;
  ver_patch?: number;
  ver_build?: number;
}

const MAX_DEPTH = 4;

/**
 * Return the firmware version string, or null when the payload has none.
 * Never throws. Work is linear in the input size (one scan, bounded depth).
 */
export function parseFirmwareVersion(input: unknown): string | null {
  return parseFirmwareInfo(input, 0)?.version ?? null;
}

function parseFirmwareInfo(input: unknown, depth: number): FirmwareVersionInfo | null {
  if (depth > MAX_DEPTH) return null;
  try {
    return parseFirmwareValue(input, depth);
  } catch {
    return null;
  }
}

function parseFirmwareValue(input: unknown, depth: number): FirmwareVersionInfo | null {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('{')) return parseObjectString(trimmed, depth);
    if (trimmed.startsWith('"')) {
      try {
        const decoded = JSON.parse(trimmed) as unknown;
        if (decoded !== input) return parseFirmwareInfo(decoded, depth + 1);
      } catch {
        // Not a JSON string. Fall through to the plain-version check.
      }
    }
    if (trimmed.includes('{') || trimmed.includes('}')) return null;
    return plainVersion(trimmed);
  }

  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return fromRecord(input as Record<string, unknown>, depth);
  }

  return null;
}

function plainVersion(trimmed: string): FirmwareVersionInfo | null {
  if (trimmed.length > 80 || !/\d/.test(trimmed)) return null;
  if (!/^[\w.+-]+$/.test(trimmed)) return null;
  return { version: trimmed };
}

function parseObjectString(input: string, depth: number): FirmwareVersionInfo | null {
  if (input.includes('"')) {
    const parsed = tryJson(input);
    if (parsed !== undefined) return valueFromParsed(parsed, depth);
  }

  const converted = pythonishToJson(input);
  const parsed = tryJson(converted);
  if (parsed !== undefined) return valueFromParsed(parsed, depth);

  return fromLoose(input);
}

function valueFromParsed(parsed: unknown, depth: number): FirmwareVersionInfo | null {
  if (typeof parsed === 'string') return parseFirmwareInfo(parsed, depth + 1);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return fromRecord(parsed as Record<string, unknown>, depth);
  }
  return null;
}

function tryJson(input: string): unknown | undefined {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return undefined;
  }
}

function fromRecord(record: Record<string, unknown>, depth: number): FirmwareVersionInfo | null {
  if (depth > MAX_DEPTH) return null;

  const versionValue = record.version;
  let nested: FirmwareVersionInfo | null = null;
  if (versionValue && typeof versionValue === 'object' && !Array.isArray(versionValue)) {
    nested = fromRecord(versionValue as Record<string, unknown>, depth + 1);
  } else if (typeof versionValue === 'string' && versionValue.trim().startsWith('{')) {
    nested = parseFirmwareInfo(versionValue, depth + 1);
  }

  const version =
    nested?.version ??
    (typeof versionValue === 'number' && Number.isFinite(versionValue)
      ? String(versionValue)
      : typeof versionValue === 'string' && !versionValue.includes('{')
        ? versionValue.trim()
        : '');
  if (!version) return null;

  const info: FirmwareVersionInfo = { version };
  assignString(info, 'product', stringField(record, 'product') ?? nested?.product);
  assignString(info, 'org', stringField(record, 'org') ?? stringField(record, 'organization') ?? nested?.org);
  assignString(info, 'built', stringField(record, 'built') ?? nested?.built);
  assignString(info, 'description', stringField(record, 'description') ?? nested?.description);
  assignString(info, 'builder', stringField(record, 'builder') ?? nested?.builder);
  assignNumber(info, 'ver_major', numberField(record, 'ver_major') ?? nested?.ver_major);
  assignNumber(info, 'ver_minor', numberField(record, 'ver_minor') ?? nested?.ver_minor);
  assignNumber(info, 'ver_patch', numberField(record, 'ver_patch') ?? nested?.ver_patch);
  assignNumber(info, 'ver_build', numberField(record, 'ver_build') ?? nested?.ver_build);
  return info;
}

function assignString<K extends 'product' | 'org' | 'built' | 'description' | 'builder'>(
  info: FirmwareVersionInfo,
  key: K,
  value: string | undefined,
): void {
  if (value) info[key] = value;
}

function assignNumber<K extends 'ver_major' | 'ver_minor' | 'ver_patch' | 'ver_build'>(
  info: FirmwareVersionInfo,
  key: K,
  value: number | undefined,
): void {
  if (value !== undefined) info[key] = value;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('{')) return undefined;
  return trimmed;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

/**
 * Best-effort pull of quoted fields when the dict is too broken to convert.
 * Returns null when `version` itself cannot be recovered.
 */
function fromLoose(input: string): FirmwareVersionInfo | null {
  const version = looseString(input, 'version');
  if (!version || version.includes('{')) return null;
  const info: FirmwareVersionInfo = { version };
  assignString(info, 'product', looseString(input, 'product'));
  assignString(info, 'org', looseString(input, 'org') ?? looseString(input, 'organization'));
  assignString(info, 'built', looseString(input, 'built'));
  assignString(info, 'description', looseString(input, 'description'));
  assignString(info, 'builder', looseString(input, 'builder'));
  return info;
}

function looseString(input: string, key: string): string | undefined {
  const patterns = [
    new RegExp(`['"]${key}['"]\\s*:\\s*'((?:\\\\'|[^'])*)'`),
    new RegExp(`['"]${key}['"]\\s*:\\s*"((?:\\\\"|[^"])*)"`),
  ];
  for (const pattern of patterns) {
    const match = input.match(pattern);
    if (!match) continue;
    const decoded = match[1]
      .replace(/\\'/g, "'")
      .replace(/\\"/g, '"')
      .replace(/\\n/g, '\n')
      .replace(/\\\\/g, '\\')
      .trim();
    if (decoded) return decoded;
  }
  return undefined;
}

/**
 * Turn a Python-dict-ish string into JSON. Strings are re-quoted with
 * JSON.stringify so nested quotes stay data. True/False/None map to JSON.
 */
function pythonishToJson(input: string): string {
  const out: string[] = [];
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === '"' || c === "'") {
      const quote = c;
      let body = '';
      i++;
      for (; i < input.length; i++) {
        const ch = input[i];
        if (ch === '\\') {
          const next = input[i + 1];
          if (next === undefined) {
            body += '\\';
            break;
          }
          i++;
          if (next === 'n') body += '\n';
          else if (next === 'r') body += '\r';
          else if (next === 't') body += '\t';
          else body += next;
          continue;
        }
        if (ch === quote) {
          // An apostrophe inside a value ("Blues Inc.'s") is not the closer.
          // A real closer is followed by a dict delimiter or the end of input.
          if (quote === "'" && !singleQuoteCloses(input, i)) {
            body += ch;
            continue;
          }
          break;
        }
        body += ch;
      }
      out.push(JSON.stringify(body));
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let ident = c;
      while (i + 1 < input.length && /[A-Za-z0-9_]/.test(input[i + 1])) {
        ident += input[++i];
      }
      if (ident === 'True') out.push('true');
      else if (ident === 'False') out.push('false');
      else if (ident === 'None') out.push('null');
      else out.push(JSON.stringify(ident));
      continue;
    }
    if (c === ',') {
      let j = i + 1;
      while (j < input.length && isSpace(input[j])) j++;
      if (j < input.length && (input[j] === '}' || input[j] === ']')) continue;
    }
    out.push(c);
  }
  return out.join('');
}

/** True when a `'` at `index` ends a single-quoted dict string. */
function singleQuoteCloses(input: string, index: number): boolean {
  let j = index + 1;
  while (j < input.length && isSpace(input[j])) j++;
  if (j >= input.length) return true;
  const next = input[j];
  return next === ',' || next === '}' || next === ']' || next === ':';
}

function isSpace(ch: string): boolean {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t';
}
