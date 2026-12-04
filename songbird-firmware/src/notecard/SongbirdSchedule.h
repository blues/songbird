/**
 * @file SongbirdSchedule.h
 * @brief Pure mode + interval settings to hub.set / card.location.mode
 *
 * Native tests compile SongbirdSchedule.cpp and call notecardResolveSchedule().
 * notecardConfigure() programs the Notecard from the struct this returns.
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#ifndef SONGBIRD_SCHEDULE_H
#define SONGBIRD_SCHEDULE_H

#include "SongbirdConfig.h"

#include <stdbool.h>
#include <stdint.h>

// Resolved hub.set and card.location.mode for one operating mode.
// Field presence matches the requests notecardConfigure() sends: demo sets
// sync, outbound, inbound, and duration; periodic modes set outbound and
// inbound; sleep sets only the hub mode. GPS seconds are sent only for
// transit's periodic card.location.mode.
typedef struct {
    OperatingMode mode;

    const char* hubMode;          // "continuous", "periodic", or "minimum"
    bool immediateSync;           // hub.set sync:true
    bool setOutboundInbound;
    uint16_t outboundMin;
    uint16_t inboundMin;
    bool setDuration;
    uint16_t durationMin;

    const char* locationMode;     // "off" or "periodic"
    bool setGpsSeconds;
    uint32_t gpsPeriodSec;
} NotecardSchedule;

/**
 * @brief Map a mode and the env interval settings onto hub.set / location
 *
 * gpsSet and syncSet are true only when that env var was present.
 * When a flag is false the legacy hardcoded schedule is used, not
 * DEFAULT_GPS_INTERVAL_MIN or DEFAULT_SYNC_INTERVAL_MIN. A set value is
 * clamped to 1..1440, the same bounds envFetchConfig() applies.
 *
 * sync_interval_min sets periodic outbound and inbound in transit and
 * storage. gps_interval_min sets the transit periodic period in seconds
 * (minutes × 60). Demo stays continuous with immediate sync, sleep stays
 * minimum, and GPS stays off outside transit.
 */
NotecardSchedule notecardResolveSchedule(OperatingMode mode,
                                         uint16_t gpsIntervalMin,
                                         bool gpsSet,
                                         uint16_t syncIntervalMin,
                                         bool syncSet);

/**
 * @brief Unpack a config's interval flags and resolve that mode
 *
 * A NULL config is treated as both intervals unset.
 */
NotecardSchedule notecardScheduleFor(OperatingMode mode, const SongbirdConfig* config);

/**
 * @brief True when two schedules would program the Notecard differently
 *
 * MainTask reconfigures when this is true: a mode change, or a change to an
 * interval that this mode actually applies. Identical schedules, and interval
 * changes demo or sleep ignore, return false. A NULL argument returns true.
 */
bool notecardScheduleNeedsReconfigure(const NotecardSchedule* applied,
                                      const NotecardSchedule* next);

// The hub.set and card.location.mode fields a configure path sends.
// notecardConfigure() and notecardApplyIntervals() consume this and add a
// JSON field only when the matching flag is set. sendAuxSetup is true for a
// full configure (Mojo, ODFU, triangulation, voltage, tracking) and false
// for an interval-only update, which leaves tracking running.
typedef struct {
    OperatingMode mode;
    bool intervalsOnly;

    bool sendHubMode;
    const char* hubMode;
    bool sendImmediateSync;
    bool sendOutboundInbound;
    uint16_t outboundMin;
    uint16_t inboundMin;
    bool sendDuration;
    uint16_t durationMin;

    bool sendLocation;
    const char* locationMode;
    bool sendGpsSeconds;
    uint32_t gpsPeriodSec;

    bool sendAuxSetup;
} NotecardRequestPlan;

/**
 * @brief Fields the Notecard requests will actually carry
 *
 * intervalsOnly is the path used when the mode is unchanged: hub.set mode,
 * outbound, and inbound, plus card.location.mode seconds when transit GPS is
 * periodic. It does not send sync, duration, or the aux setup. A full plan
 * sends every field the schedule uses, including location off with no seconds.
 * A NULL schedule yields an empty plan.
 */
NotecardRequestPlan notecardRequestPlan(const NotecardSchedule* schedule,
                                        bool intervalsOnly);

// Backoff for a failed Notecard schedule program. The first try is
// immediate (failureCount 0, or notBeforeMs already reached). After a
// failure the wait starts at SYNC_CHECK_INTERVAL_MS and doubles, capped
// at five minutes. nowMs and notBeforeMs are millis() values and wrap.
uint32_t scheduleRetryDelayMs(uint32_t failureCount);
bool scheduleRetryDue(uint32_t nowMs, uint32_t notBeforeMs);

#endif // SONGBIRD_SCHEDULE_H
