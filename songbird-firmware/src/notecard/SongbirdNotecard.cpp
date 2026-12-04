/**
 * @file SongbirdNotecard.cpp
 * @brief Notecard communication implementation
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#include "SongbirdNotecard.h"
#include "SongbirdSchedule.h"
#include "SongbirdEnvParse.h"
#include "SongbirdState.h"
#include "SongbirdLockPersist.h"
#include "SongbirdPower.h"
#include <string.h>
#include "SongbirdTasks.h"
#include "SongbirdLiveness.h"
#include "SongbirdSync.h"
#include <Wire.h>
#include <STM32FreeRTOS.h>

// =============================================================================
// Module State
// =============================================================================

static Notecard s_notecard;
static bool s_initialized = false;
static uint32_t s_errorCount = 0;
static uint32_t s_lastEnvModCount = 0;
static delayMsFn s_noteDelayMs = NULL;

// Beat the caller, then kick only when every task is inside its period.
// Before the scheduler marks the system ready there is nothing to aggregate
// and the watchdog is not armed yet.
static void watchdogKickIfAlive(void) {
    tasksHeartbeatCurrent();
    if (!g_systemReady || taskLivenessAllFresh(millis(), WATCHDOG_LIVENESS_PERIOD_MS)) {
        powerWatchdogRefresh();
    }
}

// note-c's I2C wait is _i2cNoteQueryLength, which calls NoteDelayMs(50)
// between polls for the whole segment, including while a {heartbeat}
// response is outstanding and again after that response restarts the
// transaction. Retries call NoteDelayMs(500). The longest single delay on
// this path is 1000 ms (receive retry / NACK wait). The hook runs at the
// start of that delay, then one Wire transaction can take I2C_TIMEOUT_TICK
// (100 ms) before the next delay. That gap is about 1.1 s, under the
// ~24.8 s fast-LSI window, so the library's 30 s default timeout can stay.
// The kick is suppressed when another task has gone stale.
// Songbird's begin() is I2C. The serial transport is not used; its
// non-turbo wait also delays (10 ms). cardTurboIO would busy-wait and is
// left off.
static void notecardDelayMs(uint32_t ms) {
    watchdogKickIfAlive();
    if (s_noteDelayMs != NULL) {
        s_noteDelayMs(ms);
    }
}

// Kick on both sides of every host request so notecardConfigure()'s eight
// transactions, and queueImmediateTrackNote()'s card.voltage / card.motion,
// cannot run as one un-kicked block after the watchdog is armed.
static J* notecardRequest(J* req) {
    watchdogKickIfAlive();
    J* rsp = s_notecard.requestAndResponse(req);
    watchdogKickIfAlive();
    return rsp;
}

// =============================================================================
// Helper Macros
// =============================================================================

#define NC_ERROR() do { s_errorCount++; } while(0)

// =============================================================================
// Initialization
// =============================================================================

bool notecardInit(void) {
    s_notecard.begin();

    // Leave note-c's request timeout at its default (30 s). Shortening it
    // changed Notecard I/O on both boards. The delay hook above kicks during
    // the wait, so a 30 s segment does not run the IWDG out.

    mallocFn mallocHook = NULL;
    freeFn freeHook = NULL;
    delayMsFn delayHook = NULL;
    getMsFn msHook = NULL;
    NoteGetFn(&mallocHook, &freeHook, &delayHook, &msHook);
    s_noteDelayMs = delayHook;
    if (mallocHook != NULL && freeHook != NULL && msHook != NULL) {
        NoteSetFn(mallocHook, freeHook, notecardDelayMs, msHook);
    }

    // Verify Notecard is responding
    J* req = s_notecard.newRequest("card.version");
    J* rsp = notecardRequest(req);

    if (rsp == NULL) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] Not responding");
        #endif
        NC_ERROR();
        return false;
    }

    if (s_notecard.responseError(rsp)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] Version request failed");
        #endif
        s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    #ifdef DEBUG_MODE
    const char* version = JGetString(rsp, "version");
    DEBUG_SERIAL.print("[Notecard] Version: ");
    DEBUG_SERIAL.println(version ? version : "unknown");
    #endif

    s_notecard.deleteResponse(rsp);
    s_initialized = true;
    s_errorCount = 0;

    return true;
}

bool notecardIsAvailable(void) {
    return s_initialized;
}

Notecard* notecardGetInstance(void) {
    return &s_notecard;
}

// =============================================================================
// Configuration
// =============================================================================

static bool notecardSendPlannedHub(const NotecardRequestPlan* plan) {
    if (plan == NULL || !plan->sendHubMode || plan->hubMode == NULL) {
        return false;
    }

    J* req = s_notecard.newRequest("hub.set");
    JAddStringToObject(req, "product", PRODUCT_UID);
    JAddStringToObject(req, "mode", plan->hubMode);
    if (plan->sendImmediateSync) {
        JAddBoolToObject(req, "sync", true);
    }
    if (plan->sendOutboundInbound) {
        JAddNumberToObject(req, "outbound", plan->outboundMin);
        JAddNumberToObject(req, "inbound", plan->inboundMin);
    }
    if (plan->sendDuration) {
        JAddNumberToObject(req, "duration", plan->durationMin);
    }

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] hub.set failed");
        #endif
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }
    s_notecard.deleteResponse(rsp);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[Notecard] Configured hub.set ");
    DEBUG_SERIAL.print(plan->hubMode);
    if (plan->sendOutboundInbound) {
        DEBUG_SERIAL.print(" outbound ");
        DEBUG_SERIAL.print(plan->outboundMin);
        DEBUG_SERIAL.print(" inbound ");
        DEBUG_SERIAL.print(plan->inboundMin);
    }
    DEBUG_SERIAL.println();
    #endif

    return true;
}

static bool notecardSendPlannedLocation(const NotecardRequestPlan* plan) {
    if (plan == NULL || !plan->sendLocation || plan->locationMode == NULL) {
        return plan != NULL && !plan->sendLocation;
    }

    J* req = s_notecard.newRequest("card.location.mode");
    JAddStringToObject(req, "mode", plan->locationMode);
    if (plan->sendGpsSeconds) {
        JAddNumberToObject(req, "seconds", plan->gpsPeriodSec);
    }

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[Notecard] GPS mode ");
    DEBUG_SERIAL.print(plan->locationMode);
    if (plan->sendGpsSeconds) {
        DEBUG_SERIAL.print(" period ");
        DEBUG_SERIAL.print(plan->gpsPeriodSec);
        DEBUG_SERIAL.println("s");
    } else {
        DEBUG_SERIAL.println();
    }
    #endif

    return true;
}

bool notecardConfigure(const NotecardSchedule* schedule) {
    if (!s_initialized || schedule == NULL) {
        return false;
    }

    NotecardRequestPlan plan = notecardRequestPlan(schedule, false);
    if (!notecardSendPlannedHub(&plan)) {
        return false;
    }

    // Configure Mojo power monitoring (periodic readings)
    // Mojo is automatically detected if connected before Notecard power-on
    // Note: Mojo monitoring may be disabled later if USB power is detected
    notecardConfigureMojo(true, schedule->mode);

    // Enable Outboard DFU and report firmware version
    // These calls enable over-the-air firmware updates via Notehub
    if (!notecardEnableODFU()) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] Warning: ODFU setup failed");
        #endif
        // Continue anyway - ODFU is optional but recommended
    }

    if (!notecardReportFirmwareVersion()) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] Warning: Version reporting failed");
        #endif
        // Continue anyway
    }

    // Enable cell tower and Wi-Fi triangulation for location
    // This provides location even when GPS is off (demo mode) or unavailable
    if (!notecardConfigureTriangulation()) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] Warning: Triangulation setup failed");
        #endif
        // Continue anyway - triangulation is optional but improves location coverage
    }

    // Configure voltage monitoring for LiPo battery
    // This enables accurate battery percentage and low battery alerts
    if (!notecardConfigureVoltage()) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] Warning: Voltage configuration failed");
        #endif
        // Continue anyway - voltage readings will still work, just less accurate
    }

    // card.location.mode is part of the schedule. A failure leaves the
    // applied-schedule record unchanged so MainTask retries.
    if (!notecardSendPlannedLocation(&plan)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] Warning: GPS configuration failed");
        #endif
        return false;
    }

    // Configure location tracking (only enabled in transit mode).
    // A failure retries the whole configure. The interval-only path does
    // not call this, so a sync change cannot restart an open journey.
    if (!notecardConfigureTracking(schedule->mode)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] Warning: Tracking configuration failed");
        #endif
        return false;
    }

    return true;
}

bool notecardApplyIntervals(const NotecardSchedule* schedule) {
    if (!s_initialized || schedule == NULL) {
        return false;
    }

    // Mode is unchanged. Send hub.set outbound/inbound (and the hub mode,
    // so the periodic session stays put) and, in transit, the GPS period.
    // Mojo, ODFU, triangulation, voltage, and card.location.track are left
    // alone.
    NotecardRequestPlan plan = notecardRequestPlan(schedule, true);
    if (!notecardSendPlannedHub(&plan)) {
        return false;
    }
    return notecardSendPlannedLocation(&plan);
}

bool notecardSetupTemplates(void) {
    if (!s_initialized) {
        return false;
    }

    bool success = true;

    // Template for track.qo
    {
        J* req = s_notecard.newRequest("note.template");
        JAddStringToObject(req, "file", NOTEFILE_TRACK);
        JAddStringToObject(req, "format", "compact");
        JAddNumberToObject(req, "port", 10);

        J* body = JCreateObject();
        JAddNumberToObject(body, "temp", TFLOAT32);
        JAddNumberToObject(body, "humidity", TFLOAT32);
        JAddNumberToObject(body, "pressure", TFLOAT32);
        JAddNumberToObject(body, "_time", TINT32);
        JAddBoolToObject(body, "motion", TBOOL);
        JAddStringToObject(body, "mode", "xxxxxxxxxxxx");  // 12 char max
        JAddBoolToObject(body, "transit_locked", TBOOL);
        JAddBoolToObject(body, "demo_locked", TBOOL);
        // gps_power_saving is emitted by notecardSendTrackNote(); it must be in
        // the compact template or the Notecard drops it and ingest never sees
        // body.gps_power_saving (firmware<->cloud contract H7).
        JAddBoolToObject(body, "gps_power_saving", TBOOL);
        JAddItemToObject(req, "body", body);

        J* rsp = notecardRequest(req);
        if (rsp == NULL || s_notecard.responseError(rsp)) {
            #ifdef DEBUG_MODE
            DEBUG_SERIAL.print("[Notecard] track.qo template failed: ");
            if (rsp) {
                const char* err = JGetString(rsp, "err");
                DEBUG_SERIAL.println(err ? err : "unknown error");
            } else {
                DEBUG_SERIAL.println("no response");
            }
            #endif
            success = false;
            NC_ERROR();
        }
        if (rsp) s_notecard.deleteResponse(rsp);
    }

    // Template for alert.qo
    {
        J* req = s_notecard.newRequest("note.template");
        JAddStringToObject(req, "file", NOTEFILE_ALERT);
        JAddStringToObject(req, "format", "compact");
        JAddNumberToObject(req, "port", 11);

        J* body = JCreateObject();
        JAddStringToObject(body, "type", "xxxxxxxxxxxxxxxx");  // 16 char max
        JAddNumberToObject(body, "value", TFLOAT32);
        JAddNumberToObject(body, "threshold", TFLOAT32);
        JAddNumberToObject(body, "_time", TINT32);
        // 64 char placeholder for message
        JAddStringToObject(body, "message", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
        JAddItemToObject(req, "body", body);

        J* rsp = notecardRequest(req);
        if (rsp == NULL || s_notecard.responseError(rsp)) {
            #ifdef DEBUG_MODE
            DEBUG_SERIAL.print("[Notecard] alert.qo template failed: ");
            if (rsp) {
                const char* err = JGetString(rsp, "err");
                DEBUG_SERIAL.println(err ? err : "unknown error");
            } else {
                DEBUG_SERIAL.println("no response");
            }
            #endif
            success = false;
            NC_ERROR();
        }
        if (rsp) s_notecard.deleteResponse(rsp);
    }

    // Template for command_ack.qo
    {
        J* req = s_notecard.newRequest("note.template");
        JAddStringToObject(req, "file", NOTEFILE_CMD_ACK);
        JAddStringToObject(req, "format", "compact");
        JAddNumberToObject(req, "port", 12);

        J* body = JCreateObject();
        JAddStringToObject(body, "cmd_id", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");  // 32 char max
        JAddStringToObject(body, "cmd", "xxxxxxxxxxxxxxxx");  // 16 char max
        JAddStringToObject(body, "status", "xxxxxxxx");  // 8 char max
        // 64 char placeholder for message
        JAddStringToObject(body, "message", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
        JAddNumberToObject(body, "_time", TINT32);
        JAddItemToObject(req, "body", body);

        J* rsp = notecardRequest(req);
        if (rsp == NULL || s_notecard.responseError(rsp)) {
            #ifdef DEBUG_MODE
            DEBUG_SERIAL.print("[Notecard] command_ack.qo template failed: ");
            if (rsp) {
                const char* err = JGetString(rsp, "err");
                DEBUG_SERIAL.println(err ? err : "unknown error");
            } else {
                DEBUG_SERIAL.println("no response");
            }
            #endif
            success = false;
            NC_ERROR();
        }
        if (rsp) s_notecard.deleteResponse(rsp);
    }

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println(success ? "[Notecard] Templates configured" : "[Notecard] Template setup failed");
    #endif

    return success;
}

// =============================================================================
// Connection Status
// =============================================================================

bool notecardIsConnected(void) {
    if (!s_initialized) {
        return false;
    }

    J* req = s_notecard.newRequest("hub.status");
    J* rsp = notecardRequest(req);

    if (rsp == NULL) {
        NC_ERROR();
        return false;
    }

    bool connected = JGetBool(rsp, "connected");
    s_notecard.deleteResponse(rsp);

    return connected;
}

bool notecardWaitConnection(uint32_t timeoutMs) {
    uint32_t start = millis();

    while ((millis() - start) < timeoutMs) {
        if (notecardIsConnected()) {
            return true;
        }
        vTaskDelay(pdMS_TO_TICKS(1000));
    }

    return false;
}

bool notecardSync(void) {
    if (!s_initialized) {
        return false;
    }

    J* req = s_notecard.newRequest("hub.sync");
    J* rsp = notecardRequest(req);

    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);
    return true;
}

bool notecardIsSyncing(void) {
    if (!s_initialized) {
        return false;
    }

    J* req = s_notecard.newRequest("hub.sync.status");
    J* rsp = notecardRequest(req);

    if (rsp == NULL) {
        return false;
    }

    // Check if sync is requested or in progress
    const char* status = JGetString(rsp, "status");
    bool syncing = (status != NULL && strlen(status) > 0);

    s_notecard.deleteResponse(rsp);
    return syncing;
}

// =============================================================================
// Note Operations
// =============================================================================

bool notecardSendTrackNote(const SensorData* data, OperatingMode mode, bool forceSync) {
    if (!s_initialized || data == NULL) {
        return false;
    }

    J* req = s_notecard.newRequest("note.add");
    JAddStringToObject(req, "file", NOTEFILE_TRACK);
    // Immediate sync in demo mode or when forced (e.g., mode changes)
    JAddBoolToObject(req, "sync", mode == MODE_DEMO || forceSync);

    J* body = JCreateObject();
    JAddNumberToObject(body, "temp", data->temperature);
    JAddNumberToObject(body, "humidity", data->humidity);
    JAddNumberToObject(body, "pressure", data->pressure);
    JAddBoolToObject(body, "motion", data->motion);

    const char* modeStr = "unknown";
    switch (mode) {
        case MODE_DEMO: modeStr = "demo"; break;
        case MODE_TRANSIT: modeStr = "transit"; break;
        case MODE_STORAGE: modeStr = "storage"; break;
        case MODE_SLEEP: modeStr = "sleep"; break;
    }
    JAddStringToObject(body, "mode", modeStr);
    // Always emit the real boolean, including false (H7). Do not write
    // _time from data->timestamp: periodic notes use 0 and immediate notes
    // use time(NULL), which is uptime on STM32duino (a 1970 stamp). The
    // template _time field is filled by the Notecard.
    JAddBoolToObject(body, "transit_locked", stateIsTransitLocked());
    JAddBoolToObject(body, "demo_locked", stateIsDemoLocked());
    JAddBoolToObject(body, "gps_power_saving", stateIsGpsPowerSaving());
    JAddItemToObject(req, "body", body);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[Notecard] Track note sent");
    #endif

    return true;
}

bool notecardSendAlertNote(const Alert* alert) {
    if (!s_initialized || alert == NULL) {
        return false;
    }

    J* req = s_notecard.newRequest("note.add");
    JAddStringToObject(req, "file", NOTEFILE_ALERT);
    JAddBoolToObject(req, "sync", true);  // Always sync alerts immediately

    J* body = JCreateObject();
    JAddStringToObject(body, "type", alert->type);
    JAddNumberToObject(body, "value", alert->value);
    JAddNumberToObject(body, "threshold", alert->threshold);
    JAddStringToObject(body, "message", alert->message);
    JAddItemToObject(req, "body", body);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[Notecard] Alert note sent: ");
    DEBUG_SERIAL.println(alert->type);
    #endif

    return true;
}

bool notecardSendCommandAck(const CommandAck* ack) {
    if (!s_initialized || ack == NULL) {
        return false;
    }

    J* req = s_notecard.newRequest("note.add");
    JAddStringToObject(req, "file", NOTEFILE_CMD_ACK);
    JAddBoolToObject(req, "sync", true);

    J* body = JCreateObject();
    JAddStringToObject(body, "cmd_id", ack->commandId);

    const char* cmdStr = "unknown";
    switch (ack->type) {
        case CMD_PING: cmdStr = "ping"; break;
        case CMD_LOCATE: cmdStr = "locate"; break;
        case CMD_PLAY_MELODY: cmdStr = "play_melody"; break;
        case CMD_TEST_AUDIO: cmdStr = "test_audio"; break;
        case CMD_SET_VOLUME: cmdStr = "set_volume"; break;
        case CMD_UNLOCK: cmdStr = "unlock"; break;
        default: break;
    }
    JAddStringToObject(body, "cmd", cmdStr);

    const char* statusStr = "ok";
    switch (ack->status) {
        case CMD_STATUS_OK: statusStr = "ok"; break;
        case CMD_STATUS_ERROR: statusStr = "error"; break;
        case CMD_STATUS_IGNORED: statusStr = "ignored"; break;
    }
    JAddStringToObject(body, "status", statusStr);
    JAddStringToObject(body, "message", ack->message);
    JAddItemToObject(req, "body", body);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);
    return true;
}

bool notecardSendHealthNote(const HealthData* health) {
    if (!s_initialized || health == NULL) {
        return false;
    }

    J* req = s_notecard.newRequest("note.add");
    JAddStringToObject(req, "file", NOTEFILE_HEALTH);

    J* body = JCreateObject();
    JAddStringToObject(body, "firmware", health->firmwareVersion);
    JAddNumberToObject(body, "uptime_sec", health->uptimeSec);
    JAddNumberToObject(body, "boot_count", health->bootCount);
    JAddNumberToObject(body, "last_gps_fix_sec", health->lastGpsFixSec);
    JAddNumberToObject(body, "sensor_errors", health->sensorErrors);
    JAddNumberToObject(body, "notecard_errors", health->notecardErrors);
    JAddItemToObject(req, "body", body);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);
    return true;
}

bool notecardSendShutdownNote(float voltage, const char* reason) {
    if (!s_initialized || reason == NULL) {
        return false;
    }

    J* req = s_notecard.newRequest("note.add");
    JAddStringToObject(req, "file", NOTEFILE_HEALTH);
    JAddBoolToObject(req, "sync", true);    // Force immediate sync

    J* body = JCreateObject();
    JAddStringToObject(body, "shutdown", reason);
    if (voltage > 0) {
        JAddNumberToObject(body, "voltage", voltage);
    }
    JAddNumberToObject(body, "uptime_sec", (uint32_t)(millis() / 1000));
    JAddItemToObject(req, "body", body);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[Notecard] Shutdown note sent: ");
    DEBUG_SERIAL.println(reason);
    #endif

    return true;
}

// =============================================================================
// Command Reception
// =============================================================================

bool notecardGetCommand(Command* cmd) {
    if (!s_initialized || cmd == NULL) {
        return false;
    }

    // Zero-initialize the whole struct before parsing. notecardGetCommand only
    // fills matched fields, so without this a caller-supplied stack Command
    // would carry garbage in unmatched union members (e.g. play_melody with no
    // "melody" key leaves melodyName uninitialized). Cloud-reachable input.
    memset(cmd, 0, sizeof(*cmd));

    // Check for notes in command.qi
    J* req = s_notecard.newRequest("note.get");
    JAddStringToObject(req, "file", NOTEFILE_COMMAND);
    JAddBoolToObject(req, "delete", true);  // Delete after reading

    J* rsp = notecardRequest(req);
    if (rsp == NULL) {
        return false;
    }

    // Check for "note" error which means no notes available
    if (s_notecard.responseError(rsp)) {
        s_notecard.deleteResponse(rsp);
        return false;
    }

    // Parse command from note body
    J* body = JGetObject(rsp, "body");
    if (body == NULL) {
        s_notecard.deleteResponse(rsp);
        return false;
    }

    // Get command ID if present
    const char* cmdId = JGetString(body, "command_id");
    if (cmdId) {
        strncpy(cmd->commandId, cmdId, sizeof(cmd->commandId) - 1);
    } else {
        cmd->commandId[0] = '\0';
    }

    // Parse command type
    const char* cmdStr = JGetString(body, "cmd");
    cmd->type = CMD_UNKNOWN;

    if (cmdStr != NULL) {
        if (strcmp(cmdStr, "ping") == 0) {
            cmd->type = CMD_PING;
        } else if (strcmp(cmdStr, "locate") == 0) {
            cmd->type = CMD_LOCATE;
            J* params = JGetObject(body, "params");
            if (params) {
                cmd->params.locate.durationSec = JGetInt(params, "duration_sec");
                if (cmd->params.locate.durationSec == 0) {
                    cmd->params.locate.durationSec = DEFAULT_LOCATE_DURATION_SEC;
                }
            } else {
                cmd->params.locate.durationSec = DEFAULT_LOCATE_DURATION_SEC;
            }
        } else if (strcmp(cmdStr, "play_melody") == 0) {
            cmd->type = CMD_PLAY_MELODY;
            J* params = JGetObject(body, "params");
            if (params) {
                const char* melody = JGetString(params, "melody");
                if (melody) {
                    strncpy(cmd->params.playMelody.melodyName, melody,
                            sizeof(cmd->params.playMelody.melodyName) - 1);
                    // strncpy does not null-terminate when the source is >= the
                    // destination size; force termination so downstream strcmp
                    // over cloud-supplied melody names cannot over-read.
                    cmd->params.playMelody.melodyName[
                        sizeof(cmd->params.playMelody.melodyName) - 1] = '\0';
                }
            }
        } else if (strcmp(cmdStr, "test_audio") == 0) {
            cmd->type = CMD_TEST_AUDIO;
            J* params = JGetObject(body, "params");
            if (params) {
                cmd->params.testAudio.frequency = JGetInt(params, "frequency");
                cmd->params.testAudio.durationMs = JGetInt(params, "duration_ms");
            }
        } else if (strcmp(cmdStr, "set_volume") == 0) {
            cmd->type = CMD_SET_VOLUME;
            J* params = JGetObject(body, "params");
            if (params) {
                cmd->params.setVolume.volume = JGetInt(params, "volume");
            }
        } else if (strcmp(cmdStr, "unlock") == 0) {
            cmd->type = CMD_UNLOCK;
            J* params = JGetObject(body, "params");
            cmd->params.unlock.lockType = 2;  // Default to "all"
            if (params) {
                const char* lockTypeStr = JGetString(params, "lock_type");
                if (lockTypeStr) {
                    if (strcmp(lockTypeStr, "transit") == 0) {
                        cmd->params.unlock.lockType = 0;
                    } else if (strcmp(lockTypeStr, "demo") == 0) {
                        cmd->params.unlock.lockType = 1;
                    }
                    // "all" or anything else stays at 2
                }
            }
        }
    }

    s_notecard.deleteResponse(rsp);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[Notecard] Command received: ");
    DEBUG_SERIAL.println(cmdStr ? cmdStr : "unknown");
    #endif

    return true;
}

// =============================================================================
// Device Information
// =============================================================================

bool notecardReadInstantVoltage(float* volts, bool* usbPowered) {
    if (volts) {
        *volts = 0.0f;
    }
    if (!s_initialized) {
        if (usbPowered) *usbPowered = false;
        return false;
    }

    // now:true skips the trailing 15-minute average. Host 1.7.3 read that
    // average for alerts and shutdown notes; the same value stayed
    // millivolt-flat on _session.qo while _log.qo kept falling. Polling the
    // instantaneous reading is the host's contribution to the voltage the
    // Notecard snapshots onto the next session.
    J* req = s_notecard.newRequest("card.voltage");
    JAddBoolToObject(req, "now", true);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        if (usbPowered) *usbPowered = false;
        NC_ERROR();
        return false;
    }

    float voltage = JGetNumber(rsp, "value");

    // Check USB power status - "usb":true means device is USB powered
    if (usbPowered) {
        *usbPowered = JGetBool(rsp, "usb");
    }

    s_notecard.deleteResponse(rsp);

    if (volts) {
        *volts = voltage;
    }
    return voltage > 0.0f;
}

float notecardGetVoltage(bool* usbPowered) {
    float voltage = 0.0f;
    if (!notecardReadInstantVoltage(&voltage, usbPowered)) {
        return 0.0f;
    }
    return voltage;
}

float notecardGetPowerLogVoltage(void) {
    #ifdef SONGBIRD_REVA
    // Rev A has no Mojo, so card.power has nothing to report. Returning 0
    // ("no sample") leaves voltageDecide() with the instant card.voltage
    // reading alone and saves a failing request on every sensor read.
    return 0.0f;
    #else
    if (!s_initialized) {
        return 0.0f;
    }

    // Bare card.power returns the current Mojo reading (the _log.qo voltage),
    // not the card.voltage average. A missing Mojo is normal.
    J* req = s_notecard.newRequest("card.power");
    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        return 0.0f;
    }

    float voltage = JGetNumber(rsp, "voltage");
    s_notecard.deleteResponse(rsp);
    return voltage;
    #endif // SONGBIRD_REVA
}

#ifdef SONGBIRD_REVA
/**
 * @brief Remove the Notecard's series-diode allowance from its V+ reading
 *
 * When it is not on USB the Notecard adds a calibration offset to the
 * voltage it reports, to stand in for the diode that Blues carriers place
 * between the battery and V+. Rev A has no such diode: V+ is the charger's
 * system rail. Left alone, every battery-powered reading on board 1 was
 * 0.19 V above the cell (4.397 V reported, 4.21 V measured), which moves
 * every threshold by the same amount.
 *
 * Sent once per boot, as its own request in the form that was tried by hand.
 * The setting persists in the Notecard, so repeating it is harmless, but it
 * is not repeated on every mode change because the Notecard's voltage
 * history appeared to restart when it was first applied.
 */
