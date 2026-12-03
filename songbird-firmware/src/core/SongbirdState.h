/**
 * @file SongbirdState.h
 * @brief State persistence interface for Songbird
 *
 * Lock and mode are stored in one Notecard lock.dbx note so they survive
 * a host reset. The rest of this struct is RAM only.
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#ifndef SONGBIRD_STATE_H
#define SONGBIRD_STATE_H

#include <Arduino.h>
#include "SongbirdConfig.h"

// =============================================================================
// State Structure
// =============================================================================

// Magic number to validate state data
#define STATE_MAGIC 0x534F4E47  // "SONG"
// STATE_VERSION bumped from 4 → 5 because:
//   - Added brownout detection fields (lastBootTimestamp, consecutiveBrownouts,
//     lastShutdownReason) to replace reserved[] placeholder.
//   - stateCalculateChecksum() now normalises padding before computing CRC,
//     so checksums computed by older firmware are no longer valid.
// These changes require a clean state reset on first boot after upgrade.
#define STATE_VERSION 5

/**
 * @brief Persistent state structure
 *
 * This structure is saved to Notecard payload before sleep
 * and restored after wake to maintain continuity.
 */
typedef struct {
    uint32_t magic;             // Magic number for validation
    uint8_t version;            // Structure version
    uint32_t bootCount;         // Number of boot cycles
    uint32_t lastSyncTime;      // Last successful sync (uptime ms)
    uint32_t lastGpsFixTime;    // Last GPS fix (uptime ms)
    float lastPressure;         // Previous pressure reading (for delta alerts)
    OperatingMode currentMode;  // Current operating mode
    uint8_t alertsSent;         // Bitmask of active alerts
    bool motionSinceLastReport; // Motion detected since last track note
    uint32_t uptimeAtSleep;     // Uptime when entering sleep
    uint32_t totalUptimeSec;    // Cumulative uptime across sleeps
    bool transitLocked;         // Transit lock is active (double-click engaged)
    OperatingMode preTransitMode; // Mode before transit lock was engaged
    bool demoLocked;            // Demo lock is active (triple-click engaged)
    OperatingMode preDemoMode;  // Mode before demo lock was engaged

    // GPS Power Management (Transit Mode)
    bool gpsPowerSaving;        // GPS is currently disabled for power saving
    bool gpsWasActive;          // GPS was active in last status check (for transition detection)
    uint32_t gpsActiveStartTime; // millis() when GPS became active without signal
    uint32_t lastGpsRetryTime;  // millis() when GPS was last re-enabled for retry

    // Brownout / Power Management (v5)
    uint32_t lastBootTimestamp;     // millis() at boot start (used for boot-loop detection)
    uint8_t consecutiveBrownouts;   // Number of back-to-back brownout resets
    char lastShutdownReason[16];    // "pvd", "brownout", "normal", "unknown"

    uint32_t checksum;          // CRC32 checksum
} SongbirdState;

// =============================================================================
// State Module Interface
// =============================================================================

/**
 * @brief Initialize state module
 *
 * Sets up default state values.
 */
void stateInit(void);

/**
 * @brief Get pointer to current state
 *
 * @return Pointer to state structure
 */
SongbirdState* stateGet(void);

/**
 * @brief Restore lock and mode from the Notecard lock.dbx note
 *
 * Overlays transitLocked, demoLocked, the pre-lock modes, and currentMode
 * when the record's magic, version, and card.time stamp all pass. Does not
 * restore the rest of SongbirdState and does not mark a warm boot:
 * notecardConfigure() still runs on this boot.
 *
 * Call stateInit() first. Caller must hold I2C, or be in setup() before
 * other tasks exist.
 *
 * @return true if a fresh record was applied
 */
bool stateRestore(void);

