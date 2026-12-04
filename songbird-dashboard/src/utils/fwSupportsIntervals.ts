import { parseFirmwareVersion } from '@/utils/firmwareVersion';

/**
 * Host firmware that honors `gps_interval_min` and `sync_interval_min`.
 * 1.7.18 is the first release that programs those Notehub env vars.
 * A suffix such as `-reva` is build metadata and is ignored, so
 * `1.7.18-reva` qualifies. A single leading `v` is ignored, so
 * `v1.7.18` qualifies too. Missing, empty, and unparseable values do not.
 *
 * The dashboard does not receive the raw `_session.qo` `firmware_host`
 * field. Ingest stores its parsed `version` on the device as
 * `firmware_version`, and that string (or the original host payload)
 * is what this accepts.
 */
const MIN_MAJOR = 1;
const MIN_MINOR = 7;
const MIN_PATCH = 18;

export function fwSupportsIntervals(firmwareHost: unknown): boolean {
  const version = hostVersion(firmwareHost);
  if (!version) return false;
  const parts = numericCore(version);
  if (!parts) return false;

  const minimum = [MIN_MAJOR, MIN_MINOR, MIN_PATCH];
  const length = Math.max(parts.length, minimum.length);
  for (let i = 0; i < length; i++) {
    const got = parts[i] ?? 0;
    const need = minimum[i] ?? 0;
    if (got > need) return true;
    if (got < need) return false;
  }
  return true;
}

function hostVersion(firmwareHost: unknown): string | null {
  const info = parseFirmwareVersion(firmwareHost);
  const version = info?.version?.trim();
  return version ? version : null;
}

/**
 * `1.7.18-reva` and `1.7.18+build` both compare as 1.7.18.
 * A single leading `v` or `V` is decoration, not a numeric component.
 */
function numericCore(version: string): number[] | null {
  const core = version.split(/[-+]/, 1)[0]?.trim().replace(/^[vV]/, '') ?? '';
  if (!core) return null;
  const pieces = core.split('.');
  if (pieces.length === 0 || pieces.some((piece) => !/^\d+$/.test(piece))) return null;
  return pieces.map((piece) => Number(piece));
}
