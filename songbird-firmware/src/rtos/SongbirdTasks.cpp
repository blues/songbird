/**
 * @file SongbirdTasks.cpp
 * @brief FreeRTOS task implementations
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#include "SongbirdTasks.h"
#include "SongbirdSync.h"
#include "SongbirdConfig.h"
#include "SongbirdAudio.h"
#include "SongbirdSensors.h"
#include "SongbirdNotecard.h"
#include "SongbirdEnv.h"
#include "SongbirdCommands.h"
#include "SongbirdState.h"
#include "SongbirdLockPersist.h"
#include "SongbirdPower.h"
#include "SongbirdVoltage.h"
#include "SongbirdLiveness.h"
#ifdef SONGBIRD_REVA
#include "SongbirdCharger.h"
#endif
#include "SongbirdLowPower.h"

// =============================================================================
// Task Handles
// =============================================================================

TaskHandle_t g_mainTaskHandle = NULL;
TaskHandle_t g_sensorTaskHandle = NULL;
TaskHandle_t g_audioTaskHandle = NULL;
TaskHandle_t g_commandTaskHandle = NULL;
TaskHandle_t g_notecardTaskHandle = NULL;
TaskHandle_t g_envTaskHandle = NULL;

// =============================================================================
// Watchdog liveness
// =============================================================================

void tasksHeartbeatCurrent(void) {
    if (!g_systemReady) {
        return;
    }
    if (xTaskGetSchedulerState() != taskSCHEDULER_RUNNING) {
        return;
    }
    taskLivenessBeatHandle(xTaskGetCurrentTaskHandle(), millis());
}

// Heartbeat, then delay. Slices longer waits so a healthy task checks in
// inside WATCHDOG_LIVENESS_PERIOD_MS without changing the total wait.
static void beatDelay(uint32_t ms) {
    const uint32_t slice = WATCHDOG_LIVENESS_SLICE_MS;
    while (ms > 0) {
        tasksHeartbeatCurrent();
        uint32_t step = (ms > slice) ? slice : ms;
        vTaskDelay(pdMS_TO_TICKS(step));
        ms -= step;
    }
}

// Same total wait as vTaskDelayUntil(lastWake, interval), with a heartbeat
// on each slice. lastWake advances by one interval, including when the
// work already ran long and there is nothing left to wait.
static void beatDelayUntil(TickType_t* lastWake, uint32_t intervalMs) {
    TickType_t interval = pdMS_TO_TICKS(intervalMs);
    TickType_t slice = pdMS_TO_TICKS(WATCHDOG_LIVENESS_SLICE_MS);
    if (slice == 0) {
        slice = 1;
    }
    while ((TickType_t)(xTaskGetTickCount() - *lastWake) < interval) {
        tasksHeartbeatCurrent();
        TickType_t elapsed = xTaskGetTickCount() - *lastWake;
        TickType_t remain = interval - elapsed;
        vTaskDelay(remain > slice ? slice : remain);
    }
    *lastWake += interval;
}

// =============================================================================
// Shared Configuration (protected by g_configMutex)
// =============================================================================

static SongbirdConfig s_currentConfig;

// Last hub.set / card.location.mode that the Notecard accepted. Compared
// with the desired schedule from s_currentConfig. Updated only after the
// requests succeed.
static NotecardSchedule s_appliedSchedule;
static bool s_haveAppliedSchedule = false;

// After a failed program, wait scheduleRetryDelayMs before trying again.
// A new desired schedule clears the streak so the first try is immediate.
static NotecardSchedule s_retryTarget;
static bool s_retryTargetValid = false;
static uint32_t s_retryNotBeforeMs = 0;
static uint32_t s_retryFailures = 0;
static bool s_retryLogged = false;

// Mode a lock toggle could not write because the config mutex was busy.
// The main loop stores it under the lock. Never write s_currentConfig
// without holding that mutex.
static bool s_pendingModeValid = false;
static OperatingMode s_pendingMode = MODE_DEMO;

// =============================================================================
// Button State (for mute toggle, transit lock, and demo lock)
// =============================================================================

#ifdef SONGBIRD_REVA
// Rev A: the button has a hardware RC filter (10k / 100nF) and is read by an
// edge interrupt, so quick double and triple clicks register. The polled
// filter used on Cygnet needs each press and each release held for 200-300ms,
// which a fast double-tap never satisfies.
//
// A click is counted on RELEASE, and only if the button was held for at least
// BUTTON_MIN_PRESS_MS. RF-coupled transients from the modem are microseconds
// long, so they are rejected by the minimum; a stuck or leaned-on button is
// rejected by the maximum.
static const uint32_t BUTTON_MIN_PRESS_MS = 20;
static const uint32_t BUTTON_MAX_PRESS_MS = 3000;
static volatile uint32_t s_btnDownMs = 0;       // millis() at the falling edge
static volatile bool     s_btnDown = false;     // falling edge seen, waiting for release

// Clicks are grouped into gestures here, in the interrupt, by their own
// release times. MainTask can be away for seconds at a time (the connection
// wait at start-up, a Notecard reconfigure after every lock toggle). If it
// timed the clicks itself, as it once did, two single clicks made while it
// was busy would arrive together and be read as a double-click.
//
// A gesture is the clicks released within BUTTON_GESTURE_WINDOW_MS of its
// first click. A click after that closes the gesture and starts the next.
// Closed gestures wait in a short FIFO; when it is full, further gestures
// are dropped.
static const uint32_t BUTTON_GESTURE_WINDOW_MS = 1000;
#define BUTTON_GESTURE_QUEUE_LEN 4
static volatile uint8_t  s_gestOpenClicks = 0;      // clicks in the gesture still open
static volatile uint32_t s_gestOpenFirstMs = 0;     // release time of its first click
static volatile uint8_t  s_gestQueue[BUTTON_GESTURE_QUEUE_LEN];  // closed gestures, oldest first
static volatile uint8_t  s_gestQueueCount = 0;

static void buttonEdgeIsr(void) {
    uint32_t nowMs = millis();
    if (digitalRead(BUTTON_PIN) == LOW) {
        s_btnDownMs = nowMs;
        s_btnDown = true;
    } else if (s_btnDown) {
        s_btnDown = false;
        uint32_t heldMs = nowMs - s_btnDownMs;
        if (heldMs >= BUTTON_MIN_PRESS_MS && heldMs <= BUTTON_MAX_PRESS_MS) {
            if (s_gestOpenClicks > 0 &&
                (nowMs - s_gestOpenFirstMs) >= BUTTON_GESTURE_WINDOW_MS) {
                if (s_gestQueueCount < BUTTON_GESTURE_QUEUE_LEN) {
                    s_gestQueue[s_gestQueueCount++] = s_gestOpenClicks;
                }
                s_gestOpenClicks = 0;
            }
            if (s_gestOpenClicks == 0) {
                s_gestOpenFirstMs = nowMs;
            }
            if (s_gestOpenClicks < 10) {
                s_gestOpenClicks++;
            }
        }
    }
}

/**
 * @brief Take one finished gesture, oldest first
 *
 * A gesture is finished when a later click closed it, when its window has
 * run out, or as soon as it reaches three clicks (the mute gesture gives its
 * feedback at once, as before).
 *
 * @return Number of clicks in the gesture, or 0 if none is ready
 */
static uint8_t buttonTakeGesture(void) {
    uint8_t clicks = 0;
    // The button interrupt runs below the FreeRTOS syscall priority, so it
    // is held off here. millis() is read inside for the same reason: a time
    // taken outside could be older than the one the interrupt just stored.
    taskENTER_CRITICAL();
    if (s_gestQueueCount > 0) {
        clicks = s_gestQueue[0];
        for (uint8_t i = 1; i < s_gestQueueCount; i++) {
            s_gestQueue[i - 1] = s_gestQueue[i];
        }
        s_gestQueueCount--;
    } else if (s_gestOpenClicks >= 3 ||
               (s_gestOpenClicks > 0 &&
                (millis() - s_gestOpenFirstMs) >= BUTTON_GESTURE_WINDOW_MS)) {
        clicks = s_gestOpenClicks;
        s_gestOpenClicks = 0;
    }
    taskEXIT_CRITICAL();
    return clicks;
}
#else
static bool s_lastButtonState = HIGH;       // Button is active-low with pull-up
static uint8_t s_stableCount = 0;           // Consecutive samples matching candidate state
// Require N consecutive matching samples before accepting a state change. At the
// MainTask poll rate of MAIN_LOOP_INTERVAL_MS (100ms), 3 samples = ~200-300ms of
// sustained state, which rejects RF-coupled transients (microseconds) from the
// cellular modem while staying well below a real finger press.
static const uint8_t BUTTON_STABLE_SAMPLES = 3;
#endif

