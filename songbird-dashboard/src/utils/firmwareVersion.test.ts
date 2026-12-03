import { describe, expect, it } from 'vitest';
import { parseFirmwareVersion, splitFirmwareText } from './firmwareVersion';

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
    expect(parseFirmwareVersion(JSON.stringify(host))).toEqual({
      version: '1.2.3',
      org: 'Blues Inc.',
      product: 'Songbird',
      description: 'Sales demo asset tracker',
      built: 'Jan 1 2026',
      builder: 'platformio',
      ver_major: 1,
      ver_minor: 2,
      ver_patch: 3,
    });
  });

  it('parses a single-quoted Python-dict string', () => {
    const raw =
      "{'org':'Blues Inc.', 'product':'Songbird', 'version':'1.2.3', 'built':'Jan 1 2026', 'ver_major':1, 'debug':True, 'beta':False, 'extra':None,}";
    expect(parseFirmwareVersion(raw)).toMatchObject({
      version: '1.2.3',
      org: 'Blues Inc.',
      product: 'Songbird',
      built: 'Jan 1 2026',
      ver_major: 1,
    });
  });

  it('parses nested objects and nested quotes', () => {
    const raw =
      "{'org':'Blues Inc.', 'product':'Songbird', 'version':'4.5.6', 'description':'say \\'hi\\' and \"bye\"', 'meta':{'channel':'stable', 'ok':True}, 'retired':False, 'note':None}";
    expect(parseFirmwareVersion(raw)).toMatchObject({
      version: '4.5.6',
      org: 'Blues Inc.',
      product: 'Songbird',
      description: 'say \'hi\' and "bye"',
    });
  });

  it('parses an object, including a nested version object and organization', () => {
    expect(
      parseFirmwareVersion({
        organization: 'Blues Inc.',
        built: 'Mar 1 2026',
        version: { version: '9.1.0', product: 'Notecard', ver_build: 17000 },
      }),
    ).toEqual({
      version: '9.1.0',
      org: 'Blues Inc.',
      product: 'Notecard',
      built: 'Mar 1 2026',
      ver_build: 17000,
    });
  });

  it('unwraps a version field that is itself a single-quoted dict', () => {
    const inner = "{'org':'Blues Inc.','product':'Songbird','version':'9.9.9','built':'May 1 2026'}";
    expect(parseFirmwareVersion(JSON.stringify({ version: inner }))).toMatchObject({
      version: '9.9.9',
      org: 'Blues Inc.',
      product: 'Songbird',
      built: 'May 1 2026',
    });
  });

  it('parses a plain version string', () => {
    expect(parseFirmwareVersion('  1.2.3  ')).toEqual({ version: '1.2.3' });
    expect(parseFirmwareVersion('notecard-7.2.2')).toEqual({ version: 'notecard-7.2.2' });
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

  it('does not throw on hostile input', () => {
    const throwing = {
      get version(): string {
        throw new Error('boom');
      },
    };
    expect(() => parseFirmwareVersion(throwing)).not.toThrow();
    expect(parseFirmwareVersion(throwing)).toBeNull();
    expect(() => parseFirmwareVersion("{'version':")).not.toThrow();
    expect(parseFirmwareVersion("{'version':")).toBeNull();
  });

  it('recovers version from a broken dict instead of keeping the raw string', () => {
    const broken = "{'org':'Blues Inc.', 'version':'1.2.3', 'product':";
    const parsed = parseFirmwareVersion(broken);
    expect(parsed).toMatchObject({
      version: '1.2.3',
      org: 'Blues Inc.',
    });
    expect(parsed?.version).not.toContain('{');
  });
});

describe('splitFirmwareText', () => {
  it('replaces a firmware dict inside an activity message and leaves prose', () => {
    const message =
      "Firmware update: {'org':'Blues Inc.', 'product':'Songbird', 'version':'1.2.3', 'built':'Jan 1 2026'}";
    const parts = splitFirmwareText(message);
    expect(parts).toEqual([
      { type: 'text', text: 'Firmware update: ' },
      {
        type: 'firmware',
        info: {
          version: '1.2.3',
          org: 'Blues Inc.',
          product: 'Songbird',
          built: 'Jan 1 2026',
        },
      },
    ]);
  });

  it('drops an unparsable firmware-looking dict', () => {
    const parts = splitFirmwareText("Health event: {'version':");
    expect(parts.map((part) => (part.type === 'text' ? part.text : part.info.version)).join('')).not.toContain(
      '{',
    );
  });
});