static void notecardClearVoltageCalibration(void) {
    static bool s_done = false;
    if (s_done) {
        return;
    }

    J* req = s_notecard.newRequest("card.voltage");
    JAddNumberToObject(req, "calibration", BOARD_VOLTAGE_CALIBRATION_V);
    JAddBoolToObject(req, "set", true);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] card.voltage calibration set failed");
        #endif
        if (rsp) s_notecard.deleteResponse(rsp);
        return;     // not counted as an error; tried again at the next configure
    }
    s_notecard.deleteResponse(rsp);
    s_done = true;

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[Notecard] Voltage calibration set to 0 V (no series diode on Rev A)");
    #endif
}
#endif // SONGBIRD_REVA

bool notecardConfigureVoltage(void) {
    if (!s_initialized) {
        return false;
    }

    #ifdef SONGBIRD_REVA
    notecardClearVoltageCalibration();
    #endif

    // Configure voltage monitoring for LiPo battery
    // See: https://dev.blues.io/api-reference/notecard-api/card-requests/#card-voltage
    J* req = s_notecard.newRequest("card.voltage");

    #ifdef SONGBIRD_REVA
    // Rev A carries an 18650 Li-Ion cell, for which the Notecard has no
    // preset. Thresholds are set explicitly; see BOARD_VOLTAGE_MODE.
    JAddStringToObject(req, "mode", BOARD_VOLTAGE_MODE);
    #else
    // Set mode to "lipo" for accurate LiPo battery discharge curve
    // This enables voltage-variable behaviors based on battery state
    JAddStringToObject(req, "mode", "lipo");
    #endif

    // Enable USB power detection
    JAddBoolToObject(req, "usb", true);

    // Enable voltage alerts - Notecard will generate _health.qo events
    // when battery reaches low/critical levels
    JAddBoolToObject(req, "alert", true);

    // Sync immediately when voltage alerts occur
    // This ensures low battery warnings reach the cloud right away
    JAddBoolToObject(req, "sync", true);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] card.voltage config failed");
        #endif
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);

    #ifdef DEBUG_MODE
    #ifdef SONGBIRD_REVA
    DEBUG_SERIAL.println("[Notecard] Voltage monitoring configured (" BOARD_VOLTAGE_MODE ", alerts enabled)");
    #else
    DEBUG_SERIAL.println("[Notecard] Voltage monitoring configured (lipo mode, alerts enabled)");
    #endif
    #endif

    return true;
}

