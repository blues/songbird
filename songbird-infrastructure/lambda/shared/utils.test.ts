/**
 * Tests for shared utility helpers (parseIntParam, redact, safeStringify).
 *
 * The redact/safeStringify tests guard against sensitive data — the
 * Authorization JWT and request bodies — leaking into CloudWatch logs.
 */

import { describe, it, expect } from 'vitest';
import { parseIntParam, redact, safeStringify } from './utils';

describe('parseIntParam', () => {
  it('returns the parsed value', () => {
    expect(parseIntParam('42', 10)).toBe(42);
  });

  it('falls back to default on missing/invalid input', () => {
    expect(parseIntParam(undefined, 10)).toBe(10);
    expect(parseIntParam('abc', 10)).toBe(10);
    expect(parseIntParam('0', 10)).toBe(10);
    expect(parseIntParam('-5', 10)).toBe(10);
  });

  it('clamps to max when provided', () => {
    expect(parseIntParam('1000', 100, 500)).toBe(500);
    expect(parseIntParam('50', 100, 500)).toBe(50);
  });
});

describe('redact', () => {
  it('redacts the Authorization header (case-insensitive)', () => {
    const event = {
      headers: {
        Authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
        'content-type': 'application/json',
      },
    };
    const out = redact(event) as any;
    expect(out.headers.Authorization).toBe('[REDACTED]');
    expect(out.headers['content-type']).toBe('application/json');
  });

  it('redacts lower-cased authorization header key', () => {
    const out = redact({ headers: { authorization: 'Bearer abc.def.ghi' } }) as any;
    expect(out.headers.authorization).toBe('[REDACTED]');
  });

  it('redacts the Notehub ingest shared-secret header', () => {
    const event = {
      headers: {
        'X-Songbird-Ingest-Secret': 'super-secret-value',
        'content-type': 'application/json',
      },
    };
    const out = redact(event) as any;
    expect(out.headers['X-Songbird-Ingest-Secret']).toBe('[REDACTED]');
    expect(out.headers['content-type']).toBe('application/json');
    expect(safeStringify(event)).not.toContain('super-secret-value');
  });

  it('redacts a custom header whose name contains secret', () => {
    const out = redact({ headers: { 'x-custom-ingest-secret': 'abc123' } }) as any;
    expect(out.headers['x-custom-ingest-secret']).toBe('[REDACTED]');
  });

  it('redacts sensitive fields inside a JSON request-body string', () => {
    const event = {
      body: JSON.stringify({ ssid: 'HomeNetwork', password: 'hunter2', mode: 'demo' }),
    };
    const out = redact(event) as { body: string };
    expect(out.body).not.toContain('HomeNetwork');
    expect(out.body).not.toContain('hunter2');
    expect(out.body).toContain('[REDACTED]');
    expect(out.body).toContain('demo');
  });

  it('redacts sensitive body fields', () => {
    const body = {
      ssid: 'HomeNetwork',
      password: 'hunter2',
      secret: 'shhh',
      token: 'tok_123',
      normal: 'keep-me',
    };
    const out = redact(body) as any;
    expect(out.ssid).toBe('[REDACTED]');
    expect(out.password).toBe('[REDACTED]');
    expect(out.secret).toBe('[REDACTED]');
    expect(out.token).toBe('[REDACTED]');
    expect(out.normal).toBe('keep-me');
  });

  it('redacts nested sensitive fields', () => {
    const event = {
      body: { config: { wifi: ['ssid', 'pw'], api_key: 'sk-live-xyz' } },
    };
    const out = redact(event) as any;
    expect(out.body.config.wifi).toBe('[REDACTED]');
    expect(out.body.config.api_key).toBe('[REDACTED]');
  });

  it('masks inline Bearer tokens embedded in string values', () => {
    const out = redact('auth=Bearer eyJ0eXAiOiJKV1Q.abc.def rest') as string;
    expect(out).toContain('Bearer [REDACTED]');
    expect(out).not.toContain('eyJ0eXAiOiJKV1Q');
  });

  it('handles arrays without dropping non-sensitive entries', () => {
    const out = redact([{ password: 'x', name: 'a' }, { name: 'b' }]) as any[];
    expect(out[0].password).toBe('[REDACTED]');
    expect(out[0].name).toBe('a');
    expect(out[1].name).toBe('b');
  });

  it('passes through null, undefined, and primitives', () => {
    expect(redact(null)).toBeNull();
    expect(redact(undefined)).toBeUndefined();
    expect(redact(123)).toBe(123);
    expect(redact(true)).toBe(true);
  });

  it('does not mutate the original object', () => {
    const event = { headers: { Authorization: 'Bearer secret.jwt.token' } };
    redact(event);
    expect(event.headers.Authorization).toBe('Bearer secret.jwt.token');
  });

  it('fails closed when a JSON body cannot be parsed', () => {
    const body = '{"password":"hunter2-unparseable",}';
    const out = redact(body) as string;
    expect(out).toBe('[REDACTED: unparseable]');
    expect(out).not.toContain('hunter2-unparseable');
  });

  it('fails closed on deeply nested JSON instead of returning the raw body', () => {
    let node: unknown = { password: 'deep-secret-value', mode: 'buried' };
    for (let i = 0; i < 24; i++) node = { child: node };
    const event = {
      sn: 'songbird01',
      device: 'dev:abc',
      file: 'track.qo',
      mode: 'demo',
      path: '/ingest',
      method: 'POST',
      body: JSON.stringify(node),
    };
    const s = safeStringify(event);
    expect(s).not.toContain('deep-secret-value');
    expect(s).not.toContain('buried');
    expect(s).toContain('[REDACTED: too deep]');
    expect(s).toContain('songbird01');
    expect(s).toContain('dev:abc');
    expect(s).toContain('track.qo');
    expect(s).toContain('demo');
    expect(s).toContain('/ingest');
    expect(s).toContain('POST');
  });

  it('handles circular references without throwing', () => {
    const event: Record<string, unknown> = {
      sn: 'songbird01',
      device: 'dev:abc',
      file: 'track.qo',
      mode: 'transit',
      password: 'hunter2-circular',
    };
    event.self = event;
    expect(() => redact(event)).not.toThrow();
    const s = safeStringify(event);
    expect(() => JSON.parse(s)).not.toThrow();
    expect(s).not.toContain('hunter2-circular');
    expect(s).toContain('[Circular]');
    expect(s).toContain('songbird01');
    expect(s).toContain('dev:abc');
    expect(s).toContain('track.qo');
    expect(s).toContain('transit');
    expect(event.password).toBe('hunter2-circular');
  });

  it('redacts HTTP API cookies, rawQueryString secrets, and access_token URL params', () => {
    const event = {
      rawPath: '/devices/songbird01-bds',
      rawQueryString: 'mode=demo&access_token=super-token-value&sn=songbird01&file=track.qo',
      cookies: ['session=abc123secret', 'theme=dark'],
      path: '/devices/songbird01-bds',
      method: 'GET',
      device: 'dev:abc',
      note: 'see https://example.com/cb?access_token=url-token-value&file=track.qo&mode=storage',
    };
    const s = safeStringify(event);
    expect(s).not.toContain('super-token-value');
    expect(s).not.toContain('abc123secret');
    expect(s).not.toContain('theme=dark');
    expect(s).not.toContain('url-token-value');
    expect(s).toContain('access_token=[REDACTED]');
    expect(s).toContain('mode=demo');
    expect(s).toContain('songbird01');
    expect(s).toContain('track.qo');
    expect(s).toContain('storage');
    expect(s).toContain('/devices/songbird01-bds');
    expect(s).toContain('GET');
    expect(s).toContain('dev:abc');
  });

  it('redacts the _wifi positional credential array', () => {
    const positional = '["HomeSSID","p@ssw0rd"]';
    const body = JSON.stringify({
      environment_variables: { _wifi: positional, mode: 'demo' },
      sn: 'songbird01',
      device: 'dev:abc',
      file: 'env.dbs',
    });
    const s = safeStringify({ body, path: '/devices/songbird01-bds/wifi', method: 'PUT' });
    expect(s).not.toContain('HomeSSID');
    expect(s).not.toContain('p@ssw0rd');
    expect(s).toContain('demo');
    expect(s).toContain('songbird01');
    expect(s).toContain('dev:abc');
    expect(s).toContain('env.dbs');
    expect(s).toContain('PUT');

    const asArray = redact({ _wifi: ['HomeSSID', 'p@ssw0rd'], mode: 'storage' }) as {
      _wifi: string;
      mode: string;
    };
    expect(asArray._wifi).toBe('[REDACTED]');
    expect(asArray.mode).toBe('storage');
  });

  it('redacts whatever header name INGEST_SECRET_HEADER is set to', () => {
    const prev = process.env.INGEST_SECRET_HEADER;
    process.env.INGEST_SECRET_HEADER = 'x-notehub-route-key';
    try {
      const event = {
        headers: {
          'X-Notehub-Route-Key': 'route-key-value',
          'content-type': 'application/json',
        },
        sn: 'songbird01',
        device: 'dev:abc',
        file: 'track.qo',
        mode: 'demo',
        path: '/ingest',
        method: 'POST',
      };
      const out = redact(event) as {
        headers: Record<string, string>;
        sn: string;
      };
      expect(out.headers['X-Notehub-Route-Key']).toBe('[REDACTED]');
      expect(out.headers['content-type']).toBe('application/json');
      expect(out.sn).toBe('songbird01');
      const s = safeStringify(event);
      expect(s).not.toContain('route-key-value');
      expect(s).toContain('songbird01');
      expect(s).toContain('dev:abc');
      expect(s).toContain('track.qo');
      expect(s).toContain('demo');
      expect(s).toContain('/ingest');
      expect(s).toContain('POST');
    } finally {
      if (prev === undefined) delete process.env.INGEST_SECRET_HEADER;
      else process.env.INGEST_SECRET_HEADER = prev;
    }
  });
});

describe('safeStringify', () => {
  it('produces JSON with sensitive fields redacted', () => {
    const event = {
      headers: { Authorization: 'Bearer secret.jwt.token' },
      body: { password: 'hunter2' },
    };
    const s = safeStringify(event);
    expect(s).not.toContain('secret.jwt.token');
    expect(s).not.toContain('hunter2');
    expect(s).toContain('[REDACTED]');
  });

  it('honors the space argument for pretty-printing', () => {
    const s = safeStringify({ a: 1 }, 2);
    expect(s).toContain('\n');
  });
});
