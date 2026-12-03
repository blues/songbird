/**
 * @file SongbirdState.cpp
 * @brief State persistence implementation
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#include "SongbirdState.h"
#include "SongbirdNotecard.h"
#include "SongbirdLockPersist.h"
#include <string.h>
#include <STM32FreeRTOS.h>

// =============================================================================
// Module State
// =============================================================================

static SongbirdState s_state;
static bool s_warmBoot = false;
static bool s_locksRestored = false;
static bool s_restoreIoFailed = false;
static LockPersistDirtyState s_lockDirty;
static uint32_t s_persistedEpoch = 0;
static uint32_t s_bootStartTime = 0;

// Called with the critical section already held.
static void lockPersistMarkDirty(void) {
    lockPersistDirtyMark(&s_lockDirty);
}

// =============================================================================
// Initialization
// =============================================================================

void stateInit(void) {
    memset(&s_state, 0, sizeof(s_state));

    s_state.magic = STATE_MAGIC;
    s_state.version = STATE_VERSION;
    s_state.bootCount = 1;
    s_state.lastSyncTime = 0;
    s_state.lastGpsFixTime = 0;
    s_state.lastPressure = NAN;
    s_state.currentMode = MODE_DEMO;
    s_state.alertsSent = 0;
    s_state.motionSinceLastReport = false;
    s_state.uptimeAtSleep = 0;
    s_state.totalUptimeSec = 0;
    s_state.transitLocked = false;
    s_state.preTransitMode = MODE_DEMO;
    s_state.demoLocked = false;
    s_state.preDemoMode = MODE_DEMO;

    // GPS Power Management
    s_state.gpsPowerSaving = false;
    s_state.gpsWasActive = false;
    s_state.gpsActiveStartTime = 0;
    s_state.lastGpsRetryTime = 0;

    // Brownout / Power Management
    s_state.lastBootTimestamp = 0;
    s_state.consecutiveBrownouts = 0;
    strncpy(s_state.lastShutdownReason, "unknown", sizeof(s_state.lastShutdownReason) - 1);
    s_state.lastShutdownReason[sizeof(s_state.lastShutdownReason) - 1] = '\0';

    s_bootStartTime = millis();
    s_warmBoot = false;
    s_locksRestored = false;
    s_restoreIoFailed = false;
    s_persistedEpoch = 0;
    lockPersistDirtyInit(&s_lockDirty);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[State] Initialized with defaults");
    #endif
}

SongbirdState* stateGet(void) {
    return &s_state;
}

// =============================================================================
// State Persistence
// =============================================================================

bool stateRestore(void) {
    uint8_t buffer[sizeof(LockPersistRecord)];
    size_t size = 0;
    NotecardLockLoadStatus loaded = notecardLoadLockRecord(buffer, sizeof(buffer), &size);

    // A failed card.time is a transport error, not "the clock is zero".
    // Only a successful read that reports 0 may overwrite a locked record.
    bool ioError = (loaded == NOTECARD_LOCK_LOAD_IO_ERROR);
    uint32_t nowEpoch = 0;
    if (!ioError && loaded == NOTECARD_LOCK_LOAD_OK) {
        if (!notecardGetEpoch(&nowEpoch)) {
            ioError = true;
        }
    }

    LockPersistRecord restored;
    LockRestoreAction action = lockPersistDecideRestore(
        ioError,
        loaded == NOTECARD_LOCK_LOAD_OK,
        buffer,
        size,
        nowEpoch,
        LOCK_PERSIST_MAX_AGE_SEC,
        LOCK_PERSIST_MAX_FUTURE_SEC,
        &restored);

    if (action == LOCK_RESTORE_APPLY) {
        taskENTER_CRITICAL();
        s_state.currentMode = (OperatingMode)restored.mode;
        s_state.transitLocked = restored.transitLocked != 0;
        s_state.demoLocked = restored.demoLocked != 0;
        s_state.preTransitMode = (OperatingMode)restored.preTransitMode;
        s_state.preDemoMode = (OperatingMode)restored.preDemoMode;
        s_locksRestored = true;
        s_restoreIoFailed = false;
        s_persistedEpoch = restored.savedAtEpoch;
        // Not a warm boot. MainTask still runs notecardConfigure() and templates.
        s_warmBoot = false;
        // A lock held long enough to be near the 7-day limit is rewritten
        // with a fresh stamp. The fields just applied stay as they are.
        if (lockPersistRefreshDue(s_state.transitLocked, s_state.demoLocked,
                                  s_persistedEpoch, nowEpoch,
                                  LOCK_PERSIST_REFRESH_SEC)) {
            lockPersistMarkDirty();
        }
        taskEXIT_CRITICAL();

        stateUpdateLockLED();

        #ifdef DEBUG_MODE
        DEBUG_SERIAL.print("[State] Restored lock/mode ");
        DEBUG_SERIAL.print((int)s_state.currentMode);
        DEBUG_SERIAL.print(" transit=");
        DEBUG_SERIAL.print(s_state.transitLocked ? "1" : "0");
        DEBUG_SERIAL.print(" demo=");
        DEBUG_SERIAL.println(s_state.demoLocked ? "1" : "0");
        #endif
        return true;
    }

    taskENTER_CRITICAL();
    s_locksRestored = false;
    s_restoreIoFailed = (action == LOCK_RESTORE_IO_ERROR);
    // Valid record, unusable stamp: replace the note with the cold-boot
    // state already in RAM. A missing or corrupt note is left as it is.
    if (action == LOCK_RESTORE_REJECT_OVERWRITE) {
        lockPersistMarkDirty();
    }
    taskEXIT_CRITICAL();

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println(s_restoreIoFailed ? "[State] Lock read failed"
                                           : "[State] No usable lock record");
    #endif
    return false;
}

bool statePersistLocks(void) {
    taskENTER_CRITICAL();
    if (!s_lockDirty.dirty) {
        taskEXIT_CRITICAL();
        return true;
    }
    uint32_t gen = s_lockDirty.generation;
    taskEXIT_CRITICAL();

    LockPersistRecord rec;
    memset(&rec, 0, sizeof(rec));
    rec.magic = LOCK_PERSIST_MAGIC;
    rec.version = LOCK_PERSIST_VERSION;

    uint32_t nowEpoch = 0;
    if (!notecardGetEpoch(&nowEpoch)) {
        nowEpoch = 0;
    }

    // Another task may have changed lock or mode while card.time was in
    // flight. Don't write this snapshot over the newer one.
    uint32_t stamp = 0;
    taskENTER_CRITICAL();
    if (!s_lockDirty.dirty || s_lockDirty.generation != gen) {
        taskEXIT_CRITICAL();
        return false;
    }
    bool transitLocked = s_state.transitLocked;
    bool demoLocked = s_state.demoLocked;
    if (!lockPersistStampForSave(transitLocked, demoLocked, nowEpoch, &stamp)) {
        taskEXIT_CRITICAL();
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[State] Lock save deferred; card.time unavailable");
        #endif
        return false;
    }
    rec.mode = (uint8_t)s_state.currentMode;
    rec.transitLocked = transitLocked ? 1 : 0;
    rec.demoLocked = demoLocked ? 1 : 0;
    rec.preTransitMode = (uint8_t)s_state.preTransitMode;
    rec.preDemoMode = (uint8_t)s_state.preDemoMode;
    rec.savedAtEpoch = stamp;
    taskEXIT_CRITICAL();

    uint8_t raw[sizeof(LockPersistRecord)];
    size_t n = lockPersistEncode(raw, sizeof(raw), &rec);
    if (n == 0 || !notecardSaveLockRecord(raw, n)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[State] Lock save failed");
        #endif
        return false;
    }

    taskENTER_CRITICAL();
    // A lock or mode change during the Notecard write stays pending.
    if (lockPersistDirtyClear(&s_lockDirty, gen)) {
        s_persistedEpoch = stamp;
    }
    taskEXIT_CRITICAL();

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[State] Lock record saved");
    #endif
    return true;
}

bool stateLockPersistPending(void) {
    taskENTER_CRITICAL();
    bool pending = s_lockDirty.dirty;
    taskEXIT_CRITICAL();
    return pending;
}

bool stateLockRestoreIoFailed(void) {
    taskENTER_CRITICAL();
    bool failed = s_restoreIoFailed;
    taskEXIT_CRITICAL();
    return failed;
}

void stateConsiderLockRefresh(uint32_t nowEpoch) {
    taskENTER_CRITICAL();
    if (lockPersistRefreshDue(s_state.transitLocked, s_state.demoLocked,
                              s_persistedEpoch, nowEpoch,
                              LOCK_PERSIST_REFRESH_SEC)) {
        lockPersistMarkDirty();
    }
    taskEXIT_CRITICAL();
}

bool stateLocksRestored(void) {
    taskENTER_CRITICAL();
    bool restored = s_locksRestored;
    taskEXIT_CRITICAL();
    return restored;
}

bool stateSave(void) {
    // Uptime accounting for this wake. The counters themselves are not
    // written to the Notecard; only lock and mode are.
    statePrepareForSleep();

    bool persisted = statePersistLocks();

    // Arm ATTN sleep without attaching the state struct. The previous
    // payload was the raw struct passed as a C string, which truncated
    // at the first zero byte.
    bool armed = notecardConfigureSleep(
        0,      // Sleep duration handled elsewhere
        false,  // Motion wake handled elsewhere
        false,  // Command wake handled elsewhere
        NULL,
        0
    );

    #ifdef DEBUG_MODE
    if (armed) {
        DEBUG_SERIAL.println("[State] Sleep armed");
    } else {
        DEBUG_SERIAL.println("[State] Failed to arm sleep");
    }
    #endif

    return persisted && armed;
}

bool stateIsWarmBoot(void) {
    return s_warmBoot;
}

// =============================================================================
// State Updates
// =============================================================================

void stateIncrementBootCount(void) {
    taskENTER_CRITICAL();
    s_state.bootCount++;
    taskEXIT_CRITICAL();
}

void stateUpdateSyncTime(void) {
    taskENTER_CRITICAL();
    s_state.lastSyncTime = millis();
    taskEXIT_CRITICAL();
}

void stateUpdateGpsFixTime(void) {
    taskENTER_CRITICAL();
    s_state.lastGpsFixTime = millis();
    taskEXIT_CRITICAL();
}

void stateUpdateLastPressure(float pressure) {
    taskENTER_CRITICAL();
    s_state.lastPressure = pressure;
    taskEXIT_CRITICAL();
}

void stateSetMode(OperatingMode mode) {
    taskENTER_CRITICAL();
    if (s_state.currentMode != mode) {
        s_state.currentMode = mode;
        lockPersistMarkDirty();
    }
    taskEXIT_CRITICAL();
}

void stateSetAlert(uint8_t alertFlag) {
    taskENTER_CRITICAL();
    s_state.alertsSent |= alertFlag;
    taskEXIT_CRITICAL();
}

void stateClearAlert(uint8_t alertFlag) {
    taskENTER_CRITICAL();
    s_state.alertsSent &= ~alertFlag;
    taskEXIT_CRITICAL();
}

uint8_t stateGetAlerts(void) {
    taskENTER_CRITICAL();
    uint8_t alerts = s_state.alertsSent;
    taskEXIT_CRITICAL();
    return alerts;
}

void stateSetMotion(bool motion) {
    taskENTER_CRITICAL();
    if (motion) {
        // Sticky flag — only cleared by stateGetAndClearMotion()
        s_state.motionSinceLastReport = true;
    }
    // Intentional: passing false is a no-op to prevent race conditions
    // between motion detection and reporting.
    taskEXIT_CRITICAL();
}

bool stateGetAndClearMotion(void) {
    taskENTER_CRITICAL();
    bool motion = s_state.motionSinceLastReport;
    s_state.motionSinceLastReport = false;
    taskEXIT_CRITICAL();
    return motion;
}

void statePrepareForSleep(void) {
    taskENTER_CRITICAL();
    // Calculate uptime for this wake cycle
    uint32_t currentUptime = (millis() - s_bootStartTime) / 1000;
    s_state.uptimeAtSleep = millis();
    s_state.totalUptimeSec += currentUptime;
    taskEXIT_CRITICAL();
}

uint32_t stateGetTotalUptimeSec(void) {
    taskENTER_CRITICAL();
    // Current session uptime + accumulated from previous sessions
    uint32_t currentSession = (millis() - s_bootStartTime) / 1000;
    uint32_t total = s_state.totalUptimeSec + currentSession;
    taskEXIT_CRITICAL();
    return total;
}

uint32_t stateGetBootCount(void) {
    taskENTER_CRITICAL();
    uint32_t count = s_state.bootCount;
    taskEXIT_CRITICAL();
    return count;
}

float stateGetLastPressure(void) {
    taskENTER_CRITICAL();
    float pressure = s_state.lastPressure;
    taskEXIT_CRITICAL();
    return pressure;
}

void stateSetTransitLock(bool locked, OperatingMode previousMode) {
    taskENTER_CRITICAL();
    bool changed = (s_state.transitLocked != locked);
    s_state.transitLocked = locked;
    if (locked && s_state.preTransitMode != previousMode) {
        s_state.preTransitMode = previousMode;
        changed = true;
    }
    if (changed) {
        lockPersistMarkDirty();
    }
    taskEXIT_CRITICAL();
}

bool stateIsTransitLocked(void) {
    taskENTER_CRITICAL();
    bool locked = s_state.transitLocked;
    taskEXIT_CRITICAL();
    return locked;
}

OperatingMode stateGetPreTransitMode(void) {
    taskENTER_CRITICAL();
    OperatingMode mode = s_state.preTransitMode;
    taskEXIT_CRITICAL();
    return mode;
}

void stateSetDemoLock(bool locked, OperatingMode previousMode) {
    taskENTER_CRITICAL();
    bool changed = (s_state.demoLocked != locked);
    s_state.demoLocked = locked;
    if (locked && s_state.preDemoMode != previousMode) {
        s_state.preDemoMode = previousMode;
        changed = true;
    }
    if (changed) {
        lockPersistMarkDirty();
    }
    taskEXIT_CRITICAL();
}

bool stateIsDemoLocked(void) {
    taskENTER_CRITICAL();
    bool locked = s_state.demoLocked;
    taskEXIT_CRITICAL();
    return locked;
}

OperatingMode stateGetPreDemoMode(void) {
    taskENTER_CRITICAL();
    OperatingMode mode = s_state.preDemoMode;
    taskEXIT_CRITICAL();
    return mode;
}

void stateUpdateLockLED(void) {
    taskENTER_CRITICAL();
    bool transitLocked = s_state.transitLocked;
    bool demoLocked = s_state.demoLocked;
    taskEXIT_CRITICAL();
    bool lockActive = transitLocked || demoLocked;
    (void)lockActive;   // only read in some build configurations

    #ifdef SONGBIRD_REVA
    // The button has a red and a green LED under one diffusing cap, and shows
    // the dashboard's badge colours: Transit Lock amber (red + green), Demo
    // Lock green. Transit wins if both are set. Outputs are active low.
    bool red = transitLocked;
    bool green = transitLocked || demoLocked;
    digitalWrite(BOARD_BTN_LED_RED_PIN, red ? BOARD_LED_ON : BOARD_LED_OFF);
    digitalWrite(BOARD_BTN_LED_GREEN_PIN, green ? BOARD_LED_ON : BOARD_LED_OFF);
    #else
    // Note: LED is active-high (GPIO HIGH = LED on)
    digitalWrite(LOCK_LED_PIN, lockActive ? HIGH : LOW);
    #endif

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[State] Lock LED: ");
    DEBUG_SERIAL.println(lockActive ? "ON" : "OFF");
    #endif
}

// =============================================================================
// GPS Power Management
// =============================================================================

void stateSetGpsPowerSaving(bool enabled) {
    taskENTER_CRITICAL();
    s_state.gpsPowerSaving = enabled;
    taskEXIT_CRITICAL();
}

bool stateIsGpsPowerSaving(void) {
    taskENTER_CRITICAL();
    bool saving = s_state.gpsPowerSaving;
    taskEXIT_CRITICAL();
    return saving;
}

void stateSetLastGpsRetryTime(uint32_t time) {
    taskENTER_CRITICAL();
    s_state.lastGpsRetryTime = time;
    taskEXIT_CRITICAL();
}

uint32_t stateGetLastGpsRetryTime(void) {
    taskENTER_CRITICAL();
    uint32_t t = s_state.lastGpsRetryTime;
    taskEXIT_CRITICAL();
    return t;
}

void stateSetGpsWasActive(bool active) {
    taskENTER_CRITICAL();
    s_state.gpsWasActive = active;
    taskEXIT_CRITICAL();
}

bool stateGetGpsWasActive(void) {
    taskENTER_CRITICAL();
    bool active = s_state.gpsWasActive;
    taskEXIT_CRITICAL();
    return active;
}

void stateSetGpsActiveStartTime(uint32_t time) {
    taskENTER_CRITICAL();
    s_state.gpsActiveStartTime = time;
    taskEXIT_CRITICAL();
}

uint32_t stateGetGpsActiveStartTime(void) {
    taskENTER_CRITICAL();
    uint32_t t = s_state.gpsActiveStartTime;
    taskEXIT_CRITICAL();
    return t;
}

// =============================================================================
// Brownout / Power Management
// =============================================================================

void stateSetShutdownReason(const char* reason) {
    if (reason == NULL) return;
    taskENTER_CRITICAL();
    strncpy(s_state.lastShutdownReason, reason, sizeof(s_state.lastShutdownReason) - 1);
    s_state.lastShutdownReason[sizeof(s_state.lastShutdownReason) - 1] = '\0';
    taskEXIT_CRITICAL();
}

void stateGetShutdownReason(char* out, size_t outSize) {
    if (out == NULL || outSize == 0) return;
    taskENTER_CRITICAL();
    strncpy(out, s_state.lastShutdownReason, outSize - 1);
    out[outSize - 1] = '\0';
    taskEXIT_CRITICAL();
}

void stateIncrementConsecutiveBrownouts(void) {
    taskENTER_CRITICAL();
    if (s_state.consecutiveBrownouts < 255) {
        s_state.consecutiveBrownouts++;
    }
    taskEXIT_CRITICAL();
}

void stateResetConsecutiveBrownouts(void) {
    taskENTER_CRITICAL();
    s_state.consecutiveBrownouts = 0;
    taskEXIT_CRITICAL();
}

uint8_t stateGetConsecutiveBrownouts(void) {
    taskENTER_CRITICAL();
    uint8_t count = s_state.consecutiveBrownouts;
    taskEXIT_CRITICAL();
    return count;
}

void stateRecordBootTimestamp(void) {
    taskENTER_CRITICAL();
    s_state.lastBootTimestamp = millis();
    taskEXIT_CRITICAL();
}

uint32_t stateGetBootTimestamp(void) {
    taskENTER_CRITICAL();
    uint32_t ts = s_state.lastBootTimestamp;
    taskEXIT_CRITICAL();
    return ts;
}

OperatingMode stateGetMode(void) {
    taskENTER_CRITICAL();
    OperatingMode mode = s_state.currentMode;
    taskEXIT_CRITICAL();
    return mode;
}