bool notecardConfigureMojo(bool enabled, OperatingMode mode) {
    #ifdef SONGBIRD_REVA
    // Rev A has no Mojo fitted, and card.power fails without one. Callers
    // treat the monitor as optional, so report success and send nothing.
    (void)enabled;
    (void)mode;
    return true;
    #else
    if (!s_initialized) {
        return false;
    }

    J* req = s_notecard.newRequest("card.power");

    if (enabled) {
        // Set periodic reading interval based on mode
        switch (mode) {
            case MODE_DEMO:
                JAddNumberToObject(req, "minutes", 1);  // Every minute for demo
                break;
            case MODE_TRANSIT:
                JAddNumberToObject(req, "minutes", 5);  // Every 5 minutes
                break;
            case MODE_STORAGE:
                JAddNumberToObject(req, "minutes", 60); // Every hour
                break;
            case MODE_SLEEP:
                JAddNumberToObject(req, "minutes", 720);  // 12 hours for max reading time
                break;
        }
    } else {
        // Disable Mojo power monitoring
        JAddNumberToObject(req, "minutes", 720);  // 12 hours for max reading time
    }

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] card.power config failed");
        #endif
        if (rsp) s_notecard.deleteResponse(rsp);
        return false;
    }

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[Notecard] Mojo power monitoring ");
    DEBUG_SERIAL.println(enabled ? "enabled" : "disabled");
    #endif

    s_notecard.deleteResponse(rsp);
    return true;
    #endif // SONGBIRD_REVA
}

