/**
 * @file test_interval_parse.cpp
 * @brief Host tests for gps/sync interval text and a removed env key
 *
 * Compiles the production parser. 0, negatives, and non-numeric text are
 * unset. A missing key clears a previously set flag.
 */

#include <unity.h>
#include "native_stubs.h"
#include "SongbirdEnvParse.cpp"
#include "SongbirdSchedule.cpp"

void setUp(void) {}
void tearDown(void) {}

static void assert_unset(const char* text) {
    uint16_t minutes = 99;
    bool setFlag = true;
    TEST_ASSERT_FALSE(envParseIntervalMin(text, &minutes));
    TEST_ASSERT_FALSE(envApplyIntervalSetting(&minutes, &setFlag, true, text));
    TEST_ASSERT_FALSE(setFlag);
    TEST_ASSERT_EQUAL_UINT16(99, minutes);
}

void test_zero_negative_and_non_numeric_are_unset(void) {
    assert_unset("0");
    assert_unset("-5");
    assert_unset("abc");
    assert_unset("");
    assert_unset("15x");
    assert_unset(NULL);

    long long whole = 1;
    TEST_ASSERT_TRUE(songbirdParseWholeInt("0", &whole));
    TEST_ASSERT_EQUAL_INT(0, (int)whole);
    TEST_ASSERT_TRUE(songbirdParseWholeInt("-5", &whole));
    TEST_ASSERT_EQUAL_INT(-5, (int)whole);
    TEST_ASSERT_FALSE(songbirdParseWholeInt("-999999999999999999999", &whole));
    TEST_ASSERT_FALSE(songbirdParseWholeInt("abc", &whole));
    TEST_ASSERT_FALSE(songbirdParseWholeInt("", &whole));
    TEST_ASSERT_FALSE(songbirdParseWholeInt("15x", &whole));
}

void test_above_range_clamps_to_1440(void) {
    uint16_t minutes = 0;
    TEST_ASSERT_TRUE(envParseIntervalMin("2000", &minutes));
    TEST_ASSERT_EQUAL_UINT16(1440, minutes);
    // Bigger than INT32_MAX. A 32-bit strtol reports ERANGE; this parse
    // still clamps, matching the host.
    TEST_ASSERT_TRUE(envParseIntervalMin("2147483648", &minutes));
    TEST_ASSERT_EQUAL_UINT16(1440, minutes);
    TEST_ASSERT_TRUE(envParseIntervalMin("99999999999", &minutes));
    TEST_ASSERT_EQUAL_UINT16(1440, minutes);
    TEST_ASSERT_TRUE(envParseIntervalMin("999999999999999999999", &minutes));
    TEST_ASSERT_EQUAL_UINT16(1440, minutes);

    bool setFlag = false;
    minutes = 0;
    TEST_ASSERT_TRUE(envApplyIntervalSetting(&minutes, &setFlag, true, "2000"));
    TEST_ASSERT_TRUE(setFlag);
    TEST_ASSERT_EQUAL_UINT16(1440, minutes);

    NotecardSchedule transit = notecardResolveSchedule(MODE_TRANSIT, minutes, setFlag, 0, false);
    TEST_ASSERT_EQUAL_UINT32(1440u * 60u, transit.gpsPeriodSec);
    TEST_ASSERT_EQUAL_UINT16(10, transit.outboundMin);
}

void test_valid_edges_and_removed_key(void) {
    uint16_t minutes = 0;
    bool setFlag = false;
    TEST_ASSERT_TRUE(envApplyIntervalSetting(&minutes, &setFlag, true, "1"));
    TEST_ASSERT_EQUAL_UINT16(1, minutes);
    TEST_ASSERT_TRUE(envApplyIntervalSetting(&minutes, &setFlag, true, "15"));
    TEST_ASSERT_EQUAL_UINT16(15, minutes);
    TEST_ASSERT_TRUE(envApplyIntervalSetting(&minutes, &setFlag, true, "1440"));
    TEST_ASSERT_EQUAL_UINT16(1440, minutes);

    // The key was set, then removed from the env fetch.
    TEST_ASSERT_FALSE(envApplyIntervalSetting(&minutes, &setFlag, false, NULL));
    TEST_ASSERT_FALSE(setFlag);

    NotecardSchedule storage = notecardResolveSchedule(MODE_STORAGE, 0, false, minutes, setFlag);
    TEST_ASSERT_EQUAL_UINT16(60, storage.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(60, storage.inboundMin);
    TEST_ASSERT_FALSE(storage.setGpsSeconds);

    NotecardSchedule transit = notecardResolveSchedule(MODE_TRANSIT, minutes, setFlag, minutes, setFlag);
    TEST_ASSERT_EQUAL_UINT16(10, transit.outboundMin);
    TEST_ASSERT_EQUAL_UINT16(15, transit.inboundMin);
    TEST_ASSERT_EQUAL_UINT32(60, transit.gpsPeriodSec);
}

int main(int argc, char** argv) {
    (void)argc;
    (void)argv;
    UNITY_BEGIN();
    RUN_TEST(test_zero_negative_and_non_numeric_are_unset);
    RUN_TEST(test_above_range_clamps_to_1440);
    RUN_TEST(test_valid_edges_and_removed_key);
    return UNITY_END();
}