// Multi-click detection: 1=transit lock, 2=demo lock, 3=mute
static uint8_t s_clickCount = 0;            // Number of clicks in current window
static uint32_t s_firstClickTime = 0;       // Time of first click
static const uint32_t TRIPLE_CLICK_TIMEOUT_MS = 1000; // Total window for triple-click
#ifdef SONGBIRD_REVA
static_assert(BUTTON_GESTURE_WINDOW_MS == TRIPLE_CLICK_TIMEOUT_MS,
              "the interrupt and MainTask must agree on the click window");
#endif

// =============================================================================
// Host voltage sample
// =============================================================================

// Flatness history for card.voltage vs the live power-log reading.
// Only touched while the caller holds the I2C mutex, which serializes
// MainTask and SensorTask.
static VoltageSampleState s_voltageState;

#ifdef SONGBIRD_REVA
// Cell voltage from the most recent charger conversion, in millivolts.
// Written by sampleHostVoltage() under the I2C mutex; kept for the debug log.
static uint16_t s_lastChargerMv = 0;
// The instant card.voltage reading taken alongside it, before any decision.
static float s_lastCardVolts = 0.0f;
#endif

/**
 * @brief Sample the pack voltage used for alerts and health notes
 *
 * Caller must hold the I2C mutex. Returns 0 when the only available reading
 * is a failed or millivolt-flat stale sample.
 *
 * @param usbPowered Set when card.voltage succeeded (optional)
 * @param usbKnown   True when usbPowered was written (optional)
 */
static float sampleHostVoltage(bool* usbPowered, bool* usbKnown) {
    if (usbKnown) {
        *usbKnown = false;
    }

    float cardVolts = 0.0f;
    bool usb = false;
    bool cardOk = notecardReadInstantVoltage(&cardVolts, &usb);

    #ifdef SONGBIRD_REVA
    // Rev A has no Mojo. Its second sample is the charger's own conversion of
    // the cell voltage. It reads the cell directly, which card.voltage does
    // not while USB is holding up the system rail. 0 means no conversion
    // completed and is treated as "no sample".
    // Charger ADC is Rev A-only I2C and is not a note-c transaction, so the
    // Notecard delay hook does not beat for it. Beat first; a hang inside
    // the conversion then goes stale and MainTask stops kicking.
    tasksHeartbeatCurrent();
    s_lastChargerMv = chargerReadBatteryMv();
    s_lastCardVolts = cardOk ? cardVolts : 0.0f;
    float powerLogVolts = (float)s_lastChargerMv / 1000.0f;
    bool powerVerified = (s_lastChargerMv > 0);
    #else
    float powerLogVolts = notecardGetPowerLogVoltage();
    bool powerVerified = false;
    #endif

    if (cardOk) {
        if (usbPowered) {
            *usbPowered = usb;
        }
        if (usbKnown) {
            *usbKnown = true;
        }
    }

    VoltageObservation obs;
    obs.cardVolts = cardOk ? cardVolts : 0.0f;
    obs.cardInstant = cardOk;
    obs.powerLogVolts = powerLogVolts;
    obs.powerSampleVerified = powerVerified;
    obs.nowMs = millis();

    VoltageDecision decision = voltageDecide(&s_voltageState, &obs);
    return decision.volts;
}

/**
 * @brief Queue a low_battery alert from a fresh voltage sample
 *
 * Used when the BME280 read failed but the pack sample is still valid.
 * A supply dip that knocks out the sensor is exactly when the pack is low.
 */
static void queueLowBatteryAlert(const SongbirdConfig* config, float volts) {
    if (config == NULL || !voltageIsLowBattery(volts, config->voltageAlertLow)) {
        return;
    }
    if (stateGetAlerts() & ALERT_FLAG_LOW_BATTERY) {
        return;
    }

    SensorData alertData;
    memset(&alertData, 0, sizeof(alertData));
    alertData.voltage = volts;
    alertData.valid = true;

    Alert alert;
    sensorsBuildAlert(ALERT_FLAG_LOW_BATTERY, &alertData, config, &alert);

    NoteQueueItem noteItem;
    memset(&noteItem, 0, sizeof(noteItem));
    noteItem.type = NOTE_TYPE_ALERT;
    memcpy(&noteItem.data.alert, &alert, sizeof(Alert));
    syncQueueNote(&noteItem);

    audioQueueEvent(AUDIO_EVENT_LOW_BATTERY);
    stateSetAlert(ALERT_FLAG_LOW_BATTERY);
}

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * @brief Queue an immediate track.qo note with current sensor readings
 *
 * Called when mode changes to immediately report the new mode along with
 * all current sensor readings. Must be called while holding I2C mutex.
 *
 * @param mode The new operating mode to report
 */
static void queueImmediateTrackNote(OperatingMode mode) {
    SensorData data;
    memset(&data, 0, sizeof(data));

    // Read current sensor values
    if (sensorsRead(&data)) {
        // Fresh pack voltage (not sent in track.qo). 0 means the sample failed
        // or was a millivolt-flat stale card.voltage.
        data.voltage = sampleHostVoltage(NULL, NULL);

        // Add motion status
        data.motion = notecardGetMotion();

        // Mark data as valid
        data.valid = true;
        data.timestamp = (uint32_t)time(NULL);

        // Queue the track note with forced sync for immediate delivery
        NoteQueueItem noteItem;
        noteItem.type = NOTE_TYPE_TRACK;
        noteItem.forceSync = true;  // Mode changes should sync immediately
        memcpy(&noteItem.data.track, &data, sizeof(SensorData));
        syncQueueNote(&noteItem);

        #ifdef DEBUG_MODE
        DEBUG_SERIAL.print("[MainTask] Queued immediate track.qo for mode change to: ");
        DEBUG_SERIAL.println(envGetModeName(mode));
        #endif
    } else {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[MainTask] Failed to read sensors for immediate track note");
        #endif
    }
}

// =============================================================================
// PVD Safe Shutdown
// =============================================================================

/**
 * @brief Execute safe shutdown sequence when PVD fires (voltage ~2.9V)
 *
 * Called from MainTask context (not ISR). Performs a time-bounded
 * coordinated shutdown:
 *   1. Play single low-battery warning tone
 *   2. Stop sensor reads / locate sequences
 *   3. Drain pending notes (up to PVD_QUEUE_DRAIN_LIMIT or deadline)
 *   4. Send health.qo shutdown note
 *   5. Save state, enter Notecard sleep
 *
 * After this function the device should power down via the Notecard ATTN/EN
 * mechanism. If that fails, the BOR will eventually reset the MCU.
 *
 * Must be called while holding no mutexes.
 */
