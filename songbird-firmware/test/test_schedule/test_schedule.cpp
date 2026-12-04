/**
 * @file test_schedule.cpp
 * @brief Host tests for the production hub.set / card.location mapping
 *
 * Compiles SongbirdSchedule.cpp directly. The cases below call that
 * resolver, not a copy of it.
 */

#include <unity.h>
#include "native_stubs.h"
#include "SongbirdSchedule.cpp"

static NotecardSchedule resolve(OperatingMode mode,
                                uint16_t gpsMin, bool gpsSet,
                                uint16_t syncMin, bool syncSet) {
    return notecardResolveSchedule(mode, gpsMin, gpsSet, syncMin, syncSet);
}

static void assert_legacy_demo(const NotecardSchedule* s) {
    TEST_ASSERT_EQUAL(MODE_DEMO, s->mode);
    TEST_ASSERT_EQUAL_STRING("continuous", s->hubMode);
    TEST_ASSERT_TRUE(s->immediateSync);
    TEST_ASSERT_TRUE(s->setOutboundInbound);
    TEST_ASSERT_EQUAL_UINT16(1, s->outboundMin);
    TEST_ASSERT_EQUAL_UINT16(1440, s->inboundMin);
    TEST_ASSERT_TRUE(s->setDuration);
    TEST_ASSERT_EQUAL_UINT16(15, s->durationMin);
    TEST_ASSERT_EQUAL_STRING("off", s->locationMode);
    TEST_ASSERT_FALSE(s->setGpsSeconds);
    TEST_ASSERT_EQUAL_UINT32(0, s->gpsPeriodSec);
}

static void assert_legacy_transit(const NotecardSchedule* s) {
    TEST_ASSERT_EQUAL(MODE_TRANSIT, s->mode);
    TEST_ASSERT_EQUAL_STRING("periodic", s->hubMode);
    TEST_ASSERT_FALSE(s->immediateSync);
    TEST_ASSERT_TRUE(s->setOutboundInbound);
    TEST_ASSERT_EQUAL_UINT16(10, s->outboundMin);
    TEST_ASSERT_EQUAL_UINT16(15, s->inboundMin);
    TEST_ASSERT_EQUAL_UINT16(DEFAULT_SYNC_INTERVAL_MIN, s->inboundMin);
    TEST_ASSERT_FALSE(s->setDuration);
    TEST_ASSERT_EQUAL_STRING("periodic", s->locationMode);
    TEST_ASSERT_TRUE(s->setGpsSeconds);
    TEST_ASSERT_EQUAL_UINT32(60, s->gpsPeriodSec);
}

static void assert_legacy_storage(const NotecardSchedule* s) {
    TEST_ASSERT_EQUAL(MODE_STORAGE, s->mode);
    TEST_ASSERT_EQUAL_STRING("periodic", s->hubMode);
    TEST_ASSERT_FALSE(s->immediateSync);
    TEST_ASSERT_TRUE(s->setOutboundInbound);
    TEST_ASSERT_EQUAL_UINT16(60, s->outboundMin);
    TEST_ASSERT_EQUAL_UINT16(60, s->inboundMin);
    TEST_ASSERT_FALSE(s->setDuration);
    TEST_ASSERT_EQUAL_STRING("off", s->locationMode);
    TEST_ASSERT_FALSE(s->setGpsSeconds);
    TEST_ASSERT_EQUAL_UINT32(0, s->gpsPeriodSec);
}

static void assert_legacy_sleep(const NotecardSchedule* s) {
    TEST_ASSERT_EQUAL(MODE_SLEEP, s->mode);
    TEST_ASSERT_EQUAL_STRING("minimum", s->hubMode);
    TEST_ASSERT_FALSE(s->immediateSync);
    TEST_ASSERT_FALSE(s->setOutboundInbound);
    TEST_ASSERT_FALSE(s->setDuration);
    TEST_ASSERT_EQUAL_STRING("off", s->locationMode);
    TEST_ASSERT_FALSE(s->setGpsSeconds);
    TEST_ASSERT_EQUAL_UINT32(0, s->gpsPeriodSec);
}

