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

#define IWDG_LSI_NOMINAL_HZ          32000u
#define IWDG_PRESCALER               256u
// STM32L433 datasheet: internal 32 kHz RC, accuracy ±5%.
#define IWDG_LSI_TOLERANCE_PERCENT   5u

inline uint32_t noteHostSegmentMs(uint32_t overrideSecs) {
    uint32_t secs = (overrideSecs == 0u) ? NOTE_C_DEFAULT_TIMEOUT_SEC : overrideSecs;
    return (secs - 1u) * 1000u + 1000u;
}

// One requestAndResponse when every attempt times out and nothing kicks
// during the wait: (retries + 1) segments plus a delay after each attempt.
inline uint32_t noteHostRequestWorstMs(uint32_t overrideSecs) {
    uint32_t attempts = NOTE_C_REQUEST_RETRIES + 1u;
    return attempts * noteHostSegmentMs(overrideSecs) + attempts * NOTE_C_RETRY_DELAY_MS;
}

inline uint32_t iwdgReloadForTimeoutMs(uint32_t timeoutMs) {
    uint32_t ticksPerSecond = IWDG_LSI_NOMINAL_HZ / IWDG_PRESCALER;
    uint32_t reload = (timeoutMs * ticksPerSecond) / 1000u;
    if (reload > 0xFFFu) {
        reload = 0xFFFu;
    }
    return reload;
}

// (reload + 1) counts * prescaler / f_LSI, in milliseconds.
inline uint32_t iwdgTimeoutMsAtHz(uint32_t reload, uint32_t lsiHz) {
    return (uint32_t)(((uint64_t)(reload + 1u) * (uint64_t)IWDG_PRESCALER * 1000ull) / lsiHz);
}

// Fast LSI expires the watchdog sooner than the nominal 32 kHz programming.
inline uint32_t iwdgFastLsiHz(void) {
    return (IWDG_LSI_NOMINAL_HZ * (100u + IWDG_LSI_TOLERANCE_PERCENT)) / 100u;
}

#endif // SONGBIRD_WATCHDOG_BUDGET_H
