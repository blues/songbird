/**
 * @file SongbirdEnvParse.h
 * @brief Strict integer parsing for Notehub environment values
 *
 * Native tests compile SongbirdEnvParse.cpp. notecardEnvGetInt() and the
 * gps/sync interval fetch both use this, so "15x" is not read as 15.
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#ifndef SONGBIRD_ENV_PARSE_H
#define SONGBIRD_ENV_PARSE_H

#include <stdbool.h>
#include <stdint.h>

/**
 * @brief Parse text as one complete base-10 integer
 *
 * Uses a 64-bit parse so a 32-bit ARM long and a 64-bit host agree.
 * Rejects NULL, empty, leading space, trailing junk, and negative overflow.
 * Positive overflow (a value that does not fit in int64) still returns true
 * with INT64_MAX, so a huge interval can clamp the same way 2000 does.
 * "0" and in-range negatives are successful parses.
 */
bool songbirdParseWholeInt(const char* text, long long* valueOut);

/**
 * @brief Parse a gps_interval_min or sync_interval_min value
 *
 * Accepts a complete integer from 1 up. Values above 1440, including a
 * number bigger than INT32_MAX or int64, clamp to 1440. 0, negative, empty,
 * and non-numeric text (including "15x") return false.
 */
bool envParseIntervalMin(const char* text, uint16_t* minutesOut);

/**
 * @brief Store or clear one interval from an env fetch
 *
 * present is false when the key was absent. Invalid text also clears the
 * set flag. The stored minute count is left as it was when the flag clears.
 * Returns true only when a valid value was stored.
 */
bool envApplyIntervalSetting(uint16_t* minutes, bool* setFlag,
                             bool present, const char* text);

#endif // SONGBIRD_ENV_PARSE_H