static void pvdSafeShutdown(void) {
    DEBUG_SERIAL.println("[Power] PVD fired! Safe shutdown starting...");

    // Decide from a fresh pack sample and the live PVDO flag before playing
    // a shutdown tone or cutting power. A recovered rail, or a pack still
    // above 4 V, is not a ~2.9 V brownout — host 1.7.3 logged those trips
    // with the stale card.voltage average (4.32–4.38 V).
    float sampled = 0.0f;
    if (syncAcquireI2C(400)) {
        sampled = sampleHostVoltage(NULL, NULL);
        syncReleaseI2C();
    }
    float reportVolts = 0.0f;
    if (voltagePvdAction(sampled, powerIsVddBelowPvd(), &reportVolts) ==
        PVD_ACTION_SUPPRESS) {
        DEBUG_SERIAL.println("[Power] PVD trip suppressed; pack is not in the brownout band");
        g_pvdShutdownRequested = false;
        return;
    }

    // Reserve the last 600ms strictly for stateSave() + notecardEnterSleep().
    // Note queue drain and shutdown note must finish before queueDrainDeadline.
    uint32_t deadline         = millis() + PVD_SHUTDOWN_NOTE_TIMEOUT_MS;
    uint32_t queueDrainDeadline = deadline - 600;

    // 1. Queue a low-battery warning event for AudioTask (non-blocking — does not
    //    touch I2C from this context, avoiding mutex contention with AudioTask).
    //    Stop any active locate sequence first so AudioTask doesn't keep the buzzer busy.
    audioStopLocate();
    audioQueueEvent(AUDIO_EVENT_LOW_BATTERY);
    // Give AudioTask a brief window to play the tone before we monopolise I2C.
    vTaskDelay(pdMS_TO_TICKS(50));

    // 2. Drain pending notes from the queue (bounded by limit AND deadline).
    //    Use time-remaining for all per-item mutex timeouts so we don't overshoot.
    NoteQueueItem item;
    uint8_t drained = 0;
    while (drained < PVD_QUEUE_DRAIN_LIMIT && millis() < queueDrainDeadline) {
        uint32_t remaining = queueDrainDeadline - millis();
        if (!syncReceiveNote(&item, MIN(200, remaining))) break;

        remaining = queueDrainDeadline - millis();
        if (remaining < 100) break;  // Not enough time left
        if (syncAcquireI2C(MIN(400, remaining - 50))) {
            switch (item.type) {
                case NOTE_TYPE_TRACK:
                    notecardSendTrackNote(&item.data.track, s_currentConfig.mode, true);
                    break;
                case NOTE_TYPE_ALERT:
                    notecardSendAlertNote(&item.data.alert);
                    break;
                case NOTE_TYPE_CMD_ACK:
                    notecardSendCommandAck(&item.data.ack);
                    break;
                case NOTE_TYPE_HEALTH:
                    notecardSendHealthNote(&item.data.health);
                    break;
            }
            syncReleaseI2C();
            drained++;
        }
    }

    // 3. Send shutdown health note with the fresh voltage (if budget allows).
    if (millis() < queueDrainDeadline) {
        if (syncAcquireI2C(MIN(400, queueDrainDeadline - millis()))) {
            notecardSendShutdownNote(reportVolts, "pvd_low_battery");
            syncReleaseI2C();
        }
    }

    // 4. Save state and enter Notecard sleep (reserved 600ms budget).
    //    Use a generous mutex timeout — this is the critical path.
    if (syncAcquireI2C(500)) {
        stateSetShutdownReason("pvd");
        stateSave();
        notecardEnterSleep();
        // notecardEnterSleep() cuts power via ATTN/EN — should not return
        syncReleaseI2C();
    }

    // If Notecard sleep didn't cut power, this is the low-battery wait.
    // On Rev A, notecardEnterSleep() is a short delay and the host stays
    // powered, so this loop is the normal case. Kick only while every task
    // has heartbeated within WATCHDOG_LIVENESS_PERIOD_MS, the same rule as
    // the MainTask loop. Main beats itself here. A task that stops checking
    // in stops the kick, and the IWDG then expires. Voltage thresholds are
    // not involved in that decision. A recovered rail, or a pack
    // voltagePvdAction treats as a false trip, still leaves the spin.
    DEBUG_SERIAL.println("[Power] Waiting for power loss...");
    uint32_t lastVoltageCheck = 0;
    while (1) {
        tasksHeartbeatCurrent();
        if (taskLivenessAllFresh(millis(), WATCHDOG_LIVENESS_PERIOD_MS)) {
            powerWatchdogRefresh();
        }
        vTaskDelay(pdMS_TO_TICKS(100));

        uint32_t now = millis();
        if ((uint32_t)(now - lastVoltageCheck) < 1000) {
            continue;
        }
        lastVoltageCheck = now;

        bool vddLow = powerIsVddBelowPvd();
        float sampled = 0.0f;
        if (syncAcquireI2C(400)) {
            sampled = sampleHostVoltage(NULL, NULL);
            syncReleaseI2C();
        }
        if (voltagePvdAction(sampled, vddLow, NULL) == PVD_ACTION_SUPPRESS) {
            g_pvdShutdownRequested = false;
            DEBUG_SERIAL.println("[Power] Supply recovered; leaving PVD wait");
            return;
        }
    }
}

// =============================================================================
// Task Creation
// =============================================================================

bool tasksCreate(void) {
    BaseType_t result;

    // Create MainTask
    result = xTaskCreate(
        MainTask,
        "Main",
        STACK_MAIN,
        NULL,
        PRIORITY_MAIN,
        &g_mainTaskHandle
    );
    if (result != pdPASS) return false;

    // Create SensorTask
    result = xTaskCreate(
        SensorTask,
        "Sensor",
        STACK_SENSOR,
        NULL,
        PRIORITY_SENSOR,
        &g_sensorTaskHandle
    );
    if (result != pdPASS) return false;

    // Create AudioTask
    result = xTaskCreate(
        AudioTask,
        "Audio",
        STACK_AUDIO,
        NULL,
        PRIORITY_AUDIO,
        &g_audioTaskHandle
    );
    if (result != pdPASS) return false;

    // Create CommandTask
    result = xTaskCreate(
        CommandTask,
        "Command",
        STACK_COMMAND,
        NULL,
        PRIORITY_COMMAND,
        &g_commandTaskHandle
    );
    if (result != pdPASS) return false;

    // Create NotecardTask
    result = xTaskCreate(
        NotecardTask,
        "Notecard",
        STACK_NOTECARD,
        NULL,
        PRIORITY_NOTECARD,
        &g_notecardTaskHandle
    );
    if (result != pdPASS) return false;

    // Create EnvTask
    result = xTaskCreate(
        EnvTask,
        "Env",
        STACK_ENV,
        NULL,
        PRIORITY_ENV,
        &g_envTaskHandle
    );
    if (result != pdPASS) return false;

    taskLivenessReset();
    taskLivenessBind(LIVENESS_MAIN, g_mainTaskHandle);
    taskLivenessBind(LIVENESS_SENSOR, g_sensorTaskHandle);
    taskLivenessBind(LIVENESS_AUDIO, g_audioTaskHandle);
    taskLivenessBind(LIVENESS_COMMAND, g_commandTaskHandle);
    taskLivenessBind(LIVENESS_NOTECARD, g_notecardTaskHandle);
    taskLivenessBind(LIVENESS_ENV, g_envTaskHandle);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[Tasks] All tasks created");
    #endif

    return true;
}

void tasksStart(void) {
    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[Tasks] Starting scheduler...");
    #endif

    vTaskStartScheduler();

    // Should never reach here
    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[Tasks] ERROR: Scheduler returned!");
    #endif
}

// =============================================================================
// Task Utilities
// =============================================================================

bool tasksSleepRequested(void) {
    return g_sleepRequested;
}

void tasksGetConfig(SongbirdConfig* config) {
    if (config == NULL) return;

    // Pre-populate with safe defaults in case mutex times out.
    // Without this, a timeout would leave the caller with uninitialized
    // stack data used as active configuration.
    envInitDefaults(config);

    if (syncAcquireConfig(100)) {
        memcpy(config, &s_currentConfig, sizeof(SongbirdConfig));
        syncReleaseConfig();
    }
}

void tasksLogStackUsage(void) {
    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[Tasks] Stack high water marks:");
    DEBUG_SERIAL.print("  Main: ");
    DEBUG_SERIAL.println(uxTaskGetStackHighWaterMark(g_mainTaskHandle));
    DEBUG_SERIAL.print("  Sensor: ");
    DEBUG_SERIAL.println(uxTaskGetStackHighWaterMark(g_sensorTaskHandle));
    DEBUG_SERIAL.print("  Audio: ");
    DEBUG_SERIAL.println(uxTaskGetStackHighWaterMark(g_audioTaskHandle));
    DEBUG_SERIAL.print("  Command: ");
    DEBUG_SERIAL.println(uxTaskGetStackHighWaterMark(g_commandTaskHandle));
    DEBUG_SERIAL.print("  Notecard: ");
    DEBUG_SERIAL.println(uxTaskGetStackHighWaterMark(g_notecardTaskHandle));
    DEBUG_SERIAL.print("  Env: ");
    DEBUG_SERIAL.println(uxTaskGetStackHighWaterMark(g_envTaskHandle));
    #endif
}

static void resetGpsPowerBookkeeping(void) {
    stateSetGpsPowerSaving(false);
    stateSetGpsWasActive(false);
    stateSetGpsActiveStartTime(0);
    stateSetLastGpsRetryTime(0);
    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[MainTask] GPS power state reset after Notecard schedule apply");
    #endif
}

static void rememberAppliedSchedule(const NotecardSchedule* desired, bool full) {
    bool had = s_haveAppliedSchedule;
    OperatingMode previous = had ? s_appliedSchedule.mode : desired->mode;
    if (full && had && (desired->mode == MODE_TRANSIT || previous == MODE_TRANSIT)) {
        resetGpsPowerBookkeeping();
    } else if (!full && desired->mode == MODE_TRANSIT) {
        resetGpsPowerBookkeeping();
    }
    s_appliedSchedule = *desired;
    s_haveAppliedSchedule = true;
}

// Caller holds the I2C mutex. full is a mode change or the first program;
// otherwise only outbound, inbound, and the transit GPS period are sent.
static bool sendScheduleOnBus(const NotecardSchedule* desired, bool full,
                              bool sendTrackNote, bool persistLocks) {
    bool ok = full ? notecardConfigure(desired) : notecardApplyIntervals(desired);
    if (!ok) {
        return false;
    }
    if (sendTrackNote) {
        queueImmediateTrackNote(desired->mode);
    }
    if (persistLocks) {
        statePersistLocks();
    }
    return true;
}

static void applyPendingConfigMode(void) {
    if (!s_pendingModeValid) {
        return;
    }
    if (!syncAcquireConfig(100)) {
        return;
    }
    s_currentConfig.mode = s_pendingMode;
    syncReleaseConfig();
    s_pendingModeValid = false;
}

// Store a lock toggle's mode. If the mutex is busy, keep it pending for
// the main loop instead of writing s_currentConfig unlocked.
static void requestConfigMode(OperatingMode mode) {
    if (syncAcquireConfig(100)) {
        s_currentConfig.mode = mode;
        syncReleaseConfig();
        s_pendingModeValid = false;
        return;
    }
    s_pendingMode = mode;
    s_pendingModeValid = true;
}

