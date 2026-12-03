/**
 * Parses .github/workflows/deploy-dashboard.yml and locks the S3 cache policy:
 * hashed assets are immutable and uploaded before index.html, while
 * index.html and config.json are no-cache. A single `sync dist/` cannot
 * express both headers, and publishing index.html first can point it at
 * objects that are not in the bucket yet.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const WORKFLOW_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../.github/workflows/deploy-dashboard.yml',
);

/** Representative hashed object. The filename only has to survive the filters. */
const ASSET_OBJECT = 'assets/index-AAAA.js';

interface Filter {
  type: 'include' | 'exclude';
  pattern: string;
}

interface SyncCommand {
  index: number;
  source: string;
  dest: string;
  delete: boolean;
  cacheControl: string | null;
  contentType: string | null;
  filters: Filter[];
}

interface CacheCheck {
  ok: boolean;
  reasons: string[];
}

const BOOLEAN_FLAGS = new Set([
  '--delete',
  '--dryrun',
  '--only-show-errors',
  '--exact-timestamps',
  '--size-only',
  '--no-guess-mime-type',
  '--quiet',
]);

function extractRunScripts(yaml: string): string[] {
  const lines = yaml.split(/\r?\n/);
  const scripts: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const inline = line.match(/^(\s*)run:\s+([^|>].*)$/);
    if (inline) {
      scripts.push(inline[2].trim());
      i++;
      continue;
    }

    const block = line.match(/^(\s*)run:\s*[|>][+-]?\s*$/);
    if (block) {
      const parentIndent = block[1].length;
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const next = lines[i];
        if (next.trim() === '') {
          body.push('');
          i++;
          continue;
        }
        const indent = next.match(/^\s*/)?.[0].length ?? 0;
        if (indent <= parentIndent) break;
        body.push(next);
        i++;
      }
      scripts.push(body.join('\n'));
      continue;
    }

    i++;
  }

  return scripts;
}

function shellCommands(script: string): string[] {
  const commands: string[] = [];
  let current = '';
  let continued = false;

  for (const raw of script.split('\n')) {
    const line = raw.trim();
    if (!continued && (line === '' || line.startsWith('#'))) continue;

    if (line.endsWith('\\') && !line.endsWith('\\\\')) {
      current += `${line.slice(0, -1)} `;
      continued = true;
      continue;
    }

    current += line;
    const finished = current.trim();
    if (finished) commands.push(finished);
    current = '';
    continued = false;
  }

  if (current.trim()) commands.push(current.trim());
  return commands;
}

function tokenize(command: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(command))) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

function parseSync(command: string, index: number): SyncCommand | null {
  if (!/\baws\s+s3\s+sync\b/.test(command)) return null;

  const tokens = tokenize(command);
  const syncAt = tokens.findIndex(
    (token, i) =>
      token === 'sync' && tokens[i - 1] === 's3' && tokens[i - 2] === 'aws',
  );
  if (syncAt === -1) return null;

  const positional: string[] = [];
  const filters: Filter[] = [];
  let deleteFlag = false;
  let cacheControl: string | null = null;
  let contentType: string | null = null;

  const rest = tokens.slice(syncAt + 1);
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    const equals = token.indexOf('=');
    const flag = token.startsWith('--')
      ? equals === -1
        ? token
        : token.slice(0, equals)
      : null;
    const inlineValue = flag && equals !== -1 ? token.slice(equals + 1) : null;

    if (flag === '--delete') {
      deleteFlag = true;
      continue;
    }
    if (
      flag === '--cache-control' ||
      flag === '--content-type' ||
      flag === '--exclude' ||
      flag === '--include'
    ) {
      const value = inlineValue ?? rest[++i];
      if (value === undefined) continue;
      if (flag === '--cache-control') cacheControl = value;
      else if (flag === '--content-type') contentType = value;
      else {
        filters.push({
          type: flag === '--exclude' ? 'exclude' : 'include',
          pattern: value,
        });
      }
      continue;
    }
    if (flag && BOOLEAN_FLAGS.has(flag)) continue;
    if (flag) {
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('-')) i++;
      continue;
    }
    positional.push(token);
  }

  if (positional.length < 2) return null;
  return {
    index,
    source: positional[0],
    dest: positional[1],
    delete: deleteFlag,
    cacheControl,
    contentType,
    filters,
  };
}

