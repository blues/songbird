import { describe, expect, it } from 'vitest';
import { parseFirmwareVersion } from './firmwareVersion';

const host = {
  org: 'Blues Inc.',
  product: 'Songbird',
  description: 'Sales demo asset tracker',
  version: '1.2.3',
  ver_major: 1,
  ver_minor: 2,
  ver_patch: 3,
  built: 'Jan 1 2026',
  builder: 'platformio',
};

describe('parseFirmwareVersion', () => {
  it('parses a JSON string', () => {
    expect(parseFirmwareVersion(JSON.stringify(host))).toBe('1.2.3');
  });

  it('parses a single-quoted Python-dict string', () => {
    const raw =
      "{'org':'Blues Inc.', 'product':'Songbird', 'version':'1.2.3', 'built':'Jan 1 2026', 'ver_major':1, 'debug':True, 'beta':False, 'extra':None,}";
    expect(parseFirmwareVersion(raw)).toBe('1.2.3');
  });

  it('keeps an apostrophe inside a single-quoted value', () => {
    expect(
      parseFirmwareVersion("{'org':'Blues Inc.'s', 'product':'Songbird', 'version':'1.2.3'}"),
    ).toBe('1.2.3');
  });

  it('parses nested quotes and a version field that is itself a dict', () => {
    const raw =
      "{'org':'Blues Inc.', 'product':'Songbird', 'version':'4.5.6', 'description':'say \\'hi\\' and \"bye\"', 'meta':{'channel':'stable', 'ok':True}, 'retired':False, 'note':None}";
    expect(parseFirmwareVersion(raw)).toBe('4.5.6');

    const inner = "{'org':'Blues Inc.','product':'Songbird','version':'9.9.9','built':'May 1 2026'}";
    expect(parseFirmwareVersion(JSON.stringify({ version: inner }))).toBe('9.9.9');
  });

  it('parses an object, including a nested version object', () => {
    expect(
      parseFirmwareVersion({
        organization: 'Blues Inc.',
        built: 'Mar 1 2026',
        version: { version: '9.1.0', product: 'Notecard', ver_build: 17000 },
      }),
    ).toBe('9.1.0');
  });

  it('parses a plain version string', () => {
    expect(parseFirmwareVersion('  1.2.3  ')).toBe('1.2.3');
    expect(parseFirmwareVersion('notecard-7.2.2')).toBe('notecard-7.2.2');
    expect(parseFirmwareVersion('notecard-7.5.2.17004')).toBe('notecard-7.5.2.17004');
    expect(parseFirmwareVersion('1.7.17-reva')).toBe('1.7.17-reva');
  });

  it('returns null for garbage, missing version, and empty input', () => {
    expect(parseFirmwareVersion('{{{')).toBeNull();
    expect(parseFirmwareVersion('not a version')).toBeNull();
    expect(parseFirmwareVersion('{just braces}')).toBeNull();
    expect(parseFirmwareVersion("{'org':'Blues Inc.', 'product':'Songbird'}")).toBeNull();
    expect(parseFirmwareVersion('')).toBeNull();
    expect(parseFirmwareVersion('   ')).toBeNull();
    expect(parseFirmwareVersion(null)).toBeNull();
    expect(parseFirmwareVersion(undefined)).toBeNull();
    expect(parseFirmwareVersion([])).toBeNull();
    expect(parseFirmwareVersion(1.2)).toBeNull();
  });

  it('does not throw on hostile input and stays linear', () => {
    const throwing = {
      get version(): string {
        throw new Error('boom');
      },
    };
    const circular: Record<string, unknown> = {};
    circular.version = circular;

    const samples: unknown[] = [
      throwing,
      circular,
      "{'version':",
      "{'org':'Blues Inc.'s', 'version':'1.2.3', 'product':",
      '{'.repeat(2000) + "'version':'1.2.3'" + '}'.repeat(2000),
      "{'version':'" + '\\'.repeat(20000),
      "{'org':'" + 'A'.repeat(20000) + "', 'version':'9.9.9'}",
      "{'version':'1.2.3','debug':True,'beta':False,'extra':None,}",
    ];

    const started = Date.now();
    for (const sample of samples) {
      expect(() => parseFirmwareVersion(sample)).not.toThrow();
      parseFirmwareVersion(sample);
    }
    expect(Date.now() - started).toBeLessThan(1000);
    expect(parseFirmwareVersion(throwing)).toBeNull();
    expect(parseFirmwareVersion("{'version':")).toBeNull();
    expect(parseFirmwareVersion("{'org':'Blues Inc.'s', 'version':'1.2.3', 'product':")).toBe('1.2.3');
    expect(parseFirmwareVersion("{'org':'" + 'A'.repeat(20000) + "', 'version':'9.9.9'}")).toBe('9.9.9');
  });
});
