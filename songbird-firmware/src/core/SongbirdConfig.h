/**
 * @file SongbirdConfig.h
 * @brief Configuration constants, pin definitions, and type definitions for Songbird
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#ifndef SONGBIRD_CONFIG_H
#define SONGBIRD_CONFIG_H

#include <stdint.h>
#include <stdbool.h>

// =============================================================================
// Product Configuration
// =============================================================================

#ifndef PRODUCT_UID
#define PRODUCT_UID "com.blues.songbird"
#endif

#ifndef FIRMWARE_VERSION
#define FIRMWARE_VERSION "1.7.18"
#endif

// Firmware metadata for Outboard DFU (ODFU)
#define FIRMWARE_ORG        "Blues Inc."
#define FIRMWARE_PRODUCT    "Songbird"
#define FIRMWARE_DESCRIPTION "Sales demo asset tracker"

// Build information (set via build flags or defaults)
#ifndef BUILD_NUMBER
#define BUILD_NUMBER        "0"
#endif

#ifndef BUILD_TIMESTAMP
#define BUILD_TIMESTAMP     __DATE__ " " __TIME__
#endif

// DFU target architecture and ODFU mode. Both boards are STM32 hosts updated
// through the Notecard's ALT_DFU pins (Notecarrier CX, and the Rev A carrier).
#define DFU_TARGET          "stm32"
#define DFU_MODE            "altdfu" // Use ALT_DFU pins (for Notecarrier CX)

// =============================================================================
// Pin Definitions
// =============================================================================
//
// Two hardware targets share this firmware:
//   - Blues Cygnet / Notecarrier CX (STM32L433), the original Songbird build.
//   - Songbird Rev A carrier (STM32U575), selected by -DSONGBIRD_REVA, which
//     boards/songbird_reva.json sets. Pins come from SongbirdBoardRevA.h.
//
// LED_ON_LEVEL / LED_OFF_LEVEL and the LOCK_LED_* macros hide the polarity:
// the Cygnet LEDs are active high, every LED on Rev A is active low.

#ifdef SONGBIRD_REVA

#include "SongbirdBoardRevA.h"

#define BUTTON_PIN          BOARD_BUTTON_PIN
#define LED_PIN             BOARD_LED_RED_PIN       // LD1 red channel as the status LED
#define LED_ON_LEVEL        BOARD_LED_ON
#define LED_OFF_LEVEL       BOARD_LED_OFF
#define DEBUG_SERIAL_RX_PIN BOARD_CONSOLE_RX_PIN
#define DEBUG_SERIAL_TX_PIN BOARD_CONSOLE_TX_PIN

// Audio backend: timer PWM into the on-board transducer (no Qwiic buzzer).
#define SONGBIRD_AUDIO_PWM  1

#else // Blues Cygnet - STM32L433

#define BUTTON_PIN      PB9         // External panel mount button (D6)
#define BUTTON_PIN_ALT  USER_BTN    // Internal Cygnet button (PC13) as backup
#define LOCK_LED_PIN    PB13        // Panel mount button LED (D10)
#define LED_PIN         LED_BUILTIN // Built-in LED on Cygnet
#define LED_ON_LEVEL        HIGH
#define LED_OFF_LEVEL       LOW
#define DEBUG_SERIAL_RX_PIN PIN_VCP_RX
#define DEBUG_SERIAL_TX_PIN PIN_VCP_TX

#endif // SONGBIRD_REVA

// =============================================================================
// Debug Serial Configuration (STLink VCP)
// =============================================================================

// Serial is defined in main.cpp and exported here for all modules
#define SERIAL_BAUD 115200

#ifdef __cplusplus
#include <HardwareSerial.h>
extern HardwareSerial serialDebug;
#define DEBUG_SERIAL serialDebug
#endif

// =============================================================================
// I2C Configuration
// =============================================================================

#define BME280_I2C_ADDRESS      0x77    // SparkFun/Adafruit Qwiic default
#define NOTECARD_I2C_ADDRESS    0x17    // Notecard default address
#define QWIIC_BUZZER_ADDRESS    0x34    // SparkFun Qwiic Buzzer default

// =============================================================================
// FreeRTOS Task Configuration
// =============================================================================

// Task Priorities (higher number = higher priority)
// Range: 0 to (configMAX_PRIORITIES - 1) = 0 to 4
#define PRIORITY_ENV        1   // Lowest - config changes are not time-critical
#define PRIORITY_MAIN       2   // Normal - orchestration
#define PRIORITY_SENSOR     2   // Normal - periodic reads
#define PRIORITY_AUDIO      3   // Above normal - responsive audio
#define PRIORITY_COMMAND    3   // Above normal - responsive commands
#define PRIORITY_NOTECARD   4   // Highest - time-sensitive sync operations

// Task Stack Sizes (in words, not bytes - multiply by 4 for bytes)
#define STACK_MAIN          512     // 2KB
#define STACK_SENSOR        512     // 2KB
// AudioTask drives the Qwiic buzzer over I2C (Wire TX/RX buffers) and walks the
// melody tables via audioPlayEvent()/audioPlayTone(); 256 words (1KB) left very
// little headroom for that call chain plus any DEBUG_SERIAL printing. Bump to
// 384 words (1.5KB) to add margin without materially costing RAM. The stack
// high-water-mark check in tasksLogStackUsage() is DEBUG_MODE-only, so tight
// margins were not observable in production builds (M6).
#define STACK_AUDIO         384     // 1.5KB
#define STACK_COMMAND       512     // 2KB
#define STACK_NOTECARD      1024    // 4KB (Notecard library needs more)
#define STACK_ENV           512     // 2KB

// Queue Sizes
#define AUDIO_QUEUE_SIZE    8       // Audio events pending
#define NOTE_QUEUE_SIZE     16      // Outbound notes pending
#define CONFIG_QUEUE_SIZE   4       // Config updates pending

// =============================================================================
// Operating Modes
// =============================================================================

typedef enum {
    MODE_DEMO = 0,      // Fastest reporting, immediate sync
    MODE_TRANSIT = 1,   // Balanced reporting for active transit
    MODE_STORAGE = 2,   // Infrequent reporting for storage
    MODE_SLEEP = 3      // Minimal activity, motion wake only
} OperatingMode;

// What the host programs on the Notecard when gps_interval_min and
// sync_interval_min are absent. A present value (clamped to 1-1440 minutes)
// replaces the transit GPS period and the transit/storage outbound and
// inbound minutes. Demo and sleep ignore both intervals.
//
// demo:    hub.set continuous, sync now, outbound 1, inbound 1440,
//          duration 15. GPS off.
// transit: hub.set periodic, outbound 10, inbound 15.
//          GPS periodic every 60 s. sync_interval_min replaces outbound
//          and inbound. gps_interval_min * 60 replaces the GPS period.
// storage: hub.set periodic, outbound 60, inbound 60. GPS off.
//          sync_interval_min replaces outbound and inbound.
// sleep:   hub.set minimum. GPS off.

// =============================================================================
// Motion Sensitivity
// =============================================================================

typedef enum {
    MOTION_SENSITIVITY_LOW = 0,
    MOTION_SENSITIVITY_MEDIUM = 1,
    MOTION_SENSITIVITY_HIGH = 2
} MotionSensitivity;

// Notecard motion sensitivity values (card.motion)
#define MOTION_THRESHOLD_LOW        3.0     // Less sensitive
#define MOTION_THRESHOLD_MEDIUM     1.5     // Default
#define MOTION_THRESHOLD_HIGH       0.5     // More sensitive

// =============================================================================
// Alert Types
// =============================================================================

#define ALERT_TYPE_TEMP_HIGH        "temp_high"
#define ALERT_TYPE_TEMP_LOW         "temp_low"
#define ALERT_TYPE_HUMIDITY_HIGH    "humidity_high"
#define ALERT_TYPE_HUMIDITY_LOW     "humidity_low"
#define ALERT_TYPE_PRESSURE_DELTA   "pressure_change"
#define ALERT_TYPE_LOW_BATTERY      "low_battery"
#define ALERT_TYPE_MOTION           "motion"

// Alert bitmask for tracking which alerts have been sent
#define ALERT_FLAG_TEMP_HIGH        (1 << 0)
#define ALERT_FLAG_TEMP_LOW         (1 << 1)
#define ALERT_FLAG_HUMIDITY_HIGH    (1 << 2)
#define ALERT_FLAG_HUMIDITY_LOW     (1 << 3)
#define ALERT_FLAG_PRESSURE_DELTA   (1 << 4)
#define ALERT_FLAG_LOW_BATTERY      (1 << 5)
#define ALERT_FLAG_MOTION           (1 << 6)

// =============================================================================
// Notefile Names
// =============================================================================

#define NOTEFILE_TRACK      "track.qo"      // Outbound tracking data
#define NOTEFILE_ALERT      "alert.qo"      // Outbound alerts
#define NOTEFILE_COMMAND    "command.qi"    // Inbound commands
#define NOTEFILE_CMD_ACK    "command_ack.qo" // Outbound command acknowledgments
#define NOTEFILE_HEALTH     "health.qo"     // Outbound device health
// Local-only Notecard database. Not synced to Notehub. One note holds the
// lock/mode record so a host reset can read it back.
#define NOTEFILE_LOCK_STATE "lock.dbx"
#define NOTE_LOCK_STATE_ID  "state"

// =============================================================================
// Default Configuration Values
// =============================================================================

#define DEFAULT_MODE                    MODE_DEMO
#define DEFAULT_GPS_INTERVAL_MIN        5
#define DEFAULT_SYNC_INTERVAL_MIN       15
#define DEFAULT_HEARTBEAT_HOURS         24

// Alert thresholds
#define DEFAULT_TEMP_ALERT_HIGH_C       35.0f
#define DEFAULT_TEMP_ALERT_LOW_C        0.0f
#define DEFAULT_HUMIDITY_ALERT_HIGH     80.0f
#define DEFAULT_HUMIDITY_ALERT_LOW      20.0f
#define DEFAULT_PRESSURE_ALERT_DELTA    10.0f   // hPa change
#define DEFAULT_VOLTAGE_ALERT_LOW       3.4f    // Volts

// Motion
#define DEFAULT_MOTION_SENSITIVITY      MOTION_SENSITIVITY_MEDIUM
#define DEFAULT_MOTION_WAKE_ENABLED     true

// Audio
#define DEFAULT_AUDIO_ENABLED           true
#define DEFAULT_AUDIO_VOLUME            80      // 0-100
#define DEFAULT_AUDIO_ALERTS_ONLY       false

// Command & Control
#define DEFAULT_CMD_WAKE_ENABLED        true
#define DEFAULT_CMD_ACK_ENABLED         true
#define DEFAULT_LOCATE_DURATION_SEC     30

// Debug
#define DEFAULT_LED_ENABLED             true
#define DEFAULT_DEBUG_MODE              false

// GPS Power Management (Transit Mode)
// When enabled, monitors GPS activity and disables GPS if no signal within timeout
#define DEFAULT_GPS_POWER_SAVE_ENABLED  true
#define DEFAULT_GPS_SIGNAL_TIMEOUT_MIN  15      // Minutes to wait for GPS signal before disabling
#define DEFAULT_GPS_RETRY_INTERVAL_MIN  30      // Minutes between GPS retry attempts

// =============================================================================
// Brownout / PVD Power Management
// =============================================================================

// PVD threshold for safe shutdown early warning
// PWR_PVDLEVEL_6 = ~2.9V on both the STM32L4 and the STM32U5 (highest fixed threshold).
// The constant comes from the HAL power header, pulled in by Arduino.h.
#define PVD_SHUTDOWN_LEVEL          PWR_PVDLEVEL_6

// Boot-loop prevention: if BORRSTF resets occur this many times within the window,
// enter a low-power hold to allow battery/charger to recover
#define BOOT_LOOP_MAX_COUNT         3       // Max consecutive brownout boots before hold
#define BOOT_LOOP_WINDOW_SEC        30      // Window to consider boots "consecutive" (seconds)
#define BOOT_LOOP_HOLD_SEC          60      // Seconds to hold in low-power before retrying

// Safe shutdown: time budget for note queue drain during PVD shutdown
#define PVD_SHUTDOWN_NOTE_TIMEOUT_MS 4000  // ms total deadline for draining notes
#define PVD_QUEUE_DRAIN_LIMIT        3      // Max queued notes to flush before forced sleep

// Independent watchdog (IWDG) nominal timeout at 32 kHz LSI, prescaler 256.
// Both the STM32L433 (±5%) and the STM32U575 (DS13737 Table 84, undivided
// LSI characterized up to 33.6 kHz) put the fast end near 24.8 s.
// note-c's default request segment is 30 s and does not fit in that window.
// Songbird leaves that default alone. The I2C wait polls through NoteDelayMs,
// and the longest gap between those kicks is one 1000 ms library delay plus
// one 100 ms Wire timeout, about 1.1 s.
//
// Cygnet's long sleep is Notecard ATTN power-gating: host VDD is removed, so
// the IWDG stops with the core. Rev A stays powered and idles in Stop 2 for
// at most LP_MAX_STOP_TICKS (2 s). That slice is far under this window, and
// the U5 factory option byte leaves the counter running in Stop. This
// driver does not program option bytes.
#define WATCHDOG_TIMEOUT_MS          26000  // ~26 seconds at nominal LSI

// MainTask, and the PVD low-voltage spin, stop kicking when any task's last
// heartbeat is older than this. A task blocked in requestAndResponse is
// beaten by the Notecard delay hook on every poll, so this does not have to
// cover a whole 30 s segment. It is longer than a sliced wait
// (WATCHDOG_LIVENESS_SLICE_MS) and shorter than the fast-LSI window.
#define WATCHDOG_LIVENESS_PERIOD_MS  15000
#define WATCHDOG_LIVENESS_SLICE_MS   1000

// =============================================================================
// Task Intervals (milliseconds)
// =============================================================================

// Sensor read intervals per mode
#define SENSOR_INTERVAL_DEMO_MS         60000   // 60 seconds
#define SENSOR_INTERVAL_TRANSIT_MS      60000   // 1 minute
#define SENSOR_INTERVAL_STORAGE_MS      300000  // 5 minutes
#define SENSOR_INTERVAL_SLEEP_MS        0       // Disabled (wake-on-motion)

// Largest pressure change accepted between consecutive samples. Real
// barometric or altitude change is well under 10 hPa/min (a fast elevator is
// ~1 hPa per 8 m); a jump beyond this is a sensor fault (e.g. BME280 power-on
// value after a supply dip) and the sample is discarded rather than alerted on.
#define SENSOR_PRESSURE_JUMP_REJECT_HPA 50.0f
// The gate is only applied when the previous accepted sample is this recent.
// Beyond it (storage-mode 5 min interval x3, or a reboot) the baseline is
// treated as stale and the first sample is accepted unconditionally.
#define SENSOR_PRESSURE_GATE_MAX_GAP_MS (3 * SENSOR_INTERVAL_STORAGE_MS)

// pressure_change used to clear on the sample after it was sent, so any
// accepted reading more than DEFAULT_PRESSURE_ALERT_DELTA from the previous
// one re-armed the edge detector. A BME280 POR-band value that slips the
// 50 hPa gate (or a baseline oscillating inside that gate) then emits an
// alert.qo row every reading or every other reading, often with a constant
// alert_value. One physical event may produce at most one note per interval.
// This does not change the 10 hPa trip point.
#define SENSOR_PRESSURE_ALERT_COOLDOWN_MS (30UL * 60UL * 1000UL)

// The latch is held until the reading is this close to the sample that
// raised it and the cooldown above has elapsed. Kept below the 10 hPa trip
// so releasing the latch cannot itself satisfy the comparison against that
// same sample.
#define SENSOR_PRESSURE_ALERT_HYSTERESIS_HPA 2.0f

// humidity_high already latches until the reading falls this far below
// humidityAlertHigh. That latch does not survive a real sample in between:
// songbird-14 (dev:868531061584319) interleaved a constant compensated
// BME280 power-on humidity (~92.29% RH) with real ~37% readings, so each
// bad sample was a new crossing and alert.qo got one humidity_high per
// spike. One crossing may emit one note per quiet interval. The 80%
// default threshold is unchanged. bmeRawIsResetValue still drops the raw
// POR registers before they become a sample; this interval is what stops
// a reading that gets through from re-firing after the next real sample
// clears the latch. It does not reject a sustained high humidity.
#define SENSOR_HUMIDITY_ALERT_COOLDOWN_MS (30UL * 60UL * 1000UL)
#define SENSOR_HUMIDITY_ALERT_CLEAR_MARGIN_PCT 5.0f

// Command polling intervals per mode
#define COMMAND_POLL_DEMO_MS            1000    // 1 second (responsive)
#define COMMAND_POLL_TRANSIT_MS         30000   // 30 seconds
#define COMMAND_POLL_STORAGE_MS         60000   // 60 seconds
#define COMMAND_POLL_SLEEP_MS           0       // Disabled (wake handles)

// Max commands drained from command.qi in a single poll. notecardGetCommand()
// returns one note per call; without a drain loop a backlog of queued commands
// takes one poll interval each to clear (up to 60s apart in storage mode). Cap
// the per-poll drain so a flood of commands cannot monopolise the I2C bus or
// starve other CommandTask work (M7). Each iteration heartbeats before the
// I2C mutex wait (up to I2C_MUTEX_TIMEOUT_MS) so this many waits cannot let
// the 15s task-liveness gate go stale.
#define COMMAND_DRAIN_MAX_PER_POLL      8

// Environment variable polling
#define ENV_POLL_INTERVAL_MS            30000   // 30 seconds

// Notecard sync check interval
#define SYNC_CHECK_INTERVAL_MS          5000    // 5 seconds

// Main task loop interval
#define MAIN_LOOP_INTERVAL_MS           100     // 100ms

// Periodic health check interval (MainTask)
#define HEALTH_CHECK_INTERVAL_MS        60000   // Health check every 1 minute

// Sensor polling wait used when in sleep mode (sensors disabled, wake-on-motion)
#define SLEEP_MODE_SENSOR_WAIT_MS       60000   // Sensor polling interval in sleep mode

// =============================================================================
// Timeouts
// =============================================================================

#define I2C_MUTEX_TIMEOUT_MS            1000    // 1 second
#define NOTECARD_RESPONSE_TIMEOUT_MS    10000   // 10 seconds
#define GPS_FIX_TIMEOUT_MS              120000  // 2 minutes
#define NOTEHUB_CONNECT_TIMEOUT_MS      30000   // 30 seconds
#define SLEEP_COORDINATION_TIMEOUT_MS   5000    // 5 seconds

// =============================================================================
// Audio Configuration
// =============================================================================

#define BUZZER_DEFAULT_FREQUENCY        4000    // 4kHz resonant frequency
#define LOCATE_PAUSE_MS                 850     // Pause between locate beeps
#define TONE_GAP_MS                     50      // Gap between melody notes

// =============================================================================
// Configuration Structure
// =============================================================================

typedef struct {
    // Operating mode
    OperatingMode mode;

    // Timing (in minutes). The Set flags are true only when that env var
    // was present. Unset leaves the legacy hub.set / card.location schedule
    // in place; the numeric defaults are not programmed onto the Notecard.
    uint16_t gpsIntervalMin;
    bool gpsIntervalSet;
    uint16_t syncIntervalMin;
    bool syncIntervalSet;
    uint16_t heartbeatHours;

    // Alert thresholds
    float tempAlertHighC;
    float tempAlertLowC;
    float humidityAlertHigh;
    float humidityAlertLow;
    float pressureAlertDelta;
    float voltageAlertLow;

    // Motion
    MotionSensitivity motionSensitivity;
    bool motionWakeEnabled;

    // Audio
    bool audioEnabled;
    uint8_t audioVolume;        // 0-100
    bool audioAlertsOnly;

    // Command & Control
    bool cmdWakeEnabled;
    bool cmdAckEnabled;
    uint16_t locateDurationSec;

    // Debug
    bool ledEnabled;
    bool debugMode;

    // GPS Power Management (Transit Mode)
    bool gpsPowerSaveEnabled;       // Actively manage GPS power based on signal
    uint8_t gpsSignalTimeoutMin;    // Minutes to wait for GPS signal before disabling
    uint8_t gpsRetryIntervalMin;    // Minutes between GPS retry attempts
} SongbirdConfig;

// =============================================================================
// Sensor Data Structure
// =============================================================================

typedef struct {
    float temperature;      // Celsius
    float humidity;         // Percent (0-100)
    float pressure;         // hPa
    float voltage;          // Battery voltage (for alert checking, not sent in track.qo)
    bool motion;            // Motion detected since last read
    bool valid;             // Data is valid (sensor read succeeded)
    uint32_t timestamp;     // Unix timestamp
} SensorData;

// =============================================================================
// Alert Structure
// =============================================================================

typedef struct {
    const char* type;       // Alert type string
    float value;            // Measured value that triggered alert
    float threshold;        // Threshold that was exceeded
    char message[64];       // Human-readable message
} Alert;

// =============================================================================
// Command Structures
// =============================================================================

typedef enum {
    CMD_PING = 0,
    CMD_LOCATE,
    CMD_PLAY_MELODY,
    CMD_TEST_AUDIO,
    CMD_SET_VOLUME,
    CMD_UNLOCK,
    CMD_UNKNOWN
} CommandType;

typedef struct {
    CommandType type;
    char commandId[32];     // For acknowledgment tracking
    union {
        struct {
            uint16_t durationSec;
        } locate;
        struct {
            char melodyName[16];
        } playMelody;
        struct {
            uint16_t frequency;
            uint16_t durationMs;
        } testAudio;
        struct {
            uint8_t volume;
        } setVolume;
        struct {
            uint8_t lockType;   // 0=transit, 1=demo, 2=all
        } unlock;
    } params;
} Command;

typedef enum {
    CMD_STATUS_OK = 0,
    CMD_STATUS_ERROR,
    CMD_STATUS_IGNORED
} CommandStatus;

typedef struct {
    char commandId[32];
    CommandType type;
    CommandStatus status;
    char message[64];
} CommandAck;

// =============================================================================
// Health Data Structure
// =============================================================================

typedef struct {
    char firmwareVersion[16];
    uint32_t uptimeSec;
    uint32_t bootCount;
    uint32_t lastGpsFixSec;
    uint8_t sensorErrors;
    uint8_t notecardErrors;
} HealthData;

// =============================================================================
// Helper Macros
// =============================================================================

// Type-safe min/max/clamp using C++ inline templates.
// The old macro forms evaluated arguments multiple times, which was incorrect
// for arguments with side effects (e.g. MIN(getNextValue(), threshold) would
// call getNextValue() twice).  The macros below are kept for backward
// compatibility but now delegate to the templates — each argument is evaluated
// exactly once.
#ifdef __cplusplus
template<typename T>
inline T songbirdMin(T a, T b) { return (a < b) ? a : b; }

template<typename T>
inline T songbirdMax(T a, T b) { return (a > b) ? a : b; }

template<typename T>
inline T songbirdClamp(T x, T low, T high) {
    return songbirdMax(low, songbirdMin(x, high));
}

// Backward-compatible macros — no longer evaluate args multiple times.
// All three arguments are cast to the type of the first argument so that
// mixed-type calls (e.g. CLAMP(int32_t, int-literal, int-literal)) compile
// without ambiguous deduction errors.
#define MIN(a, b)         songbirdMin((a), static_cast<decltype(a)>(b))
#define MAX(a, b)         songbirdMax((a), static_cast<decltype(a)>(b))
#define CLAMP(x, lo, hi)  songbirdClamp((x), static_cast<decltype(x)>(lo), static_cast<decltype(x)>(hi))
#else
// Plain C fallback (should not be reached in this C++ project)
#define MIN(a, b) ((a) < (b) ? (a) : (b))
#define MAX(a, b) ((a) > (b) ? (a) : (b))
#define CLAMP(x, low, high) (MIN(MAX((x), (low)), (high)))
#endif

// Convert minutes to milliseconds
#define MINUTES_TO_MS(m) ((m) * 60UL * 1000UL)

// Convert hours to seconds
#define HOURS_TO_SEC(h) ((h) * 3600UL)

#endif // SONGBIRD_CONFIG_H
