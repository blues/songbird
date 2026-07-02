/**
 * @file SongbirdPower.h
 * @brief Power monitoring interface for Songbird
 *
 * Provides:
 *   - PVD (Programmable Voltage Detector) initialization and ISR
 *     for early-warning brownout detection (~2.9V threshold)
 *   - Boot cause detection via RCC->CSR reset flags
 *   - Boot-loop detection and prevention logic
 *
 * Design:
 *   - PVD ISR sets a volatile flag (g_pvdShutdownRequested) only —
 *     no blocking operations in interrupt context.
 *   - MainTask polls the flag and executes the safe shutdown sequence.
 *   - Boot cause is determined before FreeRTOS starts, stored in state,
 *     and optionally reported to Notehub after connection.
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#ifndef SONGBIRD_POWER_H
#define SONGBIRD_POWER_H

#include <Arduino.h>
#include "SongbirdConfig.h"

// =============================================================================
// Boot Cause
// =============================================================================

typedef enum {
    BOOT_CAUSE_NORMAL = 0,  // Pin reset, power-on, or software reset
    BOOT_CAUSE_BROWNOUT,    // BOR (Brown-Out Reset) detected
    BOOT_CAUSE_WATCHDOG,    // Independent watchdog reset
    BOOT_CAUSE_UNKNOWN      // Could not determine
} BootCause;

// =============================================================================
// Power Module Interface
// =============================================================================

/**
 * @brief Initialize the power monitoring subsystem
 *
 * - Reads and clears RCC->CSR reset flags (call before clearing elsewhere)
 * - Configures and enables PVD at PVD_SHUTDOWN_LEVEL (~2.9V)
 * - Enables NVIC for PVD_PVM_IRQn
 *
 * Must be called early in setup(), before FreeRTOS scheduler starts.
 * Does NOT require I2C mutex (no Notecard access).
 */
void powerInit(void);

/**
 * @brief Get the boot cause determined at startup
 *
 * Valid after powerInit() has been called.
 *
 * @return Boot cause enum value
 */
BootCause powerGetBootCause(void);

/**
 * @brief Get the boot cause as a short string for logging
 *
 * @return "brownout", "watchdog", "normal", or "unknown"
 */
const char* powerGetBootCauseString(void);

/**
 * @brief Check if this boot was caused by a brownout reset
 *
 * @return true if RCC_CSR_BORRSTF was set at startup
 */
bool powerWasBrownoutReset(void);

/**
 * @brief Check whether boot-loop condition is detected and handle it
 *
 * Should be called from setup() after state is loaded but before
 * FreeRTOS tasks are created. If a boot-loop is detected, this function
 * enters a low-power hold for BOOT_LOOP_HOLD_SEC seconds.
 *
 * A boot-loop is defined as BOOT_LOOP_MAX_COUNT consecutive brownout
 * resets within BOOT_LOOP_WINDOW_SEC seconds.
 *
 * @return true if a boot-loop was detected (hold was entered)
 */
bool powerCheckAndHandleBootLoop(void);

/**
 * @brief True while VDD is still below the PVD threshold
 *
 * PVDO is level-sensitive. The falling-edge interrupt can latch after a
 * glitch that has already recovered; callers must check this before
 * treating the trip as a low-battery shutdown.
 *
 * Valid after powerInit().
 */
bool powerIsVddBelowPvd(void);

// =============================================================================
// Independent Watchdog (IWDG)
// =============================================================================

/**
 * @brief Start the independent watchdog (IWDG)
 *
 * Once started the IWDG cannot be stopped and MUST be refreshed at least once
 * every WATCHDOG_TIMEOUT_MS or the MCU is reset (reported afterwards as
 * BOOT_CAUSE_WATCHDOG via RCC_CSR_IWDGRSTF). This recovers an unattended
 * battery device from a hung task (I2C lockup, stuck mutex, deadlock).
 *
 * The IWDG clock is the LSI (~32 kHz), independent of the main clock, so it
 * keeps running even if the core clock stalls. Call once from MainTask after
 * initialization completes, then refresh from the MainTask loop.
 *
 * Does NOT require the I2C mutex (no Notecard access).
 *
 * Compiled in only for builds that pass -DSONGBIRD_IWDG (the Cygnet envs).
 * Other builds, including Rev A, get a no-op so their Stop 2 path is unchanged.
 *
 * On STM32L4 the counter keeps running in Stop and Standby unless option
 * bytes IWDG_STOP and IWDG_STDBY freeze it. This driver does not program
 * those bits. Do not enter Stop or Standby for longer than
 * WATCHDOG_TIMEOUT_MS while the watchdog is running. Songbird's long sleep
 * is Notecard ATTN power-gating (host VDD removed), which stops the IWDG
 * with the core; it is not an MCU Stop.
 */
void powerWatchdogInit(void);

/**
 * @brief Refresh (kick) the independent watchdog
 *
 * No-op if powerWatchdogInit() has not been called or the watchdog was not
 * compiled in. Safe to call from any task context; touches only the IWDG
 * key register.
 */
void powerWatchdogRefresh(void);

#endif // SONGBIRD_POWER_H
