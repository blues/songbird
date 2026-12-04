/**
 * @file SongbirdNotecard.h
 * @brief Notecard communication interface for Songbird
 *
 * Provides thread-safe access to Notecard functionality including
 * hub configuration, note sending, GPS, and environment variables.
 *
 * Note: Functions do NOT acquire I2C mutex - caller must handle this.
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#ifndef SONGBIRD_NOTECARD_H
#define SONGBIRD_NOTECARD_H

#include <Arduino.h>
#include <Notecard.h>
#include "SongbirdConfig.h"
#include "SongbirdSchedule.h"

// Note: Template type macros (TFLOAT32, TUINT32, etc.) are defined in note.h
// which is included via Notecard.h

// =============================================================================
// Notecard Module Interface
// =============================================================================

/**
 * @brief Initialize the Notecard
 *
 * Must be called after I2C is initialized.
 * Caller must hold I2C mutex.
 *
 * @return true if Notecard initialized successfully
 */
bool notecardInit(void);

/**
 * @brief Check if Notecard is available
 *
 * @return true if Notecard was initialized successfully
 */
bool notecardIsAvailable(void);

/**
 * @brief Configure the Notecard for Songbird operation
 *
 * Programs hub.set, GPS, and tracking from a resolved schedule.
 * Caller must hold I2C mutex.
 *
 * @param schedule Result of notecardResolveSchedule() / notecardScheduleFor()
 * @return true if hub.set, card.location.mode, and tracking succeeded
 */
bool notecardConfigure(const NotecardSchedule* schedule);

/**
 * @brief Apply outbound, inbound, and the transit GPS period only
 *
 * Used when the mode is unchanged. Does not run Mojo, ODFU, triangulation,
 * voltage, or card.location.track, so an open _track.qo journey keeps going.
 * Caller must hold I2C mutex.
 *
 * @param schedule Resolved schedule for the current mode
 * @return true if the schedule requests succeeded
 */
bool notecardApplyIntervals(const NotecardSchedule* schedule);

/**
 * @brief Set up Note templates for bandwidth optimization
 *
 * Defines templates for track.qo, alert.qo, etc.
 * Should only be called once on cold boot.
 * Caller must hold I2C mutex.
 *
 * @return true if templates set successfully
 */
bool notecardSetupTemplates(void);

// =============================================================================
// Connection Status
// =============================================================================

/**
 * @brief Check if connected to Notehub
 *
 * Caller must hold I2C mutex.
 *
 * @return true if currently connected
 */
bool notecardIsConnected(void);

/**
 * @brief Wait for Notehub connection
 *
 * Blocks until connected or timeout.
 * Caller must hold I2C mutex.
 *
 * @param timeoutMs Maximum time to wait
 * @return true if connected, false on timeout
 */
bool notecardWaitConnection(uint32_t timeoutMs);

/**
 * @brief Force an immediate sync with Notehub
 *
 * Caller must hold I2C mutex.
 *
 * @return true if sync initiated
 */
bool notecardSync(void);

/**
 * @brief Check if a sync is currently in progress
 *
 * Caller must hold I2C mutex.
 *
 * @return true if sync in progress
 */
bool notecardIsSyncing(void);

// =============================================================================
// Note Operations
// =============================================================================

/**
 * @brief Send a tracking note to track.qo
 *
 * Caller must hold I2C mutex.
 *
 * @param data Sensor data to include in note
 * @param mode Current operating mode
 * @param forceSync If true, sync immediately regardless of mode (for mode changes)
 * @return true if note queued successfully
 */
bool notecardSendTrackNote(const SensorData* data, OperatingMode mode, bool forceSync = false);

/**
 * @brief Send an alert note to alert.qo
 *
 * Caller must hold I2C mutex.
 *
 * @param alert Alert data
 * @return true if note queued successfully
 */
bool notecardSendAlertNote(const Alert* alert);

/**
 * @brief Send a command acknowledgment to command_ack.qo
 *
 * Caller must hold I2C mutex.
 *
 * @param ack Command acknowledgment data
 * @return true if note queued successfully
 */
bool notecardSendCommandAck(const CommandAck* ack);

/**
 * @brief Send a health note to health.qo
 *
 * Caller must hold I2C mutex.
 *
 * @param health Health data
 * @return true if note queued successfully
 */
bool notecardSendHealthNote(const HealthData* health);