// Lock and unlock always publish a track note and persist the lock record,
// including when the Notecard schedule was already the target mode.
static void publishLockTransition(OperatingMode mode) {
    if (!syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
        return;
    }
    queueImmediateTrackNote(mode);
    statePersistLocks();
    syncReleaseI2C();
}

static void noteScheduleFailure(const NotecardSchedule* desired, uint32_t nowMs) {
    bool sameTarget = s_retryTargetValid &&
                      !notecardScheduleNeedsReconfigure(&s_retryTarget, desired);
    if (!sameTarget) {
        s_retryFailures = 0;
        s_retryLogged = false;
    }
    // Past this the delay is already the five-minute cap.
    if (s_retryFailures < 16u) {
        s_retryFailures++;
    }
    s_retryNotBeforeMs = nowMs + scheduleRetryDelayMs(s_retryFailures);
    s_retryTarget = *desired;
    s_retryTargetValid = true;
    if (!s_retryLogged) {
        s_retryLogged = true;
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.print("[MainTask] Notecard schedule apply failed; next try in ");
        DEBUG_SERIAL.print(scheduleRetryDelayMs(s_retryFailures));
        DEBUG_SERIAL.println(" ms");
        #endif
    }
}

static void clearScheduleRetry(void) {
    s_retryFailures = 0;
    s_retryNotBeforeMs = 0;
    s_retryTargetValid = false;
    s_retryLogged = false;
}

// Program s_currentConfig's schedule when it differs from the last success.
// sendTrackNoteOnModeChange is false during boot and on a lock toggle.
// The toggle publishes its own track note. A failed try waits, starting at
// SYNC_CHECK_INTERVAL_MS and doubling to five minutes, instead of every
// main-loop pass. The applied record moves only after the requests succeed.
static bool programDesiredSchedule(bool sendTrackNoteOnModeChange) {
    applyPendingConfigMode();
    NotecardSchedule desired = notecardScheduleFor(s_currentConfig.mode, &s_currentConfig);
    if (s_haveAppliedSchedule &&
        !notecardScheduleNeedsReconfigure(&s_appliedSchedule, &desired)) {
        clearScheduleRetry();
        return true;
    }
    bool sameTarget = s_retryTargetValid &&
                      !notecardScheduleNeedsReconfigure(&s_retryTarget, &desired);
    uint32_t nowMs = millis();
    if (sameTarget && s_retryFailures > 0 && !scheduleRetryDue(nowMs, s_retryNotBeforeMs)) {
        return false;
    }
    if (!sameTarget) {
        s_retryFailures = 0;
        s_retryLogged = false;
    }
    bool modeChanged = s_haveAppliedSchedule && s_appliedSchedule.mode != desired.mode;
    bool full = !s_haveAppliedSchedule || modeChanged;
    bool sendTrack = sendTrackNoteOnModeChange && modeChanged;
    if (!syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
        noteScheduleFailure(&desired, nowMs);
        return false;
    }
    bool ok = sendScheduleOnBus(&desired, full, sendTrack, modeChanged);
    syncReleaseI2C();
    if (!ok) {
        noteScheduleFailure(&desired, millis());
        return false;
    }
    clearScheduleRetry();
    rememberAppliedSchedule(&desired, full);
    return true;
}

static void applyLockMode(OperatingMode mode) {
    requestConfigMode(mode);
    programDesiredSchedule(false);
    publishLockTransition(mode);
}

// =============================================================================
// MainTask Implementation
// =============================================================================

