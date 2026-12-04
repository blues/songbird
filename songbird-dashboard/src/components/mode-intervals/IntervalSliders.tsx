import { Slider } from '@/components/ui/slider';
import {
  INTERVAL_MAX_MINUTES,
  INTERVAL_MIN_MINUTES,
  LEGACY_GPS_SLIDER_MINUTES,
  LEGACY_SYNC_SLIDER_MINUTES,
  intervalReadout,
  intervalSliderMinutes,
} from './intervalControls';

interface IntervalSlidersProps {
  gps: unknown;
  sync: unknown;
  gpsDisabled?: boolean;
  syncDisabled?: boolean;
  onGpsChange: (minutes: number) => void;
  onSyncChange: (minutes: number) => void;
}

/**
 * Editable GPS and sync minute sliders (1–1440).
 * A missing or invalid stored value reads "Legacy" and is not a saved custom interval.
 */
export function IntervalSliders({
  gps,
  sync,
  gpsDisabled = false,
  syncDisabled = false,
  onGpsChange,
  onSyncChange,
}: IntervalSlidersProps) {
  return (
    <>
      <IntervalSlider
        label="GPS Interval"
        value={gps}
        fallback={LEGACY_GPS_SLIDER_MINUTES}
        disabled={gpsDisabled}
        hint="Applies in transit mode only."
        onChange={onGpsChange}
      />
      <IntervalSlider
        label="Sync Interval"
        value={sync}
        fallback={LEGACY_SYNC_SLIDER_MINUTES}
        disabled={syncDisabled}
        hint="Applies in transit and storage."
        onChange={onSyncChange}
      />
    </>
  );
}

function IntervalSlider({
  label,
  value,
  fallback,
  disabled,
  hint,
  onChange,
}: {
  label: string;
  value: unknown;
  fallback: number;
  disabled: boolean;
  hint: string;
  onChange: (minutes: number) => void;
}) {
  const readout = intervalReadout(value);

  return (
    <div className="space-y-2">
      <div className="flex justify-between text-sm">
        <span>{label}</span>
        <span className="font-medium">{readout}</span>
      </div>
      <Slider
        aria-label={label}
        aria-valuetext={readout}
        value={[intervalSliderMinutes(value, fallback)]}
        onValueChange={([minutes]) => onChange(minutes)}
        min={INTERVAL_MIN_MINUTES}
        max={INTERVAL_MAX_MINUTES}
        step={1}
        disabled={disabled}
      />
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}