/**
 * @brief Send a shutdown note to health.qo with reason and voltage
 *
 * Called during PVD safe shutdown or brownout boot detection to record
 * the event in Notehub. Forces immediate sync.
 * Caller must hold I2C mutex.
 *
 * @param voltage  Battery voltage at time of shutdown (0 if unavailable)
 * @param reason   Short reason string: "pvd_low_battery", "boot_loop", etc.
 * @return true if note sent successfully
 */
bool notecardSendShutdownNote(float voltage, const char* reason);

// =============================================================================
// Command Reception
// =============================================================================

/**
 * @brief Check for and retrieve a pending command
 *
 * Checks command.qi for inbound commands.
 * Caller must hold I2C mutex.
 *
 * @param cmd Pointer to Command structure to fill
 * @return true if command retrieved, false if no commands pending
 */
bool notecardGetCommand(Command* cmd);

// =============================================================================
// Device Information
// =============================================================================

/**
 * @brief Get an instantaneous battery voltage and USB power status
 *
 * Requests card.voltage with now:true. Without that flag the Notecard
 * returns a trailing 15-minute average that can stay millivolt-flat while
 * the pack (and _log.qo) keeps moving.
 *
 * Caller must hold I2C mutex.
 *
 * @param usbPowered Output: true if device is USB powered (optional, can be NULL)
 * @return Battery voltage in volts, or 0 on error
 */
float notecardGetVoltage(bool* usbPowered);

/**
 * @brief Read instantaneous card.voltage, distinguishing failure from 0 V
 *
 * Caller must hold I2C mutex. On failure `volts` is 0 and the call returns
 * false so the caller does not treat a missed read as "on battery".
 *
 * @param volts Output voltage in volts (0 on failure)
 * @param usbPowered Output USB power state; only written on success
 * @return true when `value` was present and greater than 0
 */
bool notecardReadInstantVoltage(float* volts, bool* usbPowered);

/**
 * @brief Read the live Mojo / power-log voltage (card.power)
 *
 * This is the sample written to _log.qo. Returns 0 when Mojo is absent or
 * the request fails. Does not count as a Notecard error: power logging is
 * optional. Caller must hold I2C mutex.
 */
float notecardGetPowerLogVoltage(void);

/**
 * @brief Configure voltage monitoring for LiPo battery
 *
 * Sets the Notecard to use the LiPo discharge curve for accurate
 * battery percentage calculations. Also enables low battery alerts
 * with immediate sync to ensure warnings reach the cloud promptly.
 *
 * This should be called once at startup.
 *
 * Caller must hold I2C mutex.
 *
 * @return true if configured successfully
 */
bool notecardConfigureVoltage(void);

/**
 * @brief Configure Mojo power monitoring
 *
 * Enables or disables periodic Mojo power readings via card.power.
 * When enabled, readings are logged to _log.qo at mode-appropriate intervals.
 * Should be disabled when running on USB power (no battery to monitor).
 *
 * Caller must hold I2C mutex.
 *
 * @param enabled true to enable Mojo monitoring, false to disable
 * @param mode Current operating mode (affects reading interval when enabled)
 * @return true if configured successfully
 */
bool notecardConfigureMojo(bool enabled, OperatingMode mode);

/**
 * @brief Check for motion since last check
 *
 * Caller must hold I2C mutex.
 *
 * @return true if motion detected
 */
bool notecardGetMotion(void);

/**
 * @brief Configure motion sensitivity
 *
 * Caller must hold I2C mutex.
 *
 * @param sensitivity Motion sensitivity level
 * @return true if configured successfully
 */
bool notecardSetMotionSensitivity(MotionSensitivity sensitivity);

/**
 * @brief Get device serial number (from Notecard)
 *
 * Caller must hold I2C mutex.
 *
 * @param buffer Buffer to store serial number
 * @param bufferSize Size of buffer
 * @return true if retrieved successfully
 */
bool notecardGetSerial(char* buffer, size_t bufferSize);

// =============================================================================
// GPS/Location
// =============================================================================

/**
 * @brief Configure GPS mode from a resolved schedule
 *
 * Transit is periodic at schedule->gpsPeriodSec. Every other mode is off.
 * Caller must hold I2C mutex.
 *
 * @param schedule Result of notecardResolveSchedule() / notecardScheduleFor()
 * @return true if configured successfully
 */
bool notecardConfigureGPS(const NotecardSchedule* schedule);