bool notecardGetMotion(void) {
    if (!s_initialized) {
        return false;
    }

    J* req = s_notecard.newRequest("card.motion");
    J* rsp = notecardRequest(req);

    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        return false;
    }

    bool motion = JGetBool(rsp, "motion");
    s_notecard.deleteResponse(rsp);

    return motion;
}

bool notecardSetMotionSensitivity(MotionSensitivity sensitivity) {
    if (!s_initialized) {
        return false;
    }

    J* req = s_notecard.newRequest("card.motion.mode");
    JAddBoolToObject(req, "start", true);

    double threshold;
    switch (sensitivity) {
        case MOTION_SENSITIVITY_LOW:
            threshold = MOTION_THRESHOLD_LOW;
            break;
        case MOTION_SENSITIVITY_HIGH:
            threshold = MOTION_THRESHOLD_HIGH;
            break;
        default:
            threshold = MOTION_THRESHOLD_MEDIUM;
            break;
    }
    JAddNumberToObject(req, "sensitivity", threshold);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);
    return true;
}

bool notecardGetSerial(char* buffer, size_t bufferSize) {
    if (!s_initialized || buffer == NULL || bufferSize == 0) {
        return false;
    }

    J* req = s_notecard.newRequest("card.version");
    J* rsp = notecardRequest(req);

    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        return false;
    }

    const char* sn = JGetString(rsp, "device");
    if (sn) {
        strncpy(buffer, sn, bufferSize - 1);
        buffer[bufferSize - 1] = '\0';
    } else {
        buffer[0] = '\0';
    }

    s_notecard.deleteResponse(rsp);
    return sn != NULL;
}