void MainTask(void* pvParameters) {
    (void)pvParameters;

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[MainTask] Starting");
    #endif

    // Initialize default configuration
    envInitDefaults(&s_currentConfig);

    #ifdef SONGBIRD_REVA
    // Button edges are counted by interrupt from here on.
    attachInterrupt(digitalPinToInterrupt(BUTTON_PIN), buttonEdgeIsr, CHANGE);
    #endif

    // Play power-on melody directly (not queued) to avoid mutex contention
    // during startup when we hold I2C for extended Notecard operations
    audioPlayEvent(AUDIO_EVENT_POWER_ON, s_currentConfig.audioVolume);

    // setup() may have restored lock and mode from lock.dbx. That restore is
    // not a warm boot: notecardConfigure() and notecardSetupTemplates() run
    // on every boot, including after DFU, IWDG, brownout, and PVD. GPS,
    // tracking, and voltage are configured inside notecardConfigure().
    // The applied-schedule record is updated only when that configure
    // succeeds, so the main loop retries a failed boot program.
    if (stateLocksRestored()) {
        if (syncAcquireConfig(100)) {
            s_currentConfig.mode = stateGetMode();
            syncReleaseConfig();
        }
    }

    // Check PVD flag before any long blocking operation — the flag may have been
    // set during setup() just before the scheduler started, and this is the
    // earliest point MainTask can act on it.
    if (g_pvdShutdownRequested) { pvdSafeShutdown(); }

    if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
        // One retry before configure and before notecardWaitConnection, so a
        // locked unit is not configured in the default demo mode first. A
        // second I/O failure stays a cold boot and does not overwrite the note.
        if (stateLockRestoreIoFailed()) {
            stateRestore();
        }
        if (stateLocksRestored()) {
            if (syncAcquireConfig(100)) {
                s_currentConfig.mode = stateGetMode();
                syncReleaseConfig();
            }
        }
        NotecardSchedule bootSchedule = notecardScheduleFor(s_currentConfig.mode, &s_currentConfig);
        if (notecardConfigure(&bootSchedule)) {
            rememberAppliedSchedule(&bootSchedule, true);
        }
        notecardSetupTemplates();
        syncReleaseI2C();
    }

    // Check PVD again before notecardWaitConnection() which can block up to 30s.
    if (g_pvdShutdownRequested) { pvdSafeShutdown(); }

    // Wait for Notehub connection
    bool connected = false;
    if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
        connected = notecardWaitConnection(NOTEHUB_CONNECT_TIMEOUT_MS);
        syncReleaseI2C();
    }

    if (connected) {
        // Play connected melody directly (not queued) to avoid mutex contention
        audioPlayEvent(AUDIO_EVENT_CONNECTED, s_currentConfig.audioVolume);

        // Log brownout and watchdog resets the same way, once Notehub is up.
        const char* resetReason = powerResetNoteReason(powerGetBootCause());
        if (resetReason != NULL) {
            if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
                float voltage = sampleHostVoltage(NULL, NULL);
                notecardSendShutdownNote(voltage, resetReason);
                syncReleaseI2C();
            }
            #ifdef DEBUG_MODE
            DEBUG_SERIAL.print("[MainTask] Reset logged to Notehub: ");
            DEBUG_SERIAL.println(resetReason);
            #endif
        }
    }

    // Fetch initial configuration from environment variables.
    // newConfig starts at DEMO. While a lock is held, the mode stays the one
    // in state; otherwise the env result (or that DEMO default) is applied.
    OperatingMode initialMode = s_currentConfig.mode;
    if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
        SongbirdConfig newConfig;
        envInitDefaults(&newConfig);
        if (envFetchConfig(&newConfig)) {
            newConfig.mode = (OperatingMode)lockPersistModeAfterEnv(
                (uint8_t)stateGetMode(),
                (uint8_t)newConfig.mode,
                stateIsTransitLocked(),
                stateIsDemoLocked());
            if (syncAcquireConfig(100)) {
                memcpy(&s_currentConfig, &newConfig, sizeof(SongbirdConfig));
                syncReleaseConfig();
            }
        }
        syncReleaseI2C();
    }

    // A mode change uses the full configure. An interval-only change sends
    // hub.set and, in transit, the GPS period. No track note yet: the host
    // is not marked ready. A failed program is retried from the main loop.
    if (s_currentConfig.mode != initialMode) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.print("[MainTask] Mode changed from env vars: ");
        DEBUG_SERIAL.print(envGetModeName(initialMode));
        DEBUG_SERIAL.print(" -> ");
        DEBUG_SERIAL.println(envGetModeName(s_currentConfig.mode));
        #endif
        stateSetMode(s_currentConfig.mode);
    }
    programDesiredSchedule(false);

    // Signal system ready
    g_systemReady = true;

    // Start the independent watchdog now that initialization (which contains
    // legitimately long blocking ops like notecardWaitConnection up to 30s) is
    // complete. From here the MainTask loop must refresh it within
    // WATCHDOG_TIMEOUT_MS or the MCU resets — recovering from a hung task.
    powerWatchdogInit();

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[MainTask] Initialization complete");
    envLogConfig(&s_currentConfig);
    #endif

    // Main loop
    for (;;) {
        // Kick only when every task has checked in. A stuck NotecardTask or
        // SensorTask stops the kick even though this loop is still running.
        // A task inside a Notecard transaction is refreshed by the delay hook.
        tasksHeartbeatCurrent();
        if (taskLivenessAllFresh(millis(), WATCHDOG_LIVENESS_PERIOD_MS)) {
            powerWatchdogRefresh();
        }

        // Check for PVD low-voltage shutdown request (highest priority)
        // Flag is set by PVD ISR in SongbirdPower.cpp — handle before anything else
        if (g_pvdShutdownRequested) {
            pvdSafeShutdown();
            // Should not return — but clear flag defensively
            g_pvdShutdownRequested = false;
        }

        // Check for configuration updates from EnvTask
        SongbirdConfig newConfig;
        if (syncReceiveConfig(&newConfig)) {
            #ifdef DEBUG_MODE
            DEBUG_SERIAL.println("[MainTask] Config update received");
            #endif

            // Apply new configuration
            if (syncAcquireConfig(100)) {
                OperatingMode oldMode = s_currentConfig.mode;
                newConfig.mode = (OperatingMode)lockPersistModeAfterEnv(
                    (uint8_t)stateGetMode(),
                    (uint8_t)newConfig.mode,
                    stateIsTransitLocked(),
                    stateIsDemoLocked());
                bool modeChanged = oldMode != newConfig.mode;
                memcpy(&s_currentConfig, &newConfig, sizeof(SongbirdConfig));
                syncReleaseConfig();

                if (modeChanged) {
                    stateSetMode(newConfig.mode);
                }

                // The Notecard program runs at the end of the loop, against
                // the last schedule that was actually accepted.

                // Update audio settings
                audioSetEnabled(newConfig.audioEnabled);
                audioSetVolume(newConfig.audioVolume);
                audioSetAlertsOnly(newConfig.audioAlertsOnly);
            }
        }

        // Check if we should enter deep sleep
        // (In a real implementation, this would be more sophisticated)
        // For now, we don't automatically sleep - let the device run continuously

        // Handle user button: 1-click=transit lock, 2-click=demo lock, 3-click=mute
        // External panel-mount button only in release builds. BUTTON_PIN_ALT is the
        // Cygnet onboard USER_BTN on PC13, which is noise-prone and has long-wire
        // susceptibility to cellular RF — included only in debug builds.
        #ifdef SONGBIRD_REVA
        // Rev A: take one finished gesture from the edge interrupt, which
        // has already timed and grouped the clicks (see buttonEdgeIsr above).
        // The ISR only stores edges. This loop heartbeats before it gets
        // here, so gesture handling is inside the liveness window.
        // One gesture per pass, so gestures made while this task was busy
        // are acted on one at a time, in order.
        uint32_t now = millis();
        uint8_t gestureClicks = buttonTakeGesture();
        if (gestureClicks > 0) {
            s_clickCount = gestureClicks;
            // The gesture is complete, so the shared code below must act on
            // it in this pass. That code decides by time since the first
            // click: a triple while the window is open, a double or single
            // once it has closed. Place the first-click time accordingly.
            s_firstClickTime = (gestureClicks >= 3) ? now : (now - TRIPLE_CLICK_TIMEOUT_MS);

            #ifdef DEBUG_MODE
            DEBUG_SERIAL.print("[MainTask] Click count: ");
            DEBUG_SERIAL.println(s_clickCount);
            #endif
        }
        #else
        #ifdef DEBUG_MODE
        bool rawButtonState = digitalRead(BUTTON_PIN) && digitalRead(BUTTON_PIN_ALT);
        #else
        bool rawButtonState = digitalRead(BUTTON_PIN);
        #endif
        uint32_t now = millis();

        // Multi-sample stability filter: only accept a state change after
        // BUTTON_STABLE_SAMPLES consecutive reads agree with the new state.
        if (rawButtonState != s_lastButtonState) {
            if (++s_stableCount >= BUTTON_STABLE_SAMPLES) {
                s_lastButtonState = rawButtonState;
                s_stableCount = 0;

                // Button pressed (active low)
                if (rawButtonState == LOW) {
                    s_clickCount++;
                    if (s_clickCount == 1) {
                        s_firstClickTime = now;
                    }

                    #ifdef DEBUG_MODE
                    DEBUG_SERIAL.print("[MainTask] Click count: ");
                    DEBUG_SERIAL.println(s_clickCount);
                    #endif
                }
            }
        } else {
            s_stableCount = 0;
        }
        #endif // SONGBIRD_REVA

        // Process click actions after timing window
        if (s_clickCount > 0) {
            uint32_t elapsed = now - s_firstClickTime;

            // Check for triple-click (mute toggle) - must check first
            if (s_clickCount >= 3 && elapsed < TRIPLE_CLICK_TIMEOUT_MS) {
                // Triple-click detected - toggle mute
                #ifdef DEBUG_MODE
                DEBUG_SERIAL.println("[MainTask] Triple-click - toggling mute");
                #endif
                audioToggleMute();
                s_clickCount = 0;
            }
            // Check for double-click (demo lock) - wait the full triple-click
            // timeout so an in-flight 3rd click can still promote to a triple.
            else if (s_clickCount == 2 && elapsed >= TRIPLE_CLICK_TIMEOUT_MS) {
                // Double-click detected - toggle demo lock
                #ifdef DEBUG_MODE
                DEBUG_SERIAL.println("[MainTask] Double-click - toggling demo lock");
                #endif

                // Guard: reject if transit lock is active (can't enable demo lock while transit locked)
                if (stateIsTransitLocked() && !stateIsDemoLocked()) {
                    #ifdef DEBUG_MODE
                    DEBUG_SERIAL.println("[MainTask] Demo lock rejected - transit lock is active");
                    #endif
                    audioQueueEvent(AUDIO_EVENT_ERROR);
                    s_clickCount = 0;
                }
                else if (stateIsDemoLocked()) {
                    // Unlock: restore previous mode
                    OperatingMode previousMode = stateGetPreDemoMode();
                    stateSetDemoLock(false, MODE_DEMO);
                    stateSetMode(previousMode);

                    // Schedule apply and the track note are separate. The note and
                    // the lock record are written even when demo was already
                    // the programmed schedule.
                    applyLockMode(previousMode);

                    audioQueueEvent(AUDIO_EVENT_DEMO_LOCK_OFF);
                    stateUpdateLockLED();

                    #ifdef DEBUG_MODE
                    DEBUG_SERIAL.print("[MainTask] Demo lock OFF, restored mode: ");
                    DEBUG_SERIAL.println(envGetModeName(previousMode));
                    #endif
                } else {
                    // Lock: save current mode and switch to demo
                    OperatingMode currentMode = s_currentConfig.mode;
                    stateSetDemoLock(true, currentMode);
                    stateSetMode(MODE_DEMO);

                    applyLockMode(MODE_DEMO);

                    audioQueueEvent(AUDIO_EVENT_DEMO_LOCK_ON);
                    stateUpdateLockLED();

                    #ifdef DEBUG_MODE
                    DEBUG_SERIAL.print("[MainTask] Demo lock ON, saved mode: ");
                    DEBUG_SERIAL.println(envGetModeName(currentMode));
                    #endif
                }

                s_clickCount = 0;
            }
            // Single click: wait for full timeout to ensure no more clicks coming
            else if (s_clickCount == 1 && elapsed >= TRIPLE_CLICK_TIMEOUT_MS) {
                // Single click - toggle transit lock
                #ifdef DEBUG_MODE
                DEBUG_SERIAL.println("[MainTask] Single-click - toggling transit lock");
                #endif

                // Guard: reject if demo lock is active (can't enable transit lock while demo locked)
                if (stateIsDemoLocked() && !stateIsTransitLocked()) {
                    #ifdef DEBUG_MODE
                    DEBUG_SERIAL.println("[MainTask] Transit lock rejected - demo lock is active");
                    #endif
                    audioQueueEvent(AUDIO_EVENT_ERROR);
                }
                else if (stateIsTransitLocked()) {
                    // Unlock: restore previous mode
                    OperatingMode previousMode = stateGetPreTransitMode();
                    stateSetTransitLock(false, MODE_DEMO);
                    stateSetMode(previousMode);

                    applyLockMode(previousMode);

                    audioQueueEvent(AUDIO_EVENT_TRANSIT_LOCK_OFF);
                    stateUpdateLockLED();

                    #ifdef DEBUG_MODE
                    DEBUG_SERIAL.print("[MainTask] Transit lock OFF, restored mode: ");
                    DEBUG_SERIAL.println(envGetModeName(previousMode));
                    #endif
                } else {
                    // Lock: save current mode and switch to transit
                    OperatingMode currentMode = s_currentConfig.mode;
                    stateSetTransitLock(true, currentMode);
                    stateSetMode(MODE_TRANSIT);

                    applyLockMode(MODE_TRANSIT);

                    audioQueueEvent(AUDIO_EVENT_TRANSIT_LOCK_ON);
                    stateUpdateLockLED();

                    #ifdef DEBUG_MODE
                    DEBUG_SERIAL.print("[MainTask] Transit lock ON, saved mode: ");
                    DEBUG_SERIAL.println(envGetModeName(currentMode));
                    #endif
                }

                s_clickCount = 0;
            }
            // Timeout with unexpected click count (safety reset)
            else if (elapsed >= TRIPLE_CLICK_TIMEOUT_MS) {
                s_clickCount = 0;
            }
        }

        // Periodic health check
        static uint32_t lastHealthCheck = 0;
        if (millis() - lastHealthCheck > HEALTH_CHECK_INTERVAL_MS) {
            lastHealthCheck = millis();

            #ifdef DEBUG_MODE
            tasksLogStackUsage();
            lowPowerLogStats();
            #endif
        }

        // Check for sleep request
        if (g_sleepRequested) {
            // Coordinate sleep with all tasks
            syncSetSleepReady(SLEEP_BIT_SENSOR);  // MainTask doesn't have its own bit

            if (syncWaitAllSleepReady(SLEEP_COORDINATION_TIMEOUT_MS)) {
                // All tasks ready - enter sleep
                audioPlayEvent(AUDIO_EVENT_SLEEP, s_currentConfig.audioVolume);

                if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
                    stateSave();
                    notecardEnterSleep();
                    // Should not return
                    syncReleaseI2C();
                }
            }

            // Sleep failed or timed out
            g_sleepRequested = false;
            syncClearSleepBits();
        }

        // A lock or mode change whose note write failed (no card.time yet,
        // or the bus was busy) stays pending. Retry on the sync-check cadence
        // so a later reset cannot drop it, without polling card.time every
        // main-loop pass.
        if (stateLockPersistPending()) {
            static uint32_t s_lastLockPersistTry = 0;
            uint32_t persistNow = millis();
            if ((uint32_t)(persistNow - s_lastLockPersistTry) >= SYNC_CHECK_INTERVAL_MS) {
                s_lastLockPersistTry = persistNow;
                if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
                    statePersistLocks();
                    syncReleaseI2C();
                }
            }
        }

        // While a lock is held, rewrite the same note about once a day so
        // its card.time stamp does not age out at 7 days.
        if (stateIsTransitLocked() || stateIsDemoLocked()) {
            static uint32_t s_lastRefreshCheck = 0;
            uint32_t refreshNow = millis();
            if ((uint32_t)(refreshNow - s_lastRefreshCheck) >= LOCK_PERSIST_REFRESH_CHECK_MS) {
                s_lastRefreshCheck = refreshNow;
                if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
                    uint32_t epoch = 0;
                    if (notecardGetEpoch(&epoch)) {
                        stateConsiderLockRefresh(epoch);
                    }
                    if (stateLockPersistPending()) {
                        statePersistLocks();
                    }
                    syncReleaseI2C();
                }
            }
        }

        // A failed program waits, from 5 s doubling to 5 min. A new desired
        // schedule tries immediately. Success advances s_appliedSchedule.
        programDesiredSchedule(true);

        vTaskDelay(pdMS_TO_TICKS(MAIN_LOOP_INTERVAL_MS));
    }
}