/**
 * @brief Configure location tracking
 *
 * Enables card.location.track for autonomous GPS tracking in transit mode.
 * In transit mode, the Notecard will automatically record location to _track.qo
 * when motion is detected, with periodic heartbeat updates.
 *
 * For all other modes, tracking is disabled to conserve power.
 *
 * Caller must hold I2C mutex.
 *
 * @param mode Operating mode (tracking only enabled in transit)
 * @return true if configured successfully
 */
bool notecardConfigureTracking(OperatingMode mode);

/**
 * @brief Configure cell tower and Wi-Fi triangulation
 *
 * Enables location triangulation using cell towers and Wi-Fi access points.
 * This provides location data when GPS is disabled or unavailable,
 * with lower power consumption and faster time-to-fix than GPS.
 *
 * On Cell+WiFi Notecards, both wifi and cell triangulation are enabled.
 * Triangulation data is processed by Notehub and included in event metadata.
 *
 * Caller must hold I2C mutex.
 *
 * @return true if configured successfully
 */
bool notecardConfigureTriangulation(void);

/**
 * @brief Get current GPS status
 *
 * Caller must hold I2C mutex.
 *
 * @param hasLock Output: true if GPS has fix
 * @param lat Output: latitude (if hasLock)
 * @param lon Output: longitude (if hasLock)
 * @param timeSeconds Output: seconds since location acquired
 * @param isActive Output: true if GPS is active ({gps-active} in status)
 * @param hasSignal Output: true if GPS has satellite signal ({gps-signal} in status)
 * @return true if status retrieved
 */
bool notecardGetGPSStatus(bool* hasLock, double* lat, double* lon, uint32_t* timeSeconds, bool* isActive, bool* hasSignal);

/**
 * @brief Disable GPS to conserve power
 *
 * Used for GPS power management when device is in transit mode
 * and cannot acquire a GPS signal (penalty box).
 *
 * Caller must hold I2C mutex.
 *
 * @return true if GPS disabled successfully
 */
bool notecardDisableGPS(void);

/**
 * @brief Re-enable GPS for transit mode tracking
 *
 * Re-enables periodic GPS at the schedule's transit period. That is 60 s
 * when gps_interval_min is unset, otherwise gps_interval_min * 60.
 * Used after a retry interval when GPS was disabled due to penalty box.
 *
 * Caller must hold I2C mutex.
 *
 * @param schedule Transit schedule from notecardScheduleFor()
 * @return true if GPS enabled successfully
 */
bool notecardEnableTransitGPS(const NotecardSchedule* schedule);

// =============================================================================
// Environment Variables
// =============================================================================

/**
 * @brief Get an environment variable string
 *
 * Caller must hold I2C mutex.
 *
 * @param name Variable name
 * @param buffer Buffer to store value
 * @param bufferSize Size of buffer
 * @return true if variable found
 */
bool notecardEnvGet(const char* name, char* buffer, size_t bufferSize);

/**
 * @brief Get an environment variable as integer
 *
 * @param name Variable name
 * @param defaultValue Value to return if not found
 * @return Variable value or default
 */
int32_t notecardEnvGetInt(const char* name, int32_t defaultValue);

/**
 * @brief Get an environment variable as float
 *
 * @param name Variable name
 * @param defaultValue Value to return if not found
 * @return Variable value or default
 */
float notecardEnvGetFloat(const char* name, float defaultValue);

/**
 * @brief Get an environment variable as boolean
 *
 * @param name Variable name
 * @param defaultValue Value to return if not found
 * @return Variable value or default
 */
bool notecardEnvGetBool(const char* name, bool defaultValue);

/**
 * @brief Check if environment variables have been modified
 *
 * Compares against last known modification counter.
 * Caller must hold I2C mutex.
 *
 * @return true if variables have changed since last check
 */
bool notecardEnvModified(void);

// =============================================================================
// Sleep/Wake
// =============================================================================

/**
 * @brief Configure ATTN-based sleep
 *
 * Sets up card.attn for sleep with wake on timer, motion, or inbound commands.
 * Caller must hold I2C mutex.
 *
 * @param sleepSeconds Seconds to sleep (0 for no timer wake)
 * @param wakeOnMotion Enable motion wake
 * @param wakeOnCommand Enable wake on command.qi note
 * @param payload Optional payload to preserve (base64 encoded)
 * @param payloadSize Size of payload
 * @return true if configured successfully
 */