function syncCommands(yaml: string): SyncCommand[] {
  const commands: SyncCommand[] = [];
  let index = 0;
  for (const script of extractRunScripts(yaml)) {
    for (const command of shellCommands(script)) {
      const sync = parseSync(command, index);
      index++;
      if (sync) commands.push(sync);
    }
  }
  return commands;
}

function normSource(source: string): string {
  return source.replace(/^\.\//, '').replace(/\/+$/, '');
}

function destKeyPrefix(dest: string): string {
  const withoutScheme = dest.replace(/^s3:\/\//, '');
  const slash = withoutScheme.indexOf('/');
  if (slash === -1) return '';
  return withoutScheme.slice(slash + 1).replace(/^\/+|\/+$/g, '');
}

/** Where this sync writes a dist-relative path, or null if it does not upload it. */
function objectKey(sync: SyncCommand, distRelative: string): string | null {
  const source = normSource(sync.source);
  const prefix = destKeyPrefix(sync.dest);
  let relative: string | null = null;

  if (source === 'dist') relative = distRelative;
  else if (source === 'dist/assets') {
    relative = distRelative.startsWith('assets/')
      ? distRelative.slice('assets/'.length)
      : null;
  } else if (source === `dist/${distRelative}`) {
    relative = distRelative.split('/').pop() ?? distRelative;
  }

  if (relative === null) return null;
  if (!filtersInclude(relative, sync.filters)) return null;

  const key = prefix ? `${prefix}/${relative}` : relative;
  return key.replace(/\/{2,}/g, '/');
}

function covers(sync: SyncCommand, distRelative: string): boolean {
  return objectKey(sync, distRelative) === distRelative;
}

function filtersInclude(relative: string, filters: Filter[]): boolean {
  let included = true;
  for (const filter of filters) {
    if (globMatch(filter.pattern, relative)) {
      included = filter.type === 'include';
    }
  }
  return included;
}

function globMatch(pattern: string, value: string): boolean {
  return globToRegExp(pattern).test(value);
}

function globToRegExp(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '*') {
      out += '.*';
      continue;
    }
    if (char === '?') {
      out += '.';
      continue;
    }
    if (char === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close > i + 1) {
        const body = pattern.slice(i + 1, close);
        const negated = body.startsWith('!');
        const chars = negated ? body.slice(1) : body;
        out += `[${negated ? '^' : ''}${escapeClass(chars)}]`;
        i = close;
        continue;
      }
    }
    out += escapeLiteral(char);
  }
  out += '$';
  return new RegExp(out);
}

function escapeLiteral(char: string): string {
  return /[\\^$+?.()|{}[\]]/.test(char) ? `\\${char}` : char;
}

function escapeClass(chars: string): string {
  return chars.replace(/[\\\]^-]/g, '\\$&');
}

function directives(cacheControl: string | null): string[] {
  if (!cacheControl) return [];
  return cacheControl
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
}

function isNoCache(cacheControl: string | null): boolean {
  const parts = directives(cacheControl);
  if (!parts.includes('no-cache')) return false;
  if (parts.includes('immutable')) return false;
  return parts.every((part) => {
    const maxAge = part.match(/^max-age=(\d+)$/);
    return !maxAge || Number(maxAge[1]) === 0;
  });
}

function isImmutableAssetCache(cacheControl: string | null): boolean {
  const parts = directives(cacheControl);
  return (
    parts.includes('public') &&
    parts.includes('immutable') &&
    parts.includes('max-age=31536000')
  );
}

function lastCovering(
  syncs: SyncCommand[],
  distRelative: string,
): SyncCommand | undefined {
  for (let i = syncs.length - 1; i >= 0; i--) {
    if (covers(syncs[i], distRelative)) return syncs[i];
  }
  return undefined;
}