// =============================================================================
// SensorTask Implementation
// =============================================================================

void SensorTask(void* pvParameters) {
    (void)pvParameters;

    // Wait for system ready
    while (!g_systemReady) {
        beatDelay(100);
    }

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[SensorTask] Starting");
    #endif

    // Note: Sensors are now initialized in main.cpp setup() for reliability
    // at low battery voltage. If init failed there, try again here.
    if (!sensorsIsAvailable()) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[SensorTask] Sensors not available, attempting init...");
        #endif
        if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
            sensorsInit();
            syncReleaseI2C();
        }
    }

    TickType_t lastWakeTime = xTaskGetTickCount();
    SensorData data;

    // Tick of the last accepted sample. The pressure plausibility gate only
    // applies when the baseline is fresh: lastPressure persists across reboots
    // in saved state, and a device that was powered off and moved (e.g. flown)
    // must not have every new sample rejected against a stale baseline.
    TickType_t lastAcceptedTick = 0;
    bool haveAcceptedSample = false;

    // Anchor for pressure_change. The flag used to clear on the next sample
    // and the edge detector then compared against previousPressure, so a
    // POR-band reading that slipped the plausibility gate (or oscillated
    // inside it) re-fired every cycle with the same alert_value. The anchor
    // is the sample we last reported; the cooldown is how long that report
    // stays quiet. Task-local: a reboot may emit one more note, which is the
    // same as any other fresh baseline. Not persisted.
    float pressureAlertAnchorHpa = NAN;
    uint32_t pressureAlertAtMs = 0;

    // Quiet interval for humidity_high. The latch clears as soon as a sample
    // falls below the threshold by SENSOR_HUMIDITY_ALERT_CLEAR_MARGIN_PCT, so
    // a constant ~92% RH power-on sample interleaved with a real reading
    // re-fired on every spike. Remember when this task last sent the note.
    // Same lifetime as the pressure anchor: task-local, not persisted.
    bool haveHumidityHighNote = false;
    uint32_t humidityHighNoteMs = 0;

    // Track USB power state to detect changes
    // Start with "unknown" state (-1) to force initial configuration
    static int8_t s_lastUsbPowered = -1;

    for (;;) {
        tasksHeartbeatCurrent();

        // Check for sleep request
        if (g_sleepRequested) {
            syncSetSleepReady(SLEEP_BIT_SENSOR);
            vTaskSuspend(NULL);
            continue;
        }

        // Get current config
        SongbirdConfig config;
        tasksGetConfig(&config);

        // Check if sensors should be read in current mode
        uint32_t interval = envGetSensorIntervalMs(&config);
        if (interval == 0) {
            // Sleep mode - sensors disabled, just wait
            beatDelay(SLEEP_MODE_SENSOR_WAIT_MS);
            continue;
        }

        // Read sensors. Drop any previous voltage first so a missed I2C
        // transaction cannot reuse a stale pack sample for low_battery.
        bool readSuccess = false;
        data.voltage = 0.0f;
        if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
            readSuccess = sensorsRead(&data);

            // Instant card.voltage, or the live _log.qo sample when that
            // average is millivolt-flat / divergent. 0 is an explicit failure:
            // do not keep the previous reading.
            data.voltage = 0.0f;
            bool usbPowered = false;
            bool usbKnown = false;
            data.voltage = sampleHostVoltage(&usbPowered, &usbKnown);

            #ifdef SONGBIRD_REVA
            // Rev A: take USB presence from the BQ25628E, the part that
            // switches the power path. card.voltage reports it too (the
            // Notecard's VUSB pin is on VBUS); the charger still answers
            // when that request fails.
            ChargerStatus chg;
            tasksHeartbeatCurrent();
            if (chargerRead(&chg)) {
                usbPowered = chg.vbusPresent;
                usbKnown = true;

                #ifdef DEBUG_MODE
                // One line per sensor read: enough to draw the cell's
                // discharge curve under the real load from a console log.
                DEBUG_SERIAL.print("[Charger] ");
                DEBUG_SERIAL.print(chg.vbusPresent ? "USB, " : "battery, ");
                DEBUG_SERIAL.print(chargerStateName(chg.chargeState));
                DEBUG_SERIAL.print(", VBAT ");
                DEBUG_SERIAL.print(s_lastChargerMv);
                DEBUG_SERIAL.print(" mV, card.voltage ");
                DEBUG_SERIAL.print(s_lastCardVolts, 3);
                DEBUG_SERIAL.print(" V, used ");
                DEBUG_SERIAL.print(data.voltage, 3);
                DEBUG_SERIAL.print(" V, status 0x");
                DEBUG_SERIAL.print(chg.status0, HEX);
                DEBUG_SERIAL.print(", fault 0x");
                DEBUG_SERIAL.println(chg.fault, HEX);
                #endif
            }
            #endif

            // Check for USB power state change and toggle Mojo monitoring.
            // A failed card.voltage must not look like "switched to battery".
            int8_t currentUsbState = usbPowered ? 1 : 0;
            if (usbKnown && currentUsbState != s_lastUsbPowered) {
                #ifdef DEBUG_MODE
                DEBUG_SERIAL.print("[SensorTask] USB power state changed: ");
                DEBUG_SERIAL.println(usbPowered ? "USB powered" : "battery powered");
                #endif

                // Enable Mojo when on battery, disable when on USB
                notecardConfigureMojo(!usbPowered, config.mode);
                s_lastUsbPowered = currentUsbState;
            }

            // Get motion status
            data.motion = notecardGetMotion() || stateGetAndClearMotion();

            syncReleaseI2C();
        }

        // Plausibility gate: a pressure step larger than any physical process
        // can produce in one interval means the sensor returned garbage (seen in
        // the field as a per-device constant ~600-770 hPa after the BME280 was
        // reset by a supply dip). Re-read once; if it is still implausible, drop
        // the sample so it neither raises an alert nor becomes the new baseline.
        if (readSuccess) {
            float lastPressure = stateGetLastPressure();
            bool baselineFresh = haveAcceptedSample &&
                (xTaskGetTickCount() - lastAcceptedTick) <=
                    pdMS_TO_TICKS(SENSOR_PRESSURE_GATE_MAX_GAP_MS);
            if (baselineFresh && !isnan(lastPressure) && lastPressure > 0 &&
                fabs(data.pressure - lastPressure) > SENSOR_PRESSURE_JUMP_REJECT_HPA) {
                #ifdef DEBUG_MODE
                DEBUG_SERIAL.print("[SensorTask] Implausible pressure step ");
                DEBUG_SERIAL.print(lastPressure, 1);
                DEBUG_SERIAL.print(" -> ");
                DEBUG_SERIAL.print(data.pressure, 1);
                DEBUG_SERIAL.println(" hPa - re-reading");
                #endif
                SensorData retry;
                bool retryOk = false;
                if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
                    retryOk = sensorsRead(&retry);
                    syncReleaseI2C();
                }
                if (retryOk && fabs(retry.pressure - lastPressure) <= SENSOR_PRESSURE_JUMP_REJECT_HPA) {
                    // Keep voltage/motion gathered above, take the fresh readings
                    data.temperature = retry.temperature;
                    data.humidity = retry.humidity;
                    data.pressure = retry.pressure;
                } else {
                    #ifdef DEBUG_MODE
                    DEBUG_SERIAL.println("[SensorTask] Sample still implausible - discarding");
                    #endif
                    readSuccess = false;
                }
            }
        }

        if (readSuccess) {
            // Check for alerts. Pressure is anchored to the last reported
            // sample and quiet for SENSOR_PRESSURE_ALERT_COOLDOWN_MS.
            // humidity_high stays quiet for SENSOR_HUMIDITY_ALERT_COOLDOWN_MS
            // after its own note, so a latch cleared by a real sample cannot
            // re-arm on the next spike inside that interval.
            uint32_t nowMs = millis();
            uint8_t currentAlerts = stateGetAlerts();
            uint8_t newAlerts = sensorsCheckAlerts(&data, &config,
                                                    stateGetLastPressure(),
                                                    currentAlerts,
                                                    pressureAlertAnchorHpa,
                                                    nowMs,
                                                    pressureAlertAtMs,
                                                    haveHumidityHighNote,
                                                    humidityHighNoteMs);

            // Process new alerts. Record both anchors before the clear check
            // so a note we just queued starts its quiet interval on this sample.
            if (newAlerts != 0) {
                for (uint8_t flag = 1; flag != 0; flag <<= 1) {
                    if (newAlerts & flag) {
                        if (flag & ALERT_FLAG_HUMIDITY_HIGH) {
                            haveHumidityHighNote = true;
                            humidityHighNoteMs = nowMs;
                        }
                        if (flag & ALERT_FLAG_PRESSURE_DELTA) {
                            pressureAlertAnchorHpa = data.pressure;
                            pressureAlertAtMs = nowMs;
                        }

                        // Build alert
                        Alert alert;
                        sensorsBuildAlert(flag, &data, &config, &alert);

                        // Queue alert note
                        NoteQueueItem noteItem;
                        noteItem.type = NOTE_TYPE_ALERT;
                        memcpy(&noteItem.data.alert, &alert, sizeof(Alert));
                        syncQueueNote(&noteItem);

                        // Queue audio
                        if (flag & (ALERT_FLAG_TEMP_HIGH | ALERT_FLAG_TEMP_LOW)) {
                            audioQueueEvent(AUDIO_EVENT_TEMP_ALERT);
                        } else if (flag & (ALERT_FLAG_HUMIDITY_HIGH | ALERT_FLAG_HUMIDITY_LOW)) {
                            audioQueueEvent(AUDIO_EVENT_HUMIDITY_ALERT);
                        } else if (flag & ALERT_FLAG_LOW_BATTERY) {
                            audioQueueEvent(AUDIO_EVENT_LOW_BATTERY);
                        }

                        // Mark alert as sent
                        stateSetAlert(flag);
                    }
                }
            }

            // Check for cleared alerts. Uses the pre-update mask so a flag
            // set above is not cleared in this same pass.
            uint8_t clearedAlerts = sensorsCheckAlertsCleared(&data, &config,
                                                              currentAlerts,
                                                              pressureAlertAnchorHpa,
                                                              nowMs,
                                                              pressureAlertAtMs);
            for (uint8_t flag = 1; flag != 0; flag <<= 1) {
                if (clearedAlerts & flag) {
                    stateClearAlert(flag);
                }
            }

            // Update state
            stateUpdateLastPressure(data.pressure);
            lastAcceptedTick = xTaskGetTickCount();
            haveAcceptedSample = true;
            if (data.motion) {
                stateSetMotion(true);
            }

            // Queue track note
            NoteQueueItem noteItem;
            noteItem.type = NOTE_TYPE_TRACK;
            noteItem.forceSync = false;  // Regular sensor readings use mode-based sync
            memcpy(&noteItem.data.track, &data, sizeof(SensorData));
            syncQueueNote(&noteItem);
        } else {
            // BME280 reads fail when the rail sags. The pack sample is
            // independent; still raise low_battery from it.
            queueLowBatteryAlert(&config, data.voltage);
        }

        // Wait for next interval (interval guaranteed > 0 here due to check above)
        beatDelayUntil(&lastWakeTime, interval);
    }
}