// =============================================================================
// GPS/Location
// =============================================================================

bool notecardConfigureGPS(const NotecardSchedule* schedule) {
    if (!s_initialized || schedule == NULL) {
        return false;
    }

    NotecardRequestPlan plan = notecardRequestPlan(schedule, false);
    return notecardSendPlannedLocation(&plan);
}

bool notecardConfigureTracking(OperatingMode mode) {
    if (!s_initialized) {
        return false;
    }

    J* req = s_notecard.newRequest("card.location.track");

    if (mode == MODE_TRANSIT) {
        // Enable autonomous GPS tracking in transit mode
        // The Notecard will automatically record location to _track.qo
        // when motion is detected, with velocity, bearing, and distance
        JAddBoolToObject(req, "start", true);
        JAddBoolToObject(req, "heartbeat", true);  // Send updates even when stationary
        JAddNumberToObject(req, "hours", 1);       // Heartbeat every hour if no motion
        JAddBoolToObject(req, "sync", true);       // Sync immediately on each track note
    } else {
        // Disable tracking for all other modes to conserve power
        JAddBoolToObject(req, "stop", true);
    }

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] card.location.track failed");
        #endif
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[Notecard] Location tracking ");
    DEBUG_SERIAL.println(mode == MODE_TRANSIT ? "enabled" : "disabled");
    #endif

    return true;
}