function invalidationRunsAfterSyncs(yaml: string): boolean {
  const scripts = extractRunScripts(yaml);
  let lastSync = -1;
  let invalidation = -1;
  scripts.forEach((script, index) => {
    if (script.includes('aws s3 sync')) lastSync = index;
    if (script.includes('create-invalidation')) invalidation = index;
  });
  return invalidation !== -1 && invalidation > lastSync;
}

function checkDeployCacheHeaders(yaml: string): CacheCheck {
  const reasons: string[] = [];
  const syncs = syncCommands(yaml);
  const indexSync = lastCovering(syncs, 'index.html');
  const configSync = lastCovering(syncs, 'config.json');
  const assetSync = lastCovering(syncs, ASSET_OBJECT);

  if (!indexSync || !isNoCache(indexSync.cacheControl)) {
    reasons.push(
      'index.html must be uploaded with Cache-Control: no-cache (and no positive max-age)',
    );
  }
  if (!configSync || !isNoCache(configSync.cacheControl)) {
    reasons.push(
      'config.json must be uploaded with Cache-Control: no-cache (and no positive max-age)',
    );
  }
  if (!assetSync || !isImmutableAssetCache(assetSync.cacheControl)) {
    reasons.push(
      'dist/assets must be uploaded with Cache-Control: public, max-age=31536000, immutable',
    );
  }

  const firstAsset = syncs.find(
    (sync) => covers(sync, ASSET_OBJECT) && isImmutableAssetCache(sync.cacheControl),
  );
  const firstIndex = syncs.find((sync) => covers(sync, 'index.html'));
  if (!firstAsset || !firstIndex || firstAsset.index >= firstIndex.index) {
    reasons.push(
      'hashed assets must be uploaded before index.html and config.json',
    );
  }

  const deletesAssets = syncs.some(
    (sync) => sync.delete && covers(sync, ASSET_OBJECT) && !covers(sync, 'index.html'),
  );
  const deletesRoot = syncs.some(
    (sync) =>
      sync.delete &&
      normSource(sync.source) === 'dist' &&
      covers(sync, 'index.html') &&
      covers(sync, 'config.json') &&
      !covers(sync, ASSET_OBJECT),
  );
  if (!deletesAssets) {
    reasons.push(
      'stale hashed assets must still be removed (--delete on the asset sync)',
    );
  }
  if (!deletesRoot) {
    reasons.push(
      'stale files outside assets/ must still be removed (--delete on the root sync, without clobbering assets)',
    );
  }

  for (const file of ['index.html', 'config.json', ASSET_OBJECT]) {
    const sync = lastCovering(syncs, file);
    if (sync?.contentType) {
      reasons.push(
        `--content-type on the upload of ${file} would override per-file Content-Types`,
      );
    }
  }

  if (!/^ {2}verify:/m.test(yaml) || !yaml.includes('needs: verify')) {
    reasons.push('the deploy job must still depend on the verify gate');
  }
  if (!invalidationRunsAfterSyncs(yaml)) {
    reasons.push(
      'CloudFront invalidation must still run, and only after the S3 uploads',
    );
  }

  return { ok: reasons.length === 0, reasons };
}

function step(name: string, script: string): string {
  const body = script
    .split('\n')
    .map((line) => `          ${line}`)
    .join('\n');
  return `      - name: ${name}\n        run: |\n${body}\n`;
}

/** Join shell lines with trailing backslashes, except the last line. */
function continued(lines: string[]): string {
  return lines
    .map((line, index) => (index === lines.length - 1 ? line : `${line} \\`))
    .join('\n');
}

function assetStep(options?: {
  cacheControl?: string;
  flags?: string[];
}): string {
  const cacheControl =
    options?.cacheControl ?? 'public, max-age=31536000, immutable';
  const flags = options?.flags ?? ['--delete'];
  return step(
    'Deploy hashed assets to S3',
    continued([
      'aws s3 sync dist/assets/ "s3://example/assets/"',
      ...flags,
      `--cache-control "${cacheControl}"`,
    ]),
  );
}