void setUp(void) {}
void tearDown(void) {}

// Unset intervals, including the compile-time defaults with the set flag
// false, must match the schedule the host hardcoded before this mapping.
void test_unset_matches_legacy_for_every_mode(void) {
    NotecardSchedule demo = resolve(MODE_DEMO, 0, false, 0, false);
    NotecardSchedule transit = resolve(MODE_TRANSIT, 0, false, 0, false);
    NotecardSchedule storage = resolve(MODE_STORAGE, 0, false, 0, false);
    NotecardSchedule sleep = resolve(MODE_SLEEP, 0, false, 0, false);
    assert_legacy_demo(&demo);
    assert_legacy_transit(&transit);
    assert_legacy_storage(&storage);
    assert_legacy_sleep(&sleep);

    // DEFAULT_GPS_INTERVAL_MIN is 5 and DEFAULT_SYNC_INTERVAL_MIN is 15.
    // Those numbers must not replace outbound 10, GPS 60 s, or storage 60/60.
    NotecardSchedule transitDefaults = resolve(MODE_TRANSIT,
                                               DEFAULT_GPS_INTERVAL_MIN, false,
                                               DEFAULT_SYNC_INTERVAL_MIN, false);
    NotecardSchedule storageDefaults = resolve(MODE_STORAGE,
                                               DEFAULT_GPS_INTERVAL_MIN, false,
                                               DEFAULT_SYNC_INTERVAL_MIN, false);
    assert_legacy_transit(&transitDefaults);
    assert_legacy_storage(&storageDefaults);
    TEST_ASSERT_FALSE(notecardScheduleNeedsReconfigure(&transit, &transitDefaults));
    TEST_ASSERT_FALSE(notecardScheduleNeedsReconfigure(&storage, &storageDefaults));
}