bool notecardConfigureTriangulation(void) {
    if (!s_initialized) {
        return false;
    }

    // Enable cell tower and Wi-Fi triangulation for location
    // This provides location data when GPS is off or unavailable
    J* req = s_notecard.newRequest("card.triangulate");

    // Enable both wifi and cell triangulation (Cell+WiFi Notecard)
    JAddStringToObject(req, "mode", "wifi,cell");

    // Always triangulate regardless of motion state
    // This ensures we get location even when device is stationary
    JAddBoolToObject(req, "set", true);
    JAddBoolToObject(req, "on", true);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] card.triangulate failed");
        #endif
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[Notecard] Triangulation enabled (wifi,cell)");
    #endif

    return true;
}

bool notecardGetGPSStatus(bool* hasLock, double* lat, double* lon, uint32_t* timeSeconds, bool* isActive, bool* hasSignal) {
    if (!s_initialized) {
        return false;
    }

    J* req = s_notecard.newRequest("card.location");
    J* rsp = notecardRequest(req);

    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        if (hasLock) *hasLock = false;
        if (isActive) *isActive = false;
        if (hasSignal) *hasSignal = false;
        return false;
    }

    if (hasLock) {
        *hasLock = JGetNumber(rsp, "lat") != 0 || JGetNumber(rsp, "lon") != 0;
    }
    if (lat) *lat = JGetNumber(rsp, "lat");
    if (lon) *lon = JGetNumber(rsp, "lon");
    if (timeSeconds) *timeSeconds = JGetInt(rsp, "time");

    // Check GPS status flags in the status string
    const char* status = JGetString(rsp, "status");
    if (isActive) {
        // GPS is active if {gps-active} is present (not {gps-inactive})
        *isActive = (status != NULL && strstr(status, "{gps-active}") != NULL);
    }
    if (hasSignal) {
        // GPS has signal if {gps-signal} is present
        *hasSignal = (status != NULL && strstr(status, "{gps-signal}") != NULL);
    }

    #ifdef DEBUG_MODE
    if (status) {
        DEBUG_SERIAL.print("[Notecard] GPS status: ");
        DEBUG_SERIAL.println(status);
    }
    #endif

    s_notecard.deleteResponse(rsp);
    return true;
}

bool notecardDisableGPS(void) {
    if (!s_initialized) {
        return false;
    }

    J* req = s_notecard.newRequest("card.location.mode");
    JAddStringToObject(req, "mode", "off");

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] Failed to disable GPS");
        #endif
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[Notecard] GPS disabled for power saving");
    #endif

    return true;
}

bool notecardEnableTransitGPS(const NotecardSchedule* schedule) {
    if (!s_initialized) {
        return false;
    }

    // The interval-only plan carries the transit GPS period: 60 s when
    // gps_interval_min is unset, otherwise minutes * 60. A schedule with
    // GPS off keeps the legacy 60 s, since this call is the transit re-enable.
    uint32_t periodSec = 60;
    if (schedule != NULL) {
        NotecardRequestPlan plan = notecardRequestPlan(schedule, true);
        if (plan.sendGpsSeconds && plan.gpsPeriodSec > 0) {
            periodSec = plan.gpsPeriodSec;
        }
    }

    J* req = s_notecard.newRequest("card.location.mode");
    JAddStringToObject(req, "mode", "periodic");
    JAddNumberToObject(req, "seconds", periodSec);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] Failed to enable transit GPS");
        #endif
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[Notecard] GPS re-enabled for transit (periodic ");
    DEBUG_SERIAL.print(periodSec);
    DEBUG_SERIAL.println("s)");
    #endif

    return true;
}