/**
 * @brief Flush a dirty lock/mode record, then arm card.attn sleep
 *
 * The sleep request does not carry the state struct. Lock and mode are
 * written to lock.dbx only when they have changed since the last successful
 * save. Caller must hold I2C mutex.
 *
 * @return true if the lock record is current and sleep was armed
 */
bool stateSave(void);

/**
 * @brief Write the lock/mode record if a change is still unsaved
 *
 * Caller must hold I2C mutex. A failed write leaves the change pending.
 *
 * @return true if nothing is pending, or the note was updated
 */
bool statePersistLocks(void);

/**
 * @brief True when lock or mode changed and the note has not been updated
 */
bool stateLockPersistPending(void);

/**
 * @brief True when this boot applied a fresh lock.dbx record
 *
 * Independent of stateIsWarmBoot(). Configuration is not skipped.
 */
bool stateLocksRestored(void);

/**
 * @brief Check if this is a warm boot (full state was restored)
 *
 * Lock restore does not set this. It stays false so a restored lock cannot
 * take the old warm-boot path.
 *
 * @return true if warm boot
 */
bool stateIsWarmBoot(void);

/**
 * @brief Increment boot count
 */
void stateIncrementBootCount(void);

/**
 * @brief Update last sync time
 */
void stateUpdateSyncTime(void);

/**
 * @brief Update last GPS fix time
 */
void stateUpdateGpsFixTime(void);

/**
 * @brief Update last pressure reading
 *
 * @param pressure Pressure in hPa
 */
void stateUpdateLastPressure(float pressure);

/**
 * @brief Set current operating mode
 *
 * @param mode New operating mode
 */
void stateSetMode(OperatingMode mode);

/**
 * @brief Set an alert as active
 *
 * @param alertFlag Alert flag to set (ALERT_FLAG_*)
 */
void stateSetAlert(uint8_t alertFlag);

/**
 * @brief Clear an alert
 *
 * @param alertFlag Alert flag to clear (ALERT_FLAG_*)
 */
void stateClearAlert(uint8_t alertFlag);

/**
 * @brief Get active alerts bitmask
 *
 * @return Alert flags bitmask
 */
uint8_t stateGetAlerts(void);

/**
 * @brief Signal that motion was detected. This flag is sticky — it is only
 * cleared by stateGetAndClearMotion(). Passing motion=false is intentionally
 * a no-op to prevent race conditions between detection and reporting.
 *
 * @param motion true to set the flag; false is intentionally ignored
 */
void stateSetMotion(bool motion);

/**
 * @brief Get and clear motion flag
 *
 * @return true if motion was detected
 */
bool stateGetAndClearMotion(void);

/**
 * @brief Prepare state for sleep
 *
 * Updates uptime counters before sleep.
 */
void statePrepareForSleep(void);

/**
 * @brief Get total uptime in seconds
 *
 * Includes time from previous wake cycles.
 *
 * @return Total uptime in seconds
 */
uint32_t stateGetTotalUptimeSec(void);

/**
 * @brief Get boot count
 *
 * @return Number of boot cycles
 */
uint32_t stateGetBootCount(void);

/**
 * @brief Get last pressure reading
 *
 * @return Pressure in hPa, or NAN if none
 */
float stateGetLastPressure(void);

/**
 * @brief Set transit lock state
 *
 * When locking, saves the previous mode so it can be restored.
 *
 * @param locked Whether transit lock is active
 * @param previousMode Mode to save (only used when locking)
 */
void stateSetTransitLock(bool locked, OperatingMode previousMode);

/**
 * @brief Check if transit lock is active
 *
 * @return true if transit lock is engaged
 */
bool stateIsTransitLocked(void);

/**
 * @brief Get the mode saved before transit lock was engaged
 *
 * @return The previous operating mode
 */
OperatingMode stateGetPreTransitMode(void);

/**
 * @brief Set demo lock state
 *
 * When locking, saves the previous mode so it can be restored.
 *
 * @param locked Whether demo lock is active
 * @param previousMode Mode to save (only used when locking)
 */