void test_transit_and_storage_custom_sync(void) {
    NotecardSchedule transit = resolve(MODE_TRANSIT, 0, false, 30, true);
    TEST_ASSERT_EQUAL_STRING("periodic", transit.hubMode);
    TEST_ASSERT_FALSE(transit.immediateSync);
    TEST_ASSERT_EQUAL_UINT16(30, transit.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(30, transit.inboundMin);
    TEST_ASSERT_FALSE(transit.setDuration);
    TEST_ASSERT_EQUAL_UINT32(60, transit.gpsPeriodSec);

    // Fleet env sets sync_interval_min to 15. Storage then syncs at 15,
    // while GPS stays off.
    NotecardSchedule storage = resolve(MODE_STORAGE, 0, false, 15, true);
    TEST_ASSERT_EQUAL_STRING("periodic", storage.hubMode);
    TEST_ASSERT_EQUAL_UINT16(15, storage.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(15, storage.inboundMin);
    TEST_ASSERT_EQUAL_STRING("off", storage.locationMode);
    TEST_ASSERT_FALSE(storage.setGpsSeconds);

    NotecardSchedule legacyStorage = resolve(MODE_STORAGE, 0, false, 0, false);
    TEST_ASSERT_TRUE(notecardScheduleNeedsReconfigure(&legacyStorage, &storage));
}

void test_transit_custom_gps_interval(void) {
    NotecardSchedule transit = resolve(MODE_TRANSIT, 5, true, 0, false);
    TEST_ASSERT_EQUAL_STRING("periodic", transit.hubMode);
    TEST_ASSERT_EQUAL_UINT16(10, transit.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(15, transit.inboundMin);
    TEST_ASSERT_FALSE(transit.setDuration);
    TEST_ASSERT_EQUAL_STRING("periodic", transit.locationMode);
    TEST_ASSERT_TRUE(transit.setGpsSeconds);
    TEST_ASSERT_EQUAL_UINT32(5u * 60u, transit.gpsPeriodSec);

    // GPS stays off outside transit even when the interval is set.
    NotecardSchedule storage = resolve(MODE_STORAGE, 5, true, 0, false);
    assert_legacy_storage(&storage);
    NotecardSchedule demo = resolve(MODE_DEMO, 5, true, 0, false);
    assert_legacy_demo(&demo);
    NotecardSchedule sleep = resolve(MODE_SLEEP, 5, true, 0, false);
    assert_legacy_sleep(&sleep);
}

void test_demo_and_sleep_ignore_both_intervals(void) {
    NotecardSchedule demoUnset = resolve(MODE_DEMO, 0, false, 0, false);
    NotecardSchedule demoSet = resolve(MODE_DEMO, 2, true, 7, true);
    assert_legacy_demo(&demoUnset);
    assert_legacy_demo(&demoSet);
    TEST_ASSERT_FALSE(notecardScheduleNeedsReconfigure(&demoUnset, &demoSet));

    NotecardSchedule sleepUnset = resolve(MODE_SLEEP, 0, false, 0, false);
    NotecardSchedule sleepSet = resolve(MODE_SLEEP, 1440, true, 1440, true);
    assert_legacy_sleep(&sleepUnset);
    assert_legacy_sleep(&sleepSet);
    TEST_ASSERT_FALSE(notecardScheduleNeedsReconfigure(&sleepUnset, &sleepSet));
}

void test_clamp_edges_one_and_1440(void) {
    NotecardSchedule gpsMin = resolve(MODE_TRANSIT, 1, true, 0, false);
    NotecardSchedule gpsMax = resolve(MODE_TRANSIT, 1440, true, 0, false);
    TEST_ASSERT_EQUAL_UINT32(60, gpsMin.gpsPeriodSec);
    TEST_ASSERT_EQUAL_UINT32(1440u * 60u, gpsMax.gpsPeriodSec);
    TEST_ASSERT_EQUAL_UINT16(10, gpsMin.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(10, gpsMax.outboundMin);

    NotecardSchedule syncMin = resolve(MODE_TRANSIT, 0, false, 1, true);
    NotecardSchedule syncMax = resolve(MODE_STORAGE, 0, false, 1440, true);
    TEST_ASSERT_EQUAL_UINT16(1, syncMin.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(1, syncMin.inboundMin);
    TEST_ASSERT_EQUAL_UINT32(60, syncMin.gpsPeriodSec);
    TEST_ASSERT_EQUAL_UINT16(1440, syncMax.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(1440, syncMax.inboundMin);
    TEST_ASSERT_FALSE(syncMax.setGpsSeconds);

    // A set value outside 1..1440 is clamped to the same edges.
    NotecardSchedule gpsLow = resolve(MODE_TRANSIT, 0, true, 0, false);
    NotecardSchedule gpsHigh = resolve(MODE_TRANSIT, 2000, true, 0, false);
    TEST_ASSERT_EQUAL_UINT32(60, gpsLow.gpsPeriodSec);
    TEST_ASSERT_EQUAL_UINT32(1440u * 60u, gpsHigh.gpsPeriodSec);

    NotecardSchedule syncLow = resolve(MODE_STORAGE, 0, false, 0, true);
    NotecardSchedule syncHigh = resolve(MODE_TRANSIT, 0, false, 5000, true);
    TEST_ASSERT_EQUAL_UINT16(1, syncLow.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(1, syncLow.inboundMin);
    TEST_ASSERT_EQUAL_UINT16(1440, syncHigh.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(1440, syncHigh.inboundMin);
}

void test_interval_only_change_reconfigures(void) {
    NotecardSchedule transitLegacy = resolve(MODE_TRANSIT, 0, false, 0, false);
    NotecardSchedule transitSync = resolve(MODE_TRANSIT, 0, false, 30, true);
    NotecardSchedule transitGps = resolve(MODE_TRANSIT, 2, true, 0, false);
    TEST_ASSERT_TRUE(notecardScheduleNeedsReconfigure(&transitLegacy, &transitSync));
    TEST_ASSERT_TRUE(notecardScheduleNeedsReconfigure(&transitLegacy, &transitGps));
    TEST_ASSERT_TRUE(notecardScheduleNeedsReconfigure(&transitSync, &transitGps));

    NotecardSchedule storageLegacy = resolve(MODE_STORAGE, 0, false, 0, false);
    NotecardSchedule storageSync = resolve(MODE_STORAGE, 0, false, 15, true);
    TEST_ASSERT_TRUE(notecardScheduleNeedsReconfigure(&storageLegacy, &storageSync));

    // A mode change reconfigures even when both intervals are unset.
    TEST_ASSERT_TRUE(notecardScheduleNeedsReconfigure(&transitLegacy, &storageLegacy));
}

static void assert_no_gps_seconds(const NotecardRequestPlan* plan) {
    TEST_ASSERT_FALSE(plan->sendGpsSeconds);
    TEST_ASSERT_EQUAL_UINT32(0, plan->gpsPeriodSec);
}

void test_request_plan_fields_for_each_mode(void) {
    NotecardSchedule demo = resolve(MODE_DEMO, 9, true, 9, true);
    NotecardRequestPlan demoPlan = notecardRequestPlan(&demo, false);
    TEST_ASSERT_TRUE(demoPlan.sendAuxSetup);
    TEST_ASSERT_FALSE(demoPlan.intervalsOnly);
    TEST_ASSERT_TRUE(demoPlan.sendHubMode);
    TEST_ASSERT_EQUAL_STRING("continuous", demoPlan.hubMode);
    TEST_ASSERT_TRUE(demoPlan.sendImmediateSync);
    TEST_ASSERT_TRUE(demoPlan.sendOutboundInbound);
    TEST_ASSERT_EQUAL_UINT16(1, demoPlan.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(1440, demoPlan.inboundMin);
    TEST_ASSERT_TRUE(demoPlan.sendDuration);
    TEST_ASSERT_EQUAL_UINT16(15, demoPlan.durationMin);
    TEST_ASSERT_TRUE(demoPlan.sendLocation);
    TEST_ASSERT_EQUAL_STRING("off", demoPlan.locationMode);
    assert_no_gps_seconds(&demoPlan);

    NotecardSchedule transit = resolve(MODE_TRANSIT, 0, false, 0, false);
    NotecardRequestPlan transitPlan = notecardRequestPlan(&transit, false);
    TEST_ASSERT_TRUE(transitPlan.sendAuxSetup);
    TEST_ASSERT_EQUAL_STRING("periodic", transitPlan.hubMode);
    TEST_ASSERT_FALSE(transitPlan.sendImmediateSync);
    TEST_ASSERT_FALSE(transitPlan.sendDuration);
    TEST_ASSERT_TRUE(transitPlan.sendOutboundInbound);
    TEST_ASSERT_EQUAL_UINT16(10, transitPlan.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(15, transitPlan.inboundMin);
    TEST_ASSERT_TRUE(transitPlan.sendLocation);
    TEST_ASSERT_EQUAL_STRING("periodic", transitPlan.locationMode);
    TEST_ASSERT_TRUE(transitPlan.sendGpsSeconds);
    TEST_ASSERT_EQUAL_UINT32(60, transitPlan.gpsPeriodSec);

    NotecardSchedule transitSet = resolve(MODE_TRANSIT, 5, true, 30, true);
    NotecardRequestPlan transitSetPlan = notecardRequestPlan(&transitSet, false);
    TEST_ASSERT_EQUAL_UINT16(30, transitSetPlan.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(30, transitSetPlan.inboundMin);
    TEST_ASSERT_EQUAL_UINT32(300, transitSetPlan.gpsPeriodSec);
    TEST_ASSERT_FALSE(transitSetPlan.sendDuration);
    TEST_ASSERT_FALSE(transitSetPlan.sendImmediateSync);

    NotecardSchedule storage = resolve(MODE_STORAGE, 5, true, 0, false);
    NotecardRequestPlan storagePlan = notecardRequestPlan(&storage, false);
    TEST_ASSERT_TRUE(storagePlan.sendOutboundInbound);
    TEST_ASSERT_EQUAL_UINT16(60, storagePlan.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(60, storagePlan.inboundMin);
    TEST_ASSERT_TRUE(storagePlan.sendLocation);
    TEST_ASSERT_EQUAL_STRING("off", storagePlan.locationMode);
    assert_no_gps_seconds(&storagePlan);
    TEST_ASSERT_FALSE(storagePlan.sendDuration);

    NotecardSchedule storageSet = resolve(MODE_STORAGE, 0, false, 15, true);
    NotecardRequestPlan storageSetPlan = notecardRequestPlan(&storageSet, false);
    TEST_ASSERT_EQUAL_UINT16(15, storageSetPlan.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(15, storageSetPlan.inboundMin);
    assert_no_gps_seconds(&storageSetPlan);

    NotecardSchedule sleep = resolve(MODE_SLEEP, 1440, true, 1440, true);
    NotecardRequestPlan sleepPlan = notecardRequestPlan(&sleep, false);
    TEST_ASSERT_TRUE(sleepPlan.sendAuxSetup);
    TEST_ASSERT_EQUAL_STRING("minimum", sleepPlan.hubMode);
    TEST_ASSERT_FALSE(sleepPlan.sendImmediateSync);
    TEST_ASSERT_FALSE(sleepPlan.sendOutboundInbound);
    TEST_ASSERT_FALSE(sleepPlan.sendDuration);
    TEST_ASSERT_TRUE(sleepPlan.sendLocation);
    TEST_ASSERT_EQUAL_STRING("off", sleepPlan.locationMode);
    assert_no_gps_seconds(&sleepPlan);
}

void test_interval_only_plan_leaves_tracking_setup_off(void) {
    NotecardSchedule transit = resolve(MODE_TRANSIT, 2, true, 20, true);
    NotecardRequestPlan only = notecardRequestPlan(&transit, true);
    TEST_ASSERT_TRUE(only.intervalsOnly);
    TEST_ASSERT_FALSE(only.sendAuxSetup);
    TEST_ASSERT_TRUE(only.sendHubMode);
    TEST_ASSERT_EQUAL_STRING("periodic", only.hubMode);
    TEST_ASSERT_FALSE(only.sendImmediateSync);
    TEST_ASSERT_FALSE(only.sendDuration);
    TEST_ASSERT_TRUE(only.sendOutboundInbound);
    TEST_ASSERT_EQUAL_UINT16(20, only.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(20, only.inboundMin);
    TEST_ASSERT_TRUE(only.sendLocation);
    TEST_ASSERT_TRUE(only.sendGpsSeconds);
    TEST_ASSERT_EQUAL_UINT32(120, only.gpsPeriodSec);

    // Storage has no GPS period, so the interval path does not send location.
    NotecardSchedule storage = resolve(MODE_STORAGE, 2, true, 20, true);
    NotecardRequestPlan storageOnly = notecardRequestPlan(&storage, true);
    TEST_ASSERT_FALSE(storageOnly.sendAuxSetup);
    TEST_ASSERT_TRUE(storageOnly.sendOutboundInbound);
    TEST_ASSERT_EQUAL_UINT16(20, storageOnly.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(20, storageOnly.inboundMin);
    TEST_ASSERT_FALSE(storageOnly.sendLocation);
    assert_no_gps_seconds(&storageOnly);
    TEST_ASSERT_FALSE(storageOnly.sendDuration);
}

void test_schedule_retry_backoff(void) {
    TEST_ASSERT_EQUAL_UINT32(0, scheduleRetryDelayMs(0));
    TEST_ASSERT_EQUAL_UINT32(SYNC_CHECK_INTERVAL_MS, scheduleRetryDelayMs(1));
    TEST_ASSERT_EQUAL_UINT32(SYNC_CHECK_INTERVAL_MS * 2u, scheduleRetryDelayMs(2));
    TEST_ASSERT_EQUAL_UINT32(160000u, scheduleRetryDelayMs(6));
    TEST_ASSERT_EQUAL_UINT32(5u * 60u * 1000u, scheduleRetryDelayMs(7));
    TEST_ASSERT_EQUAL_UINT32(5u * 60u * 1000u, scheduleRetryDelayMs(30));

    TEST_ASSERT_TRUE(scheduleRetryDue(0, 0));
    TEST_ASSERT_TRUE(scheduleRetryDue(1000, 0));
    TEST_ASSERT_FALSE(scheduleRetryDue(1000, 6000));
    TEST_ASSERT_TRUE(scheduleRetryDue(6000, 6000));
    TEST_ASSERT_TRUE(scheduleRetryDue(7000, 6000));
    // notBefore just after a millis wrap is still in the future.
    TEST_ASSERT_FALSE(scheduleRetryDue(0xFFFFFFF0u, 10u));
    // now just after the wrap is due for a notBefore from before the wrap.
    TEST_ASSERT_TRUE(scheduleRetryDue(10u, 0xFFFFFFF0u));
}

void test_identical_config_does_not_reconfigure(void) {
    NotecardSchedule a = resolve(MODE_TRANSIT, 5, true, 15, true);
    NotecardSchedule b = resolve(MODE_TRANSIT, 5, true, 15, true);
    TEST_ASSERT_FALSE(notecardScheduleNeedsReconfigure(&a, &b));

    NotecardSchedule storageA = resolve(MODE_STORAGE, 0, false, 60, true);
    NotecardSchedule storageB = resolve(MODE_STORAGE, 9, false, 60, true);
    TEST_ASSERT_EQUAL_UINT16(60, storageA.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(60, storageB.outboundMin);
    TEST_ASSERT_FALSE(notecardScheduleNeedsReconfigure(&storageA, &storageB));

    // The same logical schedule built through the config helper matches.
    SongbirdConfig cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.mode = MODE_TRANSIT;
    cfg.gpsIntervalMin = 5;
    cfg.gpsIntervalSet = true;
    cfg.syncIntervalMin = 15;
    cfg.syncIntervalSet = true;
    NotecardSchedule fromConfig = notecardScheduleFor(MODE_TRANSIT, &cfg);
    TEST_ASSERT_FALSE(notecardScheduleNeedsReconfigure(&a, &fromConfig));
    TEST_ASSERT_EQUAL_UINT32(300, fromConfig.gpsPeriodSec);
    TEST_ASSERT_EQUAL_UINT16(15, fromConfig.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(15, fromConfig.inboundMin);

    TEST_ASSERT_TRUE(notecardScheduleNeedsReconfigure(&a, NULL));
    TEST_ASSERT_TRUE(notecardScheduleNeedsReconfigure(NULL, &a));
}

int main(int argc, char** argv) {
    (void)argc;
    (void)argv;
    UNITY_BEGIN();
    RUN_TEST(test_unset_matches_legacy_for_every_mode);
    RUN_TEST(test_transit_and_storage_custom_sync);
    RUN_TEST(test_transit_custom_gps_interval);
    RUN_TEST(test_demo_and_sleep_ignore_both_intervals);
    RUN_TEST(test_clamp_edges_one_and_1440);
    RUN_TEST(test_interval_only_change_reconfigures);
    RUN_TEST(test_request_plan_fields_for_each_mode);
    RUN_TEST(test_interval_only_plan_leaves_tracking_setup_off);
    RUN_TEST(test_schedule_retry_backoff);
    RUN_TEST(test_identical_config_does_not_reconfigure);
    return UNITY_END();
}