// =============================================================================
// Environment Variables
// =============================================================================

bool notecardEnvGet(const char* name, char* buffer, size_t bufferSize) {
    if (!s_initialized || name == NULL || buffer == NULL || bufferSize == 0) {
        return false;
    }

    J* req = s_notecard.newRequest("env.get");
    JAddStringToObject(req, "name", name);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        return false;
    }

    const char* value = JGetString(rsp, "text");
    // Only return true if value exists AND is not empty
    // Empty string means the env var is not set
    if (value && value[0] != '\0') {
        strncpy(buffer, value, bufferSize - 1);
        buffer[bufferSize - 1] = '\0';
        s_notecard.deleteResponse(rsp);
        return true;
    }

    s_notecard.deleteResponse(rsp);
    return false;
}

int32_t notecardEnvGetInt(const char* name, int32_t defaultValue) {
    char buffer[32];
    if (!notecardEnvGet(name, buffer, sizeof(buffer))) {
        return defaultValue;
    }
    // "15x" and "abc" are not integers. 0 is a real zero; the interval
    // fetch does not use this helper, and it treats 0 as unset itself.
    // A value outside int32 stays at the caller's default. Interval text
    // above 1440 is clamped by envParseIntervalMin, not here.
    long long value = 0;
    if (!songbirdParseWholeInt(buffer, &value)) {
        return defaultValue;
    }
    if (value > 2147483647LL || value < (-2147483647LL - 1)) {
        return defaultValue;
    }
    return (int32_t)value;
}

float notecardEnvGetFloat(const char* name, float defaultValue) {
    char buffer[32];
    if (!notecardEnvGet(name, buffer, sizeof(buffer))) {
        return defaultValue;
    }
    return atof(buffer);
}

bool notecardEnvGetBool(const char* name, bool defaultValue) {
    char buffer[16];
    if (!notecardEnvGet(name, buffer, sizeof(buffer))) {
        return defaultValue;
    }
    return (strcmp(buffer, "true") == 0 || strcmp(buffer, "1") == 0);
}

bool notecardEnvModified(void) {
    if (!s_initialized) {
        return false;
    }

    J* req = s_notecard.newRequest("env.modified");
    J* rsp = notecardRequest(req);

    if (rsp == NULL) {
        return false;
    }

    uint32_t modCount = JGetInt(rsp, "time");
    s_notecard.deleteResponse(rsp);

    if (modCount != s_lastEnvModCount) {
        s_lastEnvModCount = modCount;
        return true;
    }

    return false;
}

// =============================================================================
// Sleep/Wake
// =============================================================================

bool notecardConfigureSleep(uint32_t sleepSeconds,
                            bool wakeOnMotion,
                            bool wakeOnCommand,
                            const uint8_t* payload,
                            size_t payloadSize) {
    if (!s_initialized) {
        return false;
    }

    J* req = s_notecard.newRequest("card.attn");

    // Build mode string
    String mode = "sleep";
    if (wakeOnMotion) {
        mode += ",motion";
    }
    if (wakeOnCommand) {
        mode += ",files";
    }
    JAddStringToObject(req, "mode", mode.c_str());

    // Add files to watch for command wake
    if (wakeOnCommand) {
        static const char* commandFiles[] = {NOTEFILE_COMMAND};
        J* files = JCreateStringArray(commandFiles, 1);
        JAddItemToObject(req, "files", files);
    }

    // Set sleep duration
    if (sleepSeconds > 0) {
        JAddNumberToObject(req, "seconds", sleepSeconds);
    }

    // Add payload if provided
    if (payload != NULL && payloadSize > 0) {
        // Base64 encode the payload
        // Note: For simplicity, we'd use a proper base64 encoder here
        // The Notecard library may provide this functionality
        JAddStringToObject(req, "payload", (const char*)payload);
    }

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);
    return true;
}

void notecardEnterSleep(void) {
    // The card.attn request with sleep mode will cause the Notecard
    // to pull ATTN low, which (via Notecarrier-F DIP switch) cuts power
    // to the host MCU. No further code executes after this point.

    // Give Notecard a moment to process
    delay(100);

    // If we're still running, something went wrong
    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[Notecard] Sleep failed - still running");
    #endif
}

void notecardGetWakeReason(bool* timer, bool* motion, bool* command) {
    // After wake, check what caused the wake
    // This information is available from the Notecard

    if (timer) *timer = false;
    if (motion) *motion = false;
    if (command) *command = false;

    // The wake reason would typically be determined by checking
    // various Notecard states. For now, assume timer wake if nothing else.
    if (timer) *timer = true;
}

bool notecardGetEpoch(uint32_t* epochOut) {
    if (epochOut != NULL) {
        *epochOut = 0;
    }
    if (!s_initialized || epochOut == NULL) {
        return false;
    }

    J* req = s_notecard.newRequest("card.time");
    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    // card.time "time" is UNIX seconds. 0 means the Notecard has no clock yet.
    // JGetInt is int64_t. Keep the value if it fits in the uint32 stamp.
    JINTEGER stamp = JGetInt(rsp, "time");
    s_notecard.deleteResponse(rsp);
    if (stamp <= 0 || (uint64_t)stamp > 0xFFFFFFFFull) {
        *epochOut = 0;
        return true;
    }
    *epochOut = (uint32_t)stamp;
    return true;
}

static bool lockNoteWrite(const char* request, const char* hex, bool countError) {
    J* req = s_notecard.newRequest(request);
    JAddStringToObject(req, "file", NOTEFILE_LOCK_STATE);
    JAddStringToObject(req, "note", NOTE_LOCK_STATE_ID);
    // verify asks the Notecard to confirm the note landed in lock.dbx.
    JAddBoolToObject(req, "verify", true);
    J* body = JCreateObject();
    JAddStringToObject(body, "payload", hex);
    JAddItemToObject(req, "body", body);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        if (rsp) s_notecard.deleteResponse(rsp);
        if (countError) {
            NC_ERROR();
        }
        return false;
    }
    s_notecard.deleteResponse(rsp);
    return true;
}