void stateSetDemoLock(bool locked, OperatingMode previousMode);

/**
 * @brief Check if demo lock is active
 *
 * @return true if demo lock is engaged
 */
bool stateIsDemoLocked(void);

/**
 * @brief Get the mode saved before demo lock was engaged
 *
 * @return The previous operating mode
 */
OperatingMode stateGetPreDemoMode(void);

/**
 * @brief Update lock indicator LED based on current lock state
 *
 * LED is ON when either transit lock or demo lock is engaged.
 */
void stateUpdateLockLED(void);

// =============================================================================
// GPS Power Management
// =============================================================================

/**
 * @brief Set GPS power saving state
 *
 * @param enabled true if GPS is in power-saving mode (disabled)
 */
void stateSetGpsPowerSaving(bool enabled);

/**
 * @brief Check if GPS is in power saving mode
 *
 * @return true if GPS is disabled for power saving
 */
bool stateIsGpsPowerSaving(void);

/**
 * @brief Set last GPS retry time
 *
 * @param time millis() timestamp when GPS was re-enabled
 */
void stateSetLastGpsRetryTime(uint32_t time);

/**
 * @brief Get last GPS retry time
 *
 * @return millis() timestamp when GPS was last re-enabled, or 0 if never
 */
uint32_t stateGetLastGpsRetryTime(void);

/**
 * @brief Set GPS active state for transition detection
 *
 * @param active true if GPS is currently active
 */
void stateSetGpsWasActive(bool active);

/**
 * @brief Get previous GPS active state
 *
 * @return true if GPS was active in previous check
 */
bool stateGetGpsWasActive(void);

/**
 * @brief Set GPS active start time
 *
 * @param time millis() timestamp when GPS became active
 */
void stateSetGpsActiveStartTime(uint32_t time);

/**
 * @brief Get GPS active start time
 *
 * @return millis() timestamp when GPS became active, or 0 if not tracking
 */
uint32_t stateGetGpsActiveStartTime(void);

// =============================================================================
// Brownout / Power Management
// =============================================================================

/**
 * @brief Set the last shutdown reason string
 *
 * @param reason Short string: "pvd", "brownout", "normal", "unknown"
 */
void stateSetShutdownReason(const char* reason);

/**
 * @brief Copy the last shutdown reason string into caller buffer
 *
 * Thread-safe: the copy is performed inside a critical section so composite
 * reads of the multi-byte reason buffer cannot race the setter.
 *
 * @param out Destination buffer
 * @param outSize Size of destination buffer
 */
void stateGetShutdownReason(char* out, size_t outSize);

/**
 * @brief Get the current operating mode (thread-safe)
 *
 * @return Current OperatingMode
 */
OperatingMode stateGetMode(void);

/**
 * @brief Increment the consecutive brownout counter
 */
void stateIncrementConsecutiveBrownouts(void);

/**
 * @brief Reset the consecutive brownout counter to zero
 */
void stateResetConsecutiveBrownouts(void);

/**
 * @brief Get the consecutive brownout count
 *
 * @return Number of back-to-back brownout resets
 */
uint8_t stateGetConsecutiveBrownouts(void);

/**
 * @brief Record the current boot timestamp (call at top of setup())
 */
void stateRecordBootTimestamp(void);

/**
 * @brief Get the boot timestamp recorded this session
 *
 * @return millis() value at time of boot, or 0 if not recorded
 */
uint32_t stateGetBootTimestamp(void);

// =============================================================================
// Checksum
// =============================================================================

/**
 * @brief Calculate CRC32 checksum of state
 *
 * @param state State structure
 * @return CRC32 checksum
 */
uint32_t stateCalculateChecksum(const SongbirdState* state);

/**
 * @brief Validate state checksum
 *
 * @param state State structure
 * @return true if checksum valid
 */
bool stateValidateChecksum(const SongbirdState* state);

#endif // SONGBIRD_STATE_H
