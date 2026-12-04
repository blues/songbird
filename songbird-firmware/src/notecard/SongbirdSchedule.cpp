/**
 * @file SongbirdSchedule.cpp
 * @brief Pure mode + interval settings to hub.set / card.location.mode
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#include "SongbirdSchedule.h"

#include <string.h>

// Legacy hub.set / card.location.mode values used when the env interval was
// not set. Transit inbound is DEFAULT_SYNC_INTERVAL_MIN because that is the
// constant the old notecardConfigure() passed for inbound. Outbound 10 and
// the 60 s GPS period were numeric literals. Storage was 60 and 60.
static const uint16_t LEGACY_TRANSIT_OUTBOUND_MIN = 10;
static const uint16_t LEGACY_TRANSIT_INBOUND_MIN = DEFAULT_SYNC_INTERVAL_MIN;
static const uint32_t LEGACY_TRANSIT_GPS_SEC = 60;
static const uint16_t LEGACY_STORAGE_SYNC_MIN = 60;

// Demo hub.set body. These are not the env intervals: demo ignores both.
static const uint16_t DEMO_OUTBOUND_MIN = 1;
static const uint16_t DEMO_INBOUND_MIN = 1440;
static const uint16_t DEMO_DURATION_MIN = 15;

static const uint16_t INTERVAL_MIN_LIMIT = 1;
static const uint16_t INTERVAL_MAX_LIMIT = 1440;

static uint16_t clampIntervalMin(uint16_t minutes) {
    if (minutes < INTERVAL_MIN_LIMIT) {
        return INTERVAL_MIN_LIMIT;
    }
    if (minutes > INTERVAL_MAX_LIMIT) {
        return INTERVAL_MAX_LIMIT;
    }
    return minutes;
}

static void applyGpsOff(NotecardSchedule* schedule) {
    schedule->locationMode = "off";
    schedule->setGpsSeconds = false;
    schedule->gpsPeriodSec = 0;
}

static void applyTransitGps(NotecardSchedule* schedule, uint16_t gpsIntervalMin, bool gpsSet) {
    schedule->locationMode = "periodic";
    schedule->setGpsSeconds = true;
    if (gpsSet) {
        schedule->gpsPeriodSec = (uint32_t)clampIntervalMin(gpsIntervalMin) * 60u;
    } else {
        schedule->gpsPeriodSec = LEGACY_TRANSIT_GPS_SEC;
    }
}

static void applyPeriodicSync(NotecardSchedule* schedule,
                              uint16_t legacyOutboundMin,
                              uint16_t legacyInboundMin,
                              uint16_t syncIntervalMin,
                              bool syncSet) {
    schedule->hubMode = "periodic";
    schedule->immediateSync = false;
    schedule->setOutboundInbound = true;
    schedule->setDuration = false;
    schedule->durationMin = 0;
    if (syncSet) {
        uint16_t minutes = clampIntervalMin(syncIntervalMin);
        schedule->outboundMin = minutes;
        schedule->inboundMin = minutes;
    } else {
        schedule->outboundMin = legacyOutboundMin;
        schedule->inboundMin = legacyInboundMin;
    }
}

NotecardSchedule notecardResolveSchedule(OperatingMode mode,
                                         uint16_t gpsIntervalMin,
                                         bool gpsSet,
                                         uint16_t syncIntervalMin,
                                         bool syncSet) {
    NotecardSchedule schedule;
    memset(&schedule, 0, sizeof(schedule));
    schedule.mode = mode;
    schedule.hubMode = "minimum";
    schedule.locationMode = "off";

    switch (mode) {
        case MODE_TRANSIT:
            applyPeriodicSync(&schedule,
                              LEGACY_TRANSIT_OUTBOUND_MIN,
                              LEGACY_TRANSIT_INBOUND_MIN,
                              syncIntervalMin,
                              syncSet);
            applyTransitGps(&schedule, gpsIntervalMin, gpsSet);
            break;

        case MODE_STORAGE:
            applyPeriodicSync(&schedule,
                              LEGACY_STORAGE_SYNC_MIN,
                              LEGACY_STORAGE_SYNC_MIN,
                              syncIntervalMin,
                              syncSet);
            applyGpsOff(&schedule);
            break;

        case MODE_SLEEP:
            schedule.hubMode = "minimum";
            schedule.immediateSync = false;
            schedule.setOutboundInbound = false;
            schedule.setDuration = false;
            applyGpsOff(&schedule);
            break;

        case MODE_DEMO:
        default:
            // Demo, and any unexpected mode value, stays on the continuous
            // session the host has always programmed for demo. The intervals
            // are not consulted.
            schedule.hubMode = "continuous";
            schedule.immediateSync = true;
            schedule.setOutboundInbound = true;
            schedule.outboundMin = DEMO_OUTBOUND_MIN;
            schedule.inboundMin = DEMO_INBOUND_MIN;
            schedule.setDuration = true;
            schedule.durationMin = DEMO_DURATION_MIN;
            applyGpsOff(&schedule);
            break;
    }

    return schedule;
}

NotecardSchedule notecardScheduleFor(OperatingMode mode, const SongbirdConfig* config) {
    if (config == NULL) {
        return notecardResolveSchedule(mode, 0, false, 0, false);
    }
    return notecardResolveSchedule(mode,
                                   config->gpsIntervalMin,
                                   config->gpsIntervalSet,
                                   config->syncIntervalMin,
                                   config->syncIntervalSet);
}

static bool sameText(const char* a, const char* b) {
    if (a == NULL || b == NULL) {
        return a == b;
    }
    return strcmp(a, b) == 0;
}

bool notecardScheduleNeedsReconfigure(const NotecardSchedule* applied,
                                      const NotecardSchedule* next) {
    if (applied == NULL || next == NULL) {
        return true;
    }
    if (applied->mode != next->mode) {
        return true;
    }
    if (!sameText(applied->hubMode, next->hubMode)) {
        return true;
    }
    if (applied->immediateSync != next->immediateSync) {
        return true;
    }
    if (applied->setOutboundInbound != next->setOutboundInbound) {
        return true;
    }
    if (applied->setOutboundInbound &&
        (applied->outboundMin != next->outboundMin ||
         applied->inboundMin != next->inboundMin)) {
        return true;
    }
    if (applied->setDuration != next->setDuration) {
        return true;
    }
    if (applied->setDuration && applied->durationMin != next->durationMin) {
        return true;
    }
    if (!sameText(applied->locationMode, next->locationMode)) {
        return true;
    }
    if (applied->setGpsSeconds != next->setGpsSeconds) {
        return true;
    }
    if (applied->setGpsSeconds && applied->gpsPeriodSec != next->gpsPeriodSec) {
        return true;
    }
    return false;
}

NotecardRequestPlan notecardRequestPlan(const NotecardSchedule* schedule,
                                        bool intervalsOnly) {
    NotecardRequestPlan plan;
    memset(&plan, 0, sizeof(plan));
    plan.intervalsOnly = intervalsOnly;
    plan.hubMode = "minimum";
    plan.locationMode = "off";
    if (schedule == NULL) {
        return plan;
    }

    plan.mode = schedule->mode;
    plan.sendHubMode = (schedule->hubMode != NULL);
    plan.hubMode = schedule->hubMode;
    plan.sendOutboundInbound = schedule->setOutboundInbound;
    plan.outboundMin = schedule->outboundMin;
    plan.inboundMin = schedule->inboundMin;

    // An interval-only update does not resend demo's sync/duration and does
    // not turn location off again. Transit still refreshes the GPS period.
    if (!intervalsOnly) {
        plan.sendImmediateSync = schedule->immediateSync;
        plan.sendDuration = schedule->setDuration;
        plan.durationMin = schedule->durationMin;
        plan.sendLocation = (schedule->locationMode != NULL);
        plan.locationMode = schedule->locationMode;
        plan.sendGpsSeconds = schedule->setGpsSeconds;
        plan.gpsPeriodSec = schedule->gpsPeriodSec;
        plan.sendAuxSetup = true;
    } else if (schedule->setGpsSeconds) {
        plan.sendLocation = true;
        plan.locationMode = schedule->locationMode;
        plan.sendGpsSeconds = true;
        plan.gpsPeriodSec = schedule->gpsPeriodSec;
    }

    return plan;
}

uint32_t scheduleRetryDelayMs(uint32_t failureCount) {
    const uint32_t capMs = 5UL * 60UL * 1000UL;
    if (failureCount == 0) {
        return 0;
    }
    uint32_t delay = SYNC_CHECK_INTERVAL_MS;
    uint32_t steps = failureCount - 1;
    for (uint32_t i = 0; i < steps; i++) {
        if (delay > capMs / 2u) {
            return capMs;
        }
        delay *= 2u;
    }
    if (delay > capMs) {
        return capMs;
    }
    return delay;
}

bool scheduleRetryDue(uint32_t nowMs, uint32_t notBeforeMs) {
    // A notBefore in the future, including across millis wrap, yields a
    // difference above half the clock range.
    return (uint32_t)(nowMs - notBeforeMs) <= 0x7FFFFFFFu;
}