// =============================================================================
// AudioTask Implementation
// =============================================================================

void AudioTask(void* pvParameters) {
    (void)pvParameters;

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[AudioTask] Starting");
    #endif

    AudioQueueItem item;
    bool locateActive = false;
    TickType_t locateEndTime = 0;

    for (;;) {
        // Check for sleep request
        if (g_sleepRequested && !locateActive) {
            syncSetSleepReady(SLEEP_BIT_AUDIO);
            vTaskSuspend(NULL);
            continue;
        }

        // Idle used to block forever on the queue, so this task never looked
        // alive to the watchdog. A 1 s timeout still returns as soon as an
        // event is queued.
        tasksHeartbeatCurrent();
        TickType_t waitTime = locateActive ? pdMS_TO_TICKS(50)
                                           : pdMS_TO_TICKS(WATCHDOG_LIVENESS_SLICE_MS);

        // Check for audio events
        if (syncReceiveAudio(&item, waitTime)) {
            switch (item.event) {
                case AUDIO_EVENT_LOCATE_STOP:
                    locateActive = false;
                    break;

                case AUDIO_EVENT_LOCATE_START:
                    locateActive = true;
                    locateEndTime = xTaskGetTickCount() +
                                    pdMS_TO_TICKS(item.locateDurationSec * 1000);
                    break;

                case AUDIO_EVENT_CUSTOM_TONE:
                    audioPlayTone(item.frequency, item.durationMs, audioGetVolume());
                    break;

                default:
                    audioPlayEvent(item.event, audioGetVolume());
                    break;
            }
        }

        // Handle locate mode
        if (locateActive) {
            if (xTaskGetTickCount() >= locateEndTime) {
                locateActive = false;
            } else {
                // Play locate beep
                audioPlayEvent(AUDIO_EVENT_LOCATE_START, audioGetVolume());
                vTaskDelay(pdMS_TO_TICKS(LOCATE_PAUSE_MS));
            }
        }
    }
}

// =============================================================================
// CommandTask Implementation
// =============================================================================

// Passed to commandsDrain() for one poll. The drain loop itself stays free
// of FreeRTOS and I2C so the native tests run it directly.
struct CommandDrainContext {
    const SongbirdConfig* config;
};

// Lifetime count of command acks that syncQueueNote() refused. The note
// queue holds NOTE_QUEUE_SIZE items and the send does not block; CommandTask
// records the drop and keeps draining.
static volatile uint32_t s_commandAckDrops = 0;

// Top of every commandsDrain() iteration, before the I2C mutex wait.
static void commandDrainHeartbeat(void* ctx) {
    (void)ctx;
    tasksHeartbeatCurrent();
}

// One note.get. A mutex timeout is reported as "no command", which stops
// the drain the same way an empty command.qi does. The mutex is released
// before the command runs so the bus is free between notes.
static bool commandDrainGet(Command* cmd, void* ctx) {
    (void)ctx;
    if (cmd == NULL) {
        return false;
    }
    if (!syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
        return false;
    }
    bool hasCommand = notecardGetCommand(cmd);
    syncReleaseI2C();
    return hasCommand;
}

static void commandDrainExec(const Command* cmd, void* ctx) {
    const SongbirdConfig* config = ((const CommandDrainContext*)ctx)->config;

    CommandAck ack;
    commandsExecute(cmd, config, &ack);

    // unlock clears a lock. The mutex was released before the command ran,
    // so the overwrite of lock.dbx happens here, before the next host reset
    // can read the old note back.
    if (stateLockPersistPending()) {
        if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
            statePersistLocks();
            syncReleaseI2C();
        }
    }

    if (config->cmdAckEnabled) {
        NoteQueueItem noteItem;
        noteItem.type = NOTE_TYPE_CMD_ACK;
        memcpy(&noteItem.data.ack, &ack, sizeof(CommandAck));
        if (!syncQueueNote(&noteItem)) {
            s_commandAckDrops++;
            #ifdef DEBUG_MODE
            DEBUG_SERIAL.print("[CommandTask] Ack dropped, note queue full (total ");
            DEBUG_SERIAL.print((unsigned long)s_commandAckDrops);
            DEBUG_SERIAL.println(")");
            #endif
        }
    }
}

