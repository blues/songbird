import { intervalPresetForMode } from './modeIntervals';

/**
 * Read-only GPS and sync rows for one operating mode.
 * The values come from the firmware schedule, not from stored env vars.
 */
export function ModeIntervalPreset({ mode }: { mode: string | null | undefined }) {
  const intervalPreset = intervalPresetForMode(mode);

  return (
    <>
      <div role="group" aria-label="GPS Interval" aria-disabled="true" className="space-y-1">
        <div className="flex justify-between text-sm">
          <span>GPS Interval</span>
          <span className="font-medium">{intervalPreset.gps}</span>
        </div>
        <p className="text-xs text-muted-foreground">{intervalPreset.gpsDetail}</p>
      </div>

      <div role="group" aria-label="Sync Interval" aria-disabled="true" className="space-y-1">
        <div className="flex justify-between text-sm">
          <span>Sync Interval</span>
          <span className="font-medium">{intervalPreset.sync}</span>
        </div>
        <p className="text-xs text-muted-foreground">{intervalPreset.syncDetail}</p>
      </div>
    </>
  );
}
