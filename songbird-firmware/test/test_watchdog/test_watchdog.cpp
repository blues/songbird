/**
 * @file test_watchdog.cpp
 * @brief Host tests for IWDG liveness aggregation, reset-note reasons,
 *        and the note-c timeout versus watchdog window.
 */

#include <unity.h>
#include "native_stubs.h"
#include "SongbirdConfig.h"
#include "SongbirdBootReason.h"
#include "SongbirdWatchdogBudget.h"
#include "SongbirdLiveness.h"
#include "SongbirdLiveness.cpp"

static void beatAll(TaskLivenessState* state, uint32_t nowMs) {
    for (int i = 0; i < LIVENESS_COUNT; i++) {
        taskLivenessStateBeat(state, (TaskLivenessId)i, nowMs);
    }
}

void setUp(void) {}
void tearDown(void) {}

void test_reset_note_brownout_and_watchdog(void) {
    TEST_ASSERT_EQUAL_STRING("brownout_reset", powerResetNoteReason(BOOT_CAUSE_BROWNOUT));
    TEST_ASSERT_EQUAL_STRING("watchdog_reset", powerResetNoteReason(BOOT_CAUSE_WATCHDOG));
}

void test_reset_note_silent_for_normal_and_unknown(void) {
    TEST_ASSERT_NULL(powerResetNoteReason(BOOT_CAUSE_NORMAL));
    TEST_ASSERT_NULL(powerResetNoteReason(BOOT_CAUSE_UNKNOWN));
}

void test_liveness_requires_every_task(void) {
    TaskLivenessState state;
    taskLivenessStateReset(&state);

    TEST_ASSERT_FALSE(taskLivenessStateFresh(&state, 0, WATCHDOG_LIVENESS_PERIOD_MS));

    for (int i = 0; i < LIVENESS_COUNT - 1; i++) {
        taskLivenessStateBeat(&state, (TaskLivenessId)i, 1000);
        TEST_ASSERT_FALSE(taskLivenessStateFresh(&state, 1000, WATCHDOG_LIVENESS_PERIOD_MS));
    }
    taskLivenessStateBeat(&state, LIVENESS_ENV, 1000);
    TEST_ASSERT_TRUE(taskLivenessStateFresh(&state, 1000, WATCHDOG_LIVENESS_PERIOD_MS));
}

void test_liveness_one_stale_task_blocks_the_kick(void) {
    TaskLivenessState state;
    taskLivenessStateReset(&state);
    beatAll(&state, 0);

    uint32_t now = WATCHDOG_LIVENESS_PERIOD_MS;
    TEST_ASSERT_TRUE(taskLivenessStateFresh(&state, now, WATCHDOG_LIVENESS_PERIOD_MS));

    now = WATCHDOG_LIVENESS_PERIOD_MS + 1;
    TEST_ASSERT_FALSE(taskLivenessStateFresh(&state, now, WATCHDOG_LIVENESS_PERIOD_MS));

    // Everyone except the Notecard task checks in again.
    for (int i = 0; i < LIVENESS_COUNT; i++) {
        if (i == LIVENESS_NOTECARD) {
            continue;
        }
        taskLivenessStateBeat(&state, (TaskLivenessId)i, now);
    }
    TEST_ASSERT_FALSE(taskLivenessStateFresh(&state, now, WATCHDOG_LIVENESS_PERIOD_MS));

    taskLivenessStateBeat(&state, LIVENESS_NOTECARD, now);
    TEST_ASSERT_TRUE(taskLivenessStateFresh(&state, now, WATCHDOG_LIVENESS_PERIOD_MS));
}

void test_liveness_millis_wrap(void) {
    TaskLivenessState state;
    taskLivenessStateReset(&state);
    uint32_t then = 0xFFFFFFF0u;
    beatAll(&state, then);
    uint32_t now = then + 1000u; // wraps
    TEST_ASSERT_TRUE(taskLivenessStateFresh(&state, now, WATCHDOG_LIVENESS_PERIOD_MS));
    TEST_ASSERT_FALSE(taskLivenessStateFresh(&state, then + WATCHDOG_LIVENESS_PERIOD_MS + 1u,
                                              WATCHDOG_LIVENESS_PERIOD_MS));
}

void test_request_segment_fits_under_fast_lsi(void) {
    uint32_t overrideSecs = NOTECARD_RESPONSE_TIMEOUT_MS / 1000u;
    uint32_t segment = noteHostSegmentMs(overrideSecs);
    uint32_t reload = iwdgReloadForTimeoutMs(WATCHDOG_TIMEOUT_MS);
    uint32_t fastMs = iwdgTimeoutMsAtHz(reload, iwdgFastLsiHz());

    // Default note-c wait is 30 s. The configured override is exactly 10 s
    // because (secs - 1) * 1000 + 1000 collapses to secs * 1000.
    TEST_ASSERT_EQUAL_UINT32(30000u, noteHostSegmentMs(0));
    TEST_ASSERT_EQUAL_UINT32(10000u, segment);

    // +5% LSI shortens a 26 s nominal window to about 24.8 s, still above
    // one segment and above the 50 ms I2C poll that kicks during a wait.
    TEST_ASSERT_TRUE(segment < fastMs);
    TEST_ASSERT_TRUE(NOTE_C_I2C_POLL_DELAY_MS < fastMs);
    TEST_ASSERT_TRUE(WATCHDOG_LIVENESS_PERIOD_MS > segment);
    TEST_ASSERT_TRUE(WATCHDOG_LIVENESS_PERIOD_MS < fastMs);

    // Six timed-out attempts do NOT fit. The delay hook, not a longer
    // watchdog, is what covers that sum.
    TEST_ASSERT_TRUE(noteHostRequestWorstMs(overrideSecs) > fastMs);
}

void test_reva_stop2_far_below_u5_fast_lsi(void) {
    // DS13737 Table 84 fast end is 33.6 kHz. Stop 2 is capped at 2000 ms.
    uint32_t reload = iwdgReloadForTimeoutMs(WATCHDOG_TIMEOUT_MS);
    uint32_t fastMs = iwdgTimeoutMsAtHz(reload, iwdgU5FastLsiHz());
    TEST_ASSERT_EQUAL_UINT32(33600u, iwdgU5FastLsiHz());
    TEST_ASSERT_EQUAL_UINT32(2000u, LP_MAX_STOP_TICKS);
    TEST_ASSERT_TRUE(LP_MAX_STOP_TICKS * 4u < fastMs);
}

int main(int argc, char** argv) {
    (void)argc;
    (void)argv;
    UNITY_BEGIN();
    RUN_TEST(test_reset_note_brownout_and_watchdog);
    RUN_TEST(test_reset_note_silent_for_normal_and_unknown);
    RUN_TEST(test_liveness_requires_every_task);
    RUN_TEST(test_liveness_one_stale_task_blocks_the_kick);
    RUN_TEST(test_liveness_millis_wrap);
    RUN_TEST(test_request_segment_fits_under_fast_lsi);
    RUN_TEST(test_reva_stop2_far_below_u5_fast_lsi);
    return UNITY_END();
}