void CommandTask(void* pvParameters) {
    (void)pvParameters;

    // Wait for system ready
    while (!g_systemReady) {
        beatDelay(100);
    }

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[CommandTask] Starting");
    #endif

    for (;;) {
        tasksHeartbeatCurrent();

        // Check for sleep request
        if (g_sleepRequested) {
            syncSetSleepReady(SLEEP_BIT_COMMAND);
            vTaskSuspend(NULL);
            continue;
        }

        // Get current config
        SongbirdConfig config;
        tasksGetConfig(&config);

        // Drain command.qi within a bounded budget. notecardGetCommand() returns
        // one note per call, so a backlog previously cleared at one command per
        // poll interval (up to 60s each in storage mode). commandsDrain() stops
        // when the queue is empty or COMMAND_DRAIN_MAX_PER_POLL is reached.
        // commandDrainHeartbeat() runs at the top of each iteration, before
        // commandDrainGet() takes the I2C mutex (M7).
        CommandDrainContext drainCtx;
        drainCtx.config = &config;
        commandsDrain(commandDrainGet, commandDrainExec, commandDrainHeartbeat,
                      &drainCtx, COMMAND_DRAIN_MAX_PER_POLL);

        // Wait for next poll
        uint32_t interval = envGetCommandPollIntervalMs(&config);
        beatDelay(interval > 0 ? interval : 1000);
    }
}

// =============================================================================
// NotecardTask Implementation
// =============================================================================

void NotecardTask(void* pvParameters) {
    (void)pvParameters;

    // Wait for system ready
    while (!g_systemReady) {
        beatDelay(100);
    }

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[NotecardTask] Starting");
    #endif

    uint32_t lastSyncCheck = 0;
    NoteQueueItem item;

    for (;;) {
        tasksHeartbeatCurrent();

        // Check for sleep request
        if (g_sleepRequested) {
            syncSetSleepReady(SLEEP_BIT_NOTECARD);
            vTaskSuspend(NULL);
            continue;
        }

        // Get current config
        SongbirdConfig config;
        tasksGetConfig(&config);

        // Process note queue
        if (syncReceiveNote(&item, 100)) {
            if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
                switch (item.type) {
                    case NOTE_TYPE_TRACK:
                        notecardSendTrackNote(&item.data.track, config.mode, item.forceSync);
                        break;

                    case NOTE_TYPE_ALERT:
                        notecardSendAlertNote(&item.data.alert);
                        break;

                    case NOTE_TYPE_CMD_ACK:
                        notecardSendCommandAck(&item.data.ack);
                        break;

                    case NOTE_TYPE_HEALTH:
                        notecardSendHealthNote(&item.data.health);
                        break;
                }
                syncReleaseI2C();
            }
        }

        // Periodic sync check
        if (millis() - lastSyncCheck > SYNC_CHECK_INTERVAL_MS) {
            lastSyncCheck = millis();

            if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
                // Check GPS status
                bool hasLock;
                double lat, lon;
                uint32_t timeSec;
                bool isActive = false;
                bool hasSignal = false;
                if (notecardGetGPSStatus(&hasLock, &lat, &lon, &timeSec, &isActive, &hasSignal)) {
                    if (hasLock && timeSec < 10) {
                        // Fresh GPS fix
                        stateUpdateGpsFixTime();
                        audioQueueEvent(AUDIO_EVENT_GPS_LOCK);
                    }
                }

                // GPS Power Management for Transit Mode
                // Monitor GPS activity and disable if no signal after timeout
                // After retry interval, re-enable GPS to try again
                if (config.mode == MODE_TRANSIT && config.gpsPowerSaveEnabled) {
                    bool gpsIsDisabled = stateIsGpsPowerSaving();
                    bool wasActive = stateGetGpsWasActive();
                    uint32_t activeStartTime = stateGetGpsActiveStartTime();
                    uint32_t now = millis();

                    if (gpsIsDisabled) {
                        // GPS is disabled - check if it's time to retry
                        uint32_t retryIntervalMs = (uint32_t)config.gpsRetryIntervalMin * 60UL * 1000UL;
                        uint32_t lastRetry = stateGetLastGpsRetryTime();
                        uint32_t elapsed = now - lastRetry;

                        if (elapsed >= retryIntervalMs) {
                            // Time to retry - re-enable GPS
                            #ifdef DEBUG_MODE
                            DEBUG_SERIAL.print("[NotecardTask] GPS retry interval elapsed (");
                            DEBUG_SERIAL.print(config.gpsRetryIntervalMin);
                            DEBUG_SERIAL.println(" min) - re-enabling GPS");
                            #endif
                            NotecardSchedule gpsSchedule = notecardScheduleFor(config.mode, &config);
                            if (notecardEnableTransitGPS(&gpsSchedule)) {
                                stateSetGpsPowerSaving(false);
                                stateSetGpsActiveStartTime(0);
                                stateSetLastGpsRetryTime(now);
                            }
                        }
                    } else {
                        // GPS is enabled - monitor for signal timeout

                        // Detect transition from inactive to active
                        if (isActive && !wasActive) {
                            // GPS just became active - start timing if no signal
                            if (!hasSignal && !hasLock) {
                                #ifdef DEBUG_MODE
                                DEBUG_SERIAL.println("[NotecardTask] GPS became active without signal - starting timeout");
                                #endif
                                stateSetGpsActiveStartTime(now);
                            }
                        }

                        // Check if we have signal or lock - reset timeout tracking
                        if (hasSignal || hasLock) {
                            if (activeStartTime != 0) {
                                #ifdef DEBUG_MODE
                                DEBUG_SERIAL.println("[NotecardTask] GPS has signal - clearing timeout");
                                #endif
                                stateSetGpsActiveStartTime(0);
                            }
                        }
                        // Check if active without signal for too long
                        else if (isActive && activeStartTime != 0) {
                            uint32_t timeoutMs = (uint32_t)config.gpsSignalTimeoutMin * 60UL * 1000UL;
                            uint32_t activeElapsed = now - activeStartTime;

                            if (activeElapsed >= timeoutMs) {
                                // Timeout - disable GPS to save power
                                #ifdef DEBUG_MODE
                                DEBUG_SERIAL.print("[NotecardTask] GPS active ");
                                DEBUG_SERIAL.print(config.gpsSignalTimeoutMin);
                                DEBUG_SERIAL.println(" min without signal - disabling GPS");
                                #endif
                                if (notecardDisableGPS()) {
                                    stateSetGpsPowerSaving(true);
                                    stateSetGpsActiveStartTime(0);
                                    stateSetLastGpsRetryTime(now);
                                }
                            }
                        }
                        // If not active and was active (transition to inactive)
                        else if (!isActive && wasActive && activeStartTime != 0) {
                            // GPS went inactive while we were timing - reset
                            #ifdef DEBUG_MODE
                            DEBUG_SERIAL.println("[NotecardTask] GPS went inactive - resetting timeout");
                            #endif
                            stateSetGpsActiveStartTime(0);
                        }
                    }

                    // Update previous active state for next iteration
                    stateSetGpsWasActive(isActive);
                }

                // Demo mode uses hub.set mode:"continuous" sync:true, which
                // already keeps the connection synced. An explicit hub.sync
                // here every ~5s is redundant and burns battery/cell (M3).

                syncReleaseI2C();
            }
        }
    }
}

// =============================================================================
// EnvTask Implementation
// =============================================================================

void EnvTask(void* pvParameters) {
    (void)pvParameters;

    // Wait for system ready
    while (!g_systemReady) {
        beatDelay(100);
    }

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[EnvTask] Starting");
    #endif

    SongbirdConfig lastConfig;
    tasksGetConfig(&lastConfig);

    for (;;) {
        tasksHeartbeatCurrent();

        // Check for sleep request
        if (g_sleepRequested) {
            syncSetSleepReady(SLEEP_BIT_ENV);
            vTaskSuspend(NULL);
            continue;
        }

        // Check if environment variables modified
        bool modified = false;
        if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
            modified = envCheckModified();
            syncReleaseI2C();
        }

        if (modified) {
            // Fetch new configuration
            SongbirdConfig newConfig;
            tasksGetConfig(&newConfig);  // Start with current

            if (syncAcquireI2C(I2C_MUTEX_TIMEOUT_MS)) {
                envFetchConfig(&newConfig);
                syncReleaseI2C();
            }

            // Check if config actually changed
            if (envConfigChanged(&lastConfig, &newConfig)) {
                // Log which specific values changed (always, for demo visibility)
                envLogConfigChanges(&lastConfig, &newConfig);

                // Send to MainTask
                syncQueueConfig(&newConfig);

                // Update our copy
                memcpy(&lastConfig, &newConfig, sizeof(SongbirdConfig));
            }
        }

        beatDelay(ENV_POLL_INTERVAL_MS);
    }
}
