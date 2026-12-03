/**
 * @file SongbirdBootReason.h
 * @brief Boot-cause values and the health-note reason for a reset
 *
 * Host-testable. No HAL or Arduino types.
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#ifndef SONGBIRD_BOOT_REASON_H
#define SONGBIRD_BOOT_REASON_H

typedef enum {
    BOOT_CAUSE_NORMAL = 0,  // Pin reset, power-on, or software reset
    BOOT_CAUSE_BROWNOUT,    // BOR (Brown-Out Reset) detected
    BOOT_CAUSE_WATCHDOG,    // Independent watchdog reset
    BOOT_CAUSE_UNKNOWN      // Could not determine
} BootCause;

/**
 * @brief Reason string for notecardSendShutdownNote after Notehub connects
 *
 * @return "brownout_reset", "watchdog_reset", or NULL when this boot
 *         should not emit a reset note.
 */
inline const char* powerResetNoteReason(BootCause cause) {
    switch (cause) {
        case BOOT_CAUSE_BROWNOUT: return "brownout_reset";
        case BOOT_CAUSE_WATCHDOG: return "watchdog_reset";
        default:                  return 0;
    }
}

#endif // SONGBIRD_BOOT_REASON_H
