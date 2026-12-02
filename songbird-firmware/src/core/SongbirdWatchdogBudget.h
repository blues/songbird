/**
 * @file SongbirdWatchdogBudget.h
 * @brief IWDG reload and note-c host-wait arithmetic
 *
 * Shared by the Cygnet watchdog init and the native tests so the programmed
 * reload and the "does one request fit" check cannot drift apart.
 *
 * note-c (n_request.c, _noteTransaction_calculateTimeoutMs) waits
 *   (CARD_INTER_TRANSACTION_TIMEOUT_SEC - 1) * 1000 + 1000
 * milliseconds for an ordinary request. The timeout is 30 s unless
 * NoteSetRequestTimeout overrides it. A NULL response is retried
 * CARD_REQUEST_RETRIES_ALLOWED (5) more times, with RETRY_DELAY_MS (500)
 * between attempts. The I2C receive loop calls the platform delay every
 * 50 ms while it waits, which is where the firmware kicks the watchdog.
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#ifndef SONGBIRD_WATCHDOG_BUDGET_H
#define SONGBIRD_WATCHDOG_BUDGET_H

#include <stdint.h>

#define NOTE_C_DEFAULT_TIMEOUT_SEC   30u
#define NOTE_C_REQUEST_RETRIES       5u   // CARD_REQUEST_RETRIES_ALLOWED
#define NOTE_C_RETRY_DELAY_MS        500u
#define NOTE_C_I2C_POLL_DELAY_MS     50u
// Longest single NoteDelayMs on the I2C request path: the Notecard
// library's receive retry (NoteI2c_Arduino.cpp) and CARD_REQUEST_I2C_NACK_WAIT_MS.
#define NOTE_C_I2C_LONGEST_DELAY_MS  1000u
// STM32duino Wire waits at most I2C_TIMEOUT_TICK (100) HAL_GetTick ms
// inside one endTransmission/requestFrom, and that call does not go
// through NoteDelayMs.
#define WIRE_I2C_TIMEOUT_MS          100u

#define IWDG_LSI_NOMINAL_HZ          32000u
#define IWDG_PRESCALER               256u
// STM32L433 datasheet: internal 32 kHz RC, accuracy ±5% → 33600 Hz.
#define IWDG_LSI_L4_TOLERANCE_PERCENT 5u
// STM32U575 DS13737 Table 84, LSIPREDIV = 0 (the undivided clock the IWDG
// uses). Across 1.58–3.6 V and –40 to 125 °C the characterized range is
// 30.4–33.6 kHz. The fast end is what shortens the window.
#define IWDG_LSI_U5_FAST_HZ          33600u
// Rev A Stop 2 cap. The FreeRTOS tick is 1 ms (SongbirdLowPower.cpp counts
// 32 LSI ticks per RTOS tick), so this is 2000 ms.
#define LP_MAX_STOP_TICKS            2000u

// Single-return bodies so these stay constexpr under the native test's C++11.
constexpr uint32_t noteHostSegmentMs(uint32_t overrideSecs) {
    return (((overrideSecs == 0u) ? NOTE_C_DEFAULT_TIMEOUT_SEC : overrideSecs) - 1u) * 1000u + 1000u;
}

// One requestAndResponse when every attempt times out and nothing kicks
// during the wait: (retries + 1) segments plus a delay after each attempt.
constexpr uint32_t noteHostRequestWorstMs(uint32_t overrideSecs) {
    return (NOTE_C_REQUEST_RETRIES + 1u) * noteHostSegmentMs(overrideSecs)
         + (NOTE_C_REQUEST_RETRIES + 1u) * NOTE_C_RETRY_DELAY_MS;
}

constexpr uint32_t iwdgReloadForTimeoutMs(uint32_t timeoutMs) {
    return ((timeoutMs * (IWDG_LSI_NOMINAL_HZ / IWDG_PRESCALER)) / 1000u) > 0xFFFu
        ? 0xFFFu
        : ((timeoutMs * (IWDG_LSI_NOMINAL_HZ / IWDG_PRESCALER)) / 1000u);
}

// (reload + 1) counts * prescaler / f_LSI, in milliseconds.
constexpr uint32_t iwdgTimeoutMsAtHz(uint32_t reload, uint32_t lsiHz) {
    return (uint32_t)(((uint64_t)(reload + 1u) * (uint64_t)IWDG_PRESCALER * 1000ull) / lsiHz);
}

// Fast LSI on the STM32L433 (±5%). Existing tests call this name.
constexpr uint32_t iwdgFastLsiHz(void) {
    return (IWDG_LSI_NOMINAL_HZ * (100u + IWDG_LSI_L4_TOLERANCE_PERCENT)) / 100u;
}

constexpr uint32_t iwdgU5FastLsiHz(void) {
    return IWDG_LSI_U5_FAST_HZ;
}

// Kick, then the delay runs, then one Wire transaction can finish before
// the next NoteDelayMs. That is the longest gap on Songbird's I2C path.
constexpr uint32_t noteI2cWorstKickGapMs(void) {
    return NOTE_C_I2C_LONGEST_DELAY_MS + WIRE_I2C_TIMEOUT_MS;
}

#endif // SONGBIRD_WATCHDOG_BUDGET_H
