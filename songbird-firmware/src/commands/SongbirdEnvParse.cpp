/**
 * @file SongbirdEnvParse.cpp
 * @brief Strict integer parsing for Notehub environment values
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#include "SongbirdEnvParse.h"

#include <errno.h>
#include <stdlib.h>

static const long ENV_INTERVAL_MIN_LIMIT = 1;
static const long ENV_INTERVAL_MAX_LIMIT = 1440;

bool songbirdParseWholeInt(const char* text, long long* valueOut) {
    if (text == NULL || valueOut == NULL || text[0] == '\0') {
        return false;
    }
    // strtoll skips leading spaces. A Notehub value with a leading space is
    // not a clean integer, so require a sign or a digit in the first byte.
    if (text[0] != '+' && text[0] != '-' && (text[0] < '0' || text[0] > '9')) {
        return false;
    }

    errno = 0;
    char* end = NULL;
    long long value = strtoll(text, &end, 10);
    if (end == text || end == NULL || *end != '\0') {
        return false;
    }
    // A number that does not fit in int64 is still a positive integer when
    // strtoll stops at INT64_MAX. Negative overflow stays a reject.
    if (errno == ERANGE && value < 0) {
        return false;
    }
    *valueOut = value;
    return true;
}

bool envParseIntervalMin(const char* text, uint16_t* minutesOut) {
    if (minutesOut == NULL) {
        return false;
    }
    long long value = 0;
    if (!songbirdParseWholeInt(text, &value)) {
        return false;
    }
    if (value < ENV_INTERVAL_MIN_LIMIT) {
        return false;
    }
    if (value > ENV_INTERVAL_MAX_LIMIT) {
        value = ENV_INTERVAL_MAX_LIMIT;
    }
    *minutesOut = (uint16_t)value;
    return true;
}

bool envApplyIntervalSetting(uint16_t* minutes, bool* setFlag,
                             bool present, const char* text) {
    if (minutes == NULL || setFlag == NULL) {
        return false;
    }
    uint16_t parsed = 0;
    if (present && envParseIntervalMin(text, &parsed)) {
        *minutes = parsed;
        *setFlag = true;
        return true;
    }
    *setFlag = false;
    return false;
}
