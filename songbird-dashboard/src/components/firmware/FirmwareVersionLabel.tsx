import type { ReactNode } from 'react';
import {
  firmwareSecondary,
  firmwareTooltip,
  parseFirmwareVersion,
  splitFirmwareText,
  type FirmwareVersionInfo,
} from '@/utils/firmwareVersion';

interface FirmwareVersionLabelProps {
  value: unknown;
  /** Word shown before the version. Device and activity rows use "Firmware". */
  noun?: string;
  /** Settings table cells already have a "Version" column header. */
  showNoun?: boolean;
  empty?: string;
}

function readFirmware(value: unknown): FirmwareVersionInfo | null {
  const direct = parseFirmwareVersion(value);
  if (direct) return direct;
  if (typeof value !== 'string') return null;
  const embedded = splitFirmwareText(value).find((part) => part.type === 'firmware');
  return embedded && embedded.type === 'firmware' ? embedded.info : null;
}

/**
 * Readable firmware label. Product and build are visible secondary text.
 * Org, description, and builder stay on the tooltip.
 */
export function FirmwareVersionLabel({
  value,
  noun = 'Firmware',
  showNoun = true,
  empty = '--',
}: FirmwareVersionLabelProps) {
  const info = readFirmware(value);
  if (!info) return <span>{empty}</span>;

  const secondary = firmwareSecondary(info);
  const title = firmwareTooltip(info);
  const label = showNoun && noun ? `${noun} ${info.version}` : info.version;

  return (
    <span title={title} className="break-words">
      <span className={showNoun ? 'text-foreground' : 'font-mono'}>{label}</span>
      {secondary ? <span className="text-muted-foreground"> · {secondary}</span> : null}
    </span>
  );
}

interface FirmwareMessageProps {
  text: string;
  noun?: string;
}

/**
 * Activity and health copy. Ordinary sentences stay as written. A firmware
 * dict anywhere in the string is rendered with FirmwareVersionLabel.
 */
export function FirmwareMessage({ text, noun = 'Firmware' }: FirmwareMessageProps) {
  const parts = splitFirmwareText(text);
  if (parts.length === 0) return null;

  const nodes: ReactNode[] = parts.map((part, index) => {
    if (part.type === 'text') return <span key={`t-${index}`}>{part.text}</span>;
    return <FirmwareVersionLabel key={`f-${index}`} value={part.info} noun={noun} />;
  });

  return <>{nodes}</>;
}