bool notecardConfigureSleep(uint32_t sleepSeconds,
                            bool wakeOnMotion,
                            bool wakeOnCommand,
                            const uint8_t* payload,
                            size_t payloadSize);

/**
 * @brief Enter sleep mode
 *
 * Device will lose power after this call.
 * Caller must hold I2C mutex.
 */
void notecardEnterSleep(void);

/**
 * @brief Get wake reason
 *
 * Call after wake to determine why device woke.
 * Caller must hold I2C mutex.
 *
 * @param timer Output: true if woke from timer
 * @param motion Output: true if woke from motion
 * @param command Output: true if woke from inbound command
 */
void notecardGetWakeReason(bool* timer, bool* motion, bool* command);

/**
 * @brief Read the Notecard clock (card.time)
 *
 * Caller must hold I2C mutex.
 *
 * @param epochOut Receives UNIX seconds, or 0 if the Notecard has no time
 * @return true if the request succeeded (epochOut may still be 0)
 */
bool notecardGetEpoch(uint32_t* epochOut);

/**
 * @brief Overwrite the single lock.dbx note with a lock/mode record
 *
 * Caller must hold I2C mutex. Uses notecardRequest().
 *
 * @param data Encoded record from lockPersistEncode()
 * @param len Length of data
 * @return true if the note was written
 */
bool notecardSaveLockRecord(const uint8_t* data, size_t len);

/**
 * Result of reading the single lock.dbx note.
 * ABSENT is {note-noexist} or {notefile-noexist}: a normal cold boot.
 * IO_ERROR is rsp == NULL, the Notecard not up yet, or any other note.get
 * error, and is retried once.
 */
typedef enum {
    NOTECARD_LOCK_LOAD_OK = 0,
    NOTECARD_LOCK_LOAD_ABSENT,
    NOTECARD_LOCK_LOAD_IO_ERROR
} NotecardLockLoadStatus;

/**
 * @brief Read the lock.dbx note into buffer
 *
 * Copies at most bufferSize decoded bytes. Does not delete the note.
 * Once the scheduler is running the caller must hold the I2C mutex.
 * setup() calls this before the scheduler starts, when no other task can
 * use the bus.
 *
 * On OK, *outLen is the decoded size (0 if the body was empty or not hex).
 * On ABSENT or IO_ERROR, *outLen is 0.
 */
NotecardLockLoadStatus notecardLoadLockRecord(uint8_t* buffer, size_t bufferSize,
                                               size_t* outLen);

// =============================================================================
// Error Handling
// =============================================================================

/**
 * @brief Get the number of Notecard errors since init
 *
 * @return Error count
 */
uint32_t notecardGetErrorCount(void);

/**
 * @brief Reset the error count
 */
void notecardResetErrorCount(void);

/**
 * @brief Get the Notecard instance (for advanced use)
 *
 * @return Pointer to Notecard instance
 */
Notecard* notecardGetInstance(void);

// =============================================================================
// Outboard DFU (ODFU) Support
// =============================================================================

/**
 * @brief Enable Outboard Device Firmware Update (ODFU)
 *
 * Configures the Notecard to receive firmware updates from Notehub and
 * flash them to the host MCU using the STM32 ROM bootloader.
 *
 * This enables over-the-air firmware updates without any host participation.
 * The Notecard handles downloading, verifying, and flashing the firmware.
 *
 * Caller must hold I2C mutex.
 *
 * @return true if ODFU enabled successfully
 */
bool notecardEnableODFU(void);

/**
 * @brief Report firmware version to Notehub
 *
 * Sends the current firmware version metadata to Notehub via dfu.status.
 * This allows Notehub to track which firmware version is running on the device.
 *
 * Caller must hold I2C mutex.
 *
 * @return true if version reported successfully
 */
bool notecardReportFirmwareVersion(void);

/**
 * @brief Build firmware version JSON string for dfu.status
 *
 * Creates a JSON string containing firmware metadata:
 * - org: Organization name
 * - product: Product name
 * - version: Semantic version
 * - ver_major, ver_minor, ver_patch: Version components
 * - description: Firmware description
 * - built: Build timestamp
 *
 * @param buffer Buffer to store JSON string
 * @param bufferSize Size of buffer
 * @return Length of JSON string, or 0 on error
 */
size_t notecardBuildVersionString(char* buffer, size_t bufferSize);

#endif // SONGBIRD_NOTECARD_H