bool notecardSaveLockRecord(const uint8_t* data, size_t len) {
    if (!s_initialized || data == NULL || len == 0 || len > sizeof(LockPersistRecord)) {
        return false;
    }

    char hex[LOCK_PERSIST_HEX_CHARS + 1];
    if (lockPersistHexEncode(data, len, hex, sizeof(hex)) == 0) {
        return false;
    }

    // note.update replaces the one note. The first save has nothing to
    // update, so fall through to note.add. A missing note is not an error.
    if (lockNoteWrite("note.update", hex, false)) {
        return true;
    }
    return lockNoteWrite("note.add", hex, true);
}

NotecardLockLoadStatus notecardLoadLockRecord(uint8_t* buffer, size_t bufferSize,
                                                     size_t* outLen) {
    if (outLen != NULL) {
        *outLen = 0;
    }
    if (!s_initialized || buffer == NULL || bufferSize == 0 || outLen == NULL) {
        return NOTECARD_LOCK_LOAD_IO_ERROR;
    }

    J* req = s_notecard.newRequest("note.get");
    JAddStringToObject(req, "file", NOTEFILE_LOCK_STATE);
    JAddStringToObject(req, "note", NOTE_LOCK_STATE_ID);
    JAddBoolToObject(req, "delete", false);

    J* rsp = notecardRequest(req);
    if (rsp == NULL) {
        NC_ERROR();
        return NOTECARD_LOCK_LOAD_IO_ERROR;
    }
    if (s_notecard.responseError(rsp)) {
        // Blues documents two absence tags on note.get. {note-noexist} is
        // "note not found" / "no notes available". {notefile-noexist} is a
        // Notefile that was never created (lock.dbx on a first boot).
        // note-c only guarantees the braced tags. Any other err is I/O.
        const char* err = JGetString(rsp, "err");
        bool absent = (err != NULL) &&
                      (NoteErrorContains(err, "{note-noexist}") ||
                       NoteErrorContains(err, "{notefile-noexist}"));
        s_notecard.deleteResponse(rsp);
        if (absent) {
            return NOTECARD_LOCK_LOAD_ABSENT;
        }
        NC_ERROR();
        return NOTECARD_LOCK_LOAD_IO_ERROR;
    }

    J* body = JGetObject(rsp, "body");
    const char* hex = (body != NULL) ? JGetString(body, "payload") : NULL;
    if (hex == NULL) {
        s_notecard.deleteResponse(rsp);
        return NOTECARD_LOCK_LOAD_OK;
    }

    // Bound the copy of the note text before decoding it.
    size_t hexLen = strlen(hex);
    if (hexLen == 0 || hexLen > LOCK_PERSIST_HEX_CHARS) {
        s_notecard.deleteResponse(rsp);
        return NOTECARD_LOCK_LOAD_OK;
    }
    char hexCopy[LOCK_PERSIST_HEX_CHARS + 1];
    memcpy(hexCopy, hex, hexLen);
    hexCopy[hexLen] = '\0';
    s_notecard.deleteResponse(rsp);

    *outLen = lockPersistHexDecode(hexCopy, buffer, bufferSize);
    return NOTECARD_LOCK_LOAD_OK;
}

// =============================================================================
// Error Handling
// =============================================================================

uint32_t notecardGetErrorCount(void) {
    return s_errorCount;
}

void notecardResetErrorCount(void) {
    s_errorCount = 0;
}

// =============================================================================
// Outboard DFU (ODFU) Support
// =============================================================================

size_t notecardBuildVersionString(char* buffer, size_t bufferSize) {
    if (buffer == NULL || bufferSize == 0) {
        return 0;
    }

    // Parse version string into major.minor.patch
    int verMajor = 0, verMinor = 0, verPatch = 0;
    sscanf(FIRMWARE_VERSION, "%d.%d.%d", &verMajor, &verMinor, &verPatch);

    // Build JSON version object
    int len = snprintf(buffer, bufferSize,
        "{"
        "\"org\":\"%s\","
        "\"product\":\"%s\","
        "\"description\":\"%s\","
        "\"version\":\"%s\","
        "\"ver_major\":%d,"
        "\"ver_minor\":%d,"
        "\"ver_patch\":%d,"
        "\"built\":\"%s\","
        "\"builder\":\"platformio\""
        "}",
        FIRMWARE_ORG,
        FIRMWARE_PRODUCT,
        FIRMWARE_DESCRIPTION,
        FIRMWARE_VERSION,
        verMajor,
        verMinor,
        verPatch,
        BUILD_TIMESTAMP
    );

    if (len < 0 || (size_t)len >= bufferSize) {
        return 0;
    }

    return (size_t)len;
}

bool notecardReportFirmwareVersion(void) {
    if (!s_initialized) {
        return false;
    }

    // Build version string
    char versionJson[256];
    size_t len = notecardBuildVersionString(versionJson, sizeof(versionJson));
    if (len == 0) {
        NC_ERROR();
        return false;
    }

    // Send dfu.status to report version to Notehub
    J* req = s_notecard.newRequest("dfu.status");
    JAddBoolToObject(req, "on", true);
    JAddStringToObject(req, "version", versionJson);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] dfu.status failed");
        #endif
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[Notecard] Firmware version reported: ");
    DEBUG_SERIAL.println(FIRMWARE_VERSION);
    #endif

    return true;
}

bool notecardEnableODFU(void) {
    if (!s_initialized) {
        return false;
    }

    // Enable Outboard DFU for STM32 target
    // This tells the Notecard to use the STM32 ROM bootloader for updates
    J* req = s_notecard.newRequest("card.dfu");
    JAddStringToObject(req, "name", DFU_TARGET);
    JAddStringToObject(req, "mode", DFU_MODE);
    JAddBoolToObject(req, "on", true);

    J* rsp = notecardRequest(req);
    if (rsp == NULL || s_notecard.responseError(rsp)) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Notecard] card.dfu failed");
        #endif
        if (rsp) s_notecard.deleteResponse(rsp);
        NC_ERROR();
        return false;
    }

    s_notecard.deleteResponse(rsp);

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[Notecard] ODFU enabled for target: ");
    DEBUG_SERIAL.print(DFU_TARGET);
    DEBUG_SERIAL.print(" mode: ");
    DEBUG_SERIAL.println(DFU_MODE);
    #endif

    return true;
}