function rootStep(options?: {
  cacheControl?: string;
  flags?: string[];
}): string {
  const cacheControl = options?.cacheControl ?? 'no-cache';
  const flags = options?.flags ?? ['--delete', '--exclude "assets/*"'];
  return step(
    'Deploy HTML, config, and other non-hashed files to S3',
    continued([
      'aws s3 sync dist/ "s3://example/"',
      ...flags,
      `--cache-control "${cacheControl}"`,
    ]),
  );
}

const ASSET_STEP = assetStep();
const ROOT_STEP = rootStep();

const INVALIDATION_STEP = step(
  'Invalidate CloudFront cache',
  [
    'aws cloudfront create-invalidation \\',
    '  --distribution-id DIST \\',
    '  --paths "/*"',
  ].join('\n'),
);

function workflow(...steps: string[]): string {
  return `name: Deploy Dashboard
jobs:
  verify:
    runs-on: ubuntu-24.04
  deploy:
    needs: verify
    steps:
${steps.join('\n')}
`;
}

describe('deploy-dashboard cache headers', () => {
  it('gives index.html and config.json no-cache and assets an immutable year cache, assets first', () => {
    const yaml = readFileSync(WORKFLOW_PATH, 'utf8');
    const result = checkDeployCacheHeaders(yaml);
    expect(result.reasons, result.reasons.join('\n')).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('accepts the same policy written as block scalars', () => {
    const result = checkDeployCacheHeaders(
      workflow(ASSET_STEP, ROOT_STEP, INVALIDATION_STEP),
    );
    expect(result.reasons, result.reasons.join('\n')).toEqual([]);
  });

  it('rejects publishing index.html before the hashed assets', () => {
    const result = checkDeployCacheHeaders(
      workflow(ROOT_STEP, ASSET_STEP, INVALIDATION_STEP),
    );
    expect(result.ok).toBe(false);
    expect(result.reasons.join('\n')).toMatch(/before index\.html/);
  });

  it('rejects a config.json upload that can be cached', () => {
    const result = checkDeployCacheHeaders(
      workflow(
        ASSET_STEP,
        rootStep({ cacheControl: 'public, max-age=3600' }),
        INVALIDATION_STEP,
      ),
    );
    expect(result.ok).toBe(false);
    expect(result.reasons.join('\n')).toMatch(/config\.json/);
    expect(result.reasons.join('\n')).toMatch(/index\.html/);
  });

  it('rejects hashed assets without an immutable year-long cache', () => {
    const result = checkDeployCacheHeaders(
      workflow(
        assetStep({ cacheControl: 'public, max-age=3600' }),
        ROOT_STEP,
        INVALIDATION_STEP,
      ),
    );
    expect(result.ok).toBe(false);
    expect(result.reasons.join('\n')).toMatch(/dist\/assets/);
  });

  it('rejects a later sync that rewrites asset cache headers', () => {
    const clobber = step(
      'Sync everything again',
      'aws s3 sync dist/ "s3://example/" --delete --cache-control "no-cache"',
    );
    const result = checkDeployCacheHeaders(
      workflow(ASSET_STEP, ROOT_STEP, clobber, INVALIDATION_STEP),
    );
    expect(result.ok).toBe(false);
    expect(result.reasons.join('\n')).toMatch(/dist\/assets/);
  });

  it('rejects dropping --delete from either sync', () => {
    const result = checkDeployCacheHeaders(
      workflow(
        assetStep({ flags: [] }),
        rootStep({ flags: ['--exclude "assets/*"'] }),
        INVALIDATION_STEP,
      ),
    );
    expect(result.ok).toBe(false);
    expect(result.reasons.join('\n')).toMatch(/hashed assets/);
    expect(result.reasons.join('\n')).toMatch(/outside assets/);
  });

  it('rejects a blanket Content-Type on the uploads', () => {
    const result = checkDeployCacheHeaders(
      workflow(
        assetStep({ flags: ['--delete', '--content-type "text/plain"'] }),
        ROOT_STEP,
        INVALIDATION_STEP,
      ),
    );
    expect(result.ok).toBe(false);
    expect(result.reasons.join('\n')).toMatch(/Content-Type/);
  });
});
