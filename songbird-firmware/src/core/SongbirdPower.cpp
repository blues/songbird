/**
 * @file SongbirdPower.cpp
 * @brief Power monitoring implementation for Songbird
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#include "SongbirdPower.h"
#include "SongbirdState.h"
#include "SongbirdWatchdogBudget.h"

#include <Arduino.h>   // pulls in the HAL for the selected MCU family (L4 or U5)

// =============================================================================
// Module State
// =============================================================================

static BootCause s_bootCause = BOOT_CAUSE_UNKNOWN;

// Boot-loop counter backed purely by SRAM (not Notecard payload).
//
// The STM32L433 retains SRAM across BOR resets as long as VDD stays above
// the SRAM retention floor (~1.7V). This means the counter survives the rapid
// power-cycle of a boot-loop without requiring I2C to the Notecard, which may
// be unreliable at critically low voltage.
//
// A magic-value guard distinguishes "counter was initialised this power cycle"
// from stale SRAM on the very first cold boot after a true power-off.
//
// If the device does fully discharge and lose SRAM, the counter resets to 0 —
// that's correct behaviour because a full discharge means the boot-loop
// condition has naturally cleared.
#define BOOT_LOOP_SRAM_MAGIC  0xB007U
static uint16_t s_bootLoopMagic    = 0;
static uint8_t  s_sramBrownoutCount = 0;

// =============================================================================
// PVD Shutdown Flag (set from ISR, consumed by MainTask)
// =============================================================================

// Declared extern in SongbirdSync.h — defined here as the owning translation unit.
// Must be volatile so the compiler does not optimize away reads in the task loop.
volatile bool g_pvdShutdownRequested = false;

// =============================================================================
// Independent Watchdog (IWDG) State
// =============================================================================

// Cygnet and Rev A. Guarded by s_watchdogStarted so powerWatchdogRefresh()
// is a safe no-op before powerWatchdogInit() runs. Rev A Stop 2 leaves the
// counter running (factory IWDG_STOP); see powerWatchdogInit.
#if defined(SONGBIRD_IWDG)
static IWDG_HandleTypeDef s_iwdg;
static bool s_watchdogStarted = false;
#endif

// =============================================================================
// Initialization
// =============================================================================

void powerInit(void) {
    // -------------------------------------------------------------------------
    // 1. Read and record boot cause from RCC->CSR before clearing flags
    // -------------------------------------------------------------------------
    uint32_t csr = RCC->CSR;

    if (csr & RCC_CSR_BORRSTF) {
        s_bootCause = BOOT_CAUSE_BROWNOUT;
    } else if (csr & RCC_CSR_IWDGRSTF) {
        s_bootCause = BOOT_CAUSE_WATCHDOG;
    } else if (csr & (RCC_CSR_PINRSTF | RCC_CSR_SFTRSTF)) {
        s_bootCause = BOOT_CAUSE_NORMAL;
    } else {
        s_bootCause = BOOT_CAUSE_UNKNOWN;
    }

    // Clear all reset flags
    RCC->CSR |= RCC_CSR_RMVF;

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[Power] Boot cause: ");
    DEBUG_SERIAL.println(powerGetBootCauseString());
    #endif

    // -------------------------------------------------------------------------
    // 2. Configure and enable PVD (~2.9V falling-edge interrupt)
    // -------------------------------------------------------------------------
    // Enable PWR clock (required before accessing PWR registers)
    __HAL_RCC_PWR_CLK_ENABLE();

    PWR_PVDTypeDef pvdConfig;
    pvdConfig.PVDLevel = PVD_SHUTDOWN_LEVEL;            // ~2.9V
    pvdConfig.Mode    = PWR_PVD_MODE_IT_FALLING;        // Interrupt on falling edge only

    HAL_PWR_ConfigPVD(&pvdConfig);

    // Configure NVIC for PVD/PVM interrupt
    HAL_NVIC_SetPriority(PVD_PVM_IRQn, 0, 0);   // Highest priority
    HAL_NVIC_EnableIRQ(PVD_PVM_IRQn);

    HAL_PWR_EnablePVD();

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[Power] PVD enabled at ~2.9V (PWR_PVDLEVEL_6)");
    #endif
}

// =============================================================================
// Boot Cause Accessors
// =============================================================================

BootCause powerGetBootCause(void) {
    return s_bootCause;
}

const char* powerGetBootCauseString(void) {
    switch (s_bootCause) {
        case BOOT_CAUSE_BROWNOUT: return "brownout";
        case BOOT_CAUSE_WATCHDOG: return "watchdog";
        case BOOT_CAUSE_NORMAL:   return "normal";
        default:                  return "unknown";
    }
}

bool powerWasBrownoutReset(void) {
    return s_bootCause == BOOT_CAUSE_BROWNOUT;
}

// =============================================================================
// Boot-Loop Detection
// =============================================================================

bool powerCheckAndHandleBootLoop(void) {
    if (!powerWasBrownoutReset()) {
        // Not a brownout boot — reset both the SRAM counter and the Notecard
        // backed counter (best-effort; Notecard may not be available yet).
        s_bootLoopMagic     = BOOT_LOOP_SRAM_MAGIC;
        s_sramBrownoutCount = 0;
        stateResetConsecutiveBrownouts();
        return false;
    }

    // Brownout boot detected.
    //
    // Primary counter: SRAM (reliable at low voltage, no I2C required).
    // Secondary counter: Notecard state (best-effort, used for cloud visibility).
    //
    // Initialise SRAM counter on first use (cold boot from power-off).
    if (s_bootLoopMagic != BOOT_LOOP_SRAM_MAGIC) {
        s_bootLoopMagic     = BOOT_LOOP_SRAM_MAGIC;
        s_sramBrownoutCount = 0;
    }

    if (s_sramBrownoutCount < 255) {
        s_sramBrownoutCount++;
    }

    // Mirror into state (best-effort — may fail if Notecard I2C unreliable).
    stateIncrementConsecutiveBrownouts();

    uint8_t count = s_sramBrownoutCount;  // Use SRAM as authoritative count

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[Power] Consecutive brownout boots (SRAM): ");
    DEBUG_SERIAL.println(count);
    #endif

    if (count < BOOT_LOOP_MAX_COUNT) {
        // Not yet at threshold — allow normal boot
        return false;
    }

    // Boot-loop threshold reached — enter low-power hold.
    DEBUG_SERIAL.print("[Power] Boot-loop detected (");
    DEBUG_SERIAL.print(count);
    DEBUG_SERIAL.print(" consecutive brownouts). Holding ");
    DEBUG_SERIAL.print(BOOT_LOOP_HOLD_SEC);
    DEBUG_SERIAL.println("s to allow battery recovery...");

    // Reset both counters so the next boot after the hold starts fresh.
    s_sramBrownoutCount = 0;
    stateResetConsecutiveBrownouts();

    // Hold in a simple delay loop. The STM32 HAL delay is sufficient here
    // because FreeRTOS hasn't started yet. LED blinks to indicate hold state.
    uint32_t holdMs = (uint32_t)BOOT_LOOP_HOLD_SEC * 1000UL;
    uint32_t start  = millis();
    bool ledState   = false;

    while (millis() - start < holdMs) {
        // Blink built-in LED slowly to indicate hold
        ledState = !ledState;
        digitalWrite(LED_PIN, ledState ? LED_ON_LEVEL : LED_OFF_LEVEL);
        delay(500);
    }

    digitalWrite(LED_PIN, LED_OFF_LEVEL);

    DEBUG_SERIAL.println("[Power] Boot-loop hold complete. Resuming boot.");
    return true;
}

// =============================================================================
// Independent Watchdog (IWDG)
// =============================================================================

#if defined(SONGBIRD_IWDG)

void powerWatchdogInit(void) {
    // Nominal programming assumes a 32 kHz LSI. The STM32L433 datasheet
    // rates that oscillator at ±5%, so the fast end expires sooner. The
    // reload itself is unchanged: one Notecard segment still fits under
    // that shorter window (see SongbirdWatchdogBudget.h).
    // Rev A (STM32U5): factory FLASH_OPTR IWDG_STOP = 1 means the counter
    // keeps running in Stop 2. That is the behavior we want. Do not program
    // the option byte. If a board has it cleared, the counter would freeze
    // for every Stop 2 slice and a hung idle would not reset, so do not arm.
    #if defined(SONGBIRD_REVA) && defined(FLASH_OPTR_IWDG_STOP)
    if ((FLASH->OPTR & FLASH_OPTR_IWDG_STOP) == 0U) {
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Power] FLASH_OPTR IWDG_STOP is clear; IWDG not armed");
        #endif
        return;
    }
    #ifdef DEBUG_MODE
    DEBUG_SERIAL.println("[Power] FLASH_OPTR IWDG_STOP=1 (runs in Stop)");
    #endif
    #endif

    uint32_t reload = iwdgReloadForTimeoutMs(WATCHDOG_TIMEOUT_MS);

    s_iwdg.Instance       = IWDG;
    s_iwdg.Init.Prescaler = IWDG_PRESCALER_256;
    s_iwdg.Init.Reload    = reload;
    s_iwdg.Init.Window    = IWDG_WINDOW_DISABLE;   // No lower window — refresh any time
    // STM32U5 adds an early-wakeup field the L4 init struct does not have.
    // 0 disables it. Leaving it unset would still be 0, but the U5 assert
    // in HAL_IWDG_Init checks the value explicitly.
    #if defined(IWDG_EWI_DISABLE)
    s_iwdg.Init.EWI       = IWDG_EWI_DISABLE;
    #endif

    if (HAL_IWDG_Init(&s_iwdg) != HAL_OK) {
        // If the watchdog can't start, continue without it rather than hang —
        // the device is still functional, just without hang-recovery.
        #ifdef DEBUG_MODE
        DEBUG_SERIAL.println("[Power] WARNING: IWDG init failed");
        #endif
        return;
    }

    s_watchdogStarted = true;

    #ifdef DEBUG_MODE
    DEBUG_SERIAL.print("[Power] IWDG started (~");
    DEBUG_SERIAL.print(WATCHDOG_TIMEOUT_MS / 1000);
    DEBUG_SERIAL.println("s timeout)");
    #endif
}

void powerWatchdogRefresh(void) {
    if (!s_watchdogStarted) {
        return;
    }
    HAL_IWDG_Refresh(&s_iwdg);
}

#else

void powerWatchdogInit(void) {}

void powerWatchdogRefresh(void) {}

#endif

// =============================================================================
// PVD Interrupt Handler
// =============================================================================

/**
 * @brief PVD/PVM interrupt handler
 *
 * Called by the NVIC when VDD crosses the PVD threshold (falling edge = low).
 * MUST NOT perform any blocking operations — only set a flag for task context.
 */
extern "C" void PVD_PVM_IRQHandler(void) {
    HAL_PWR_PVD_PVM_IRQHandler();
}

/**
 * @brief PVD callback — called from HAL_PWR_PVD_IRQHandler()
 *
 * Override the weak HAL default. Sets the global shutdown flag.
 */
extern "C" void HAL_PWR_PVDCallback(void) {
    g_pvdShutdownRequested = true;
}

bool powerIsVddBelowPvd(void) {
    // PVDO is 1 when VDD is below the selected PVD level (~2.9 V).
    #if defined(PWR_SVMSR_PVDO)
    // STM32U5 (Rev A): the flag lives in the supply voltage monitoring
    // status register.
    return (PWR->SVMSR & PWR_SVMSR_PVDO) != 0U;
    #else
    // STM32L4 (Cygnet): PWR_SR2.
    return (PWR->SR2 & PWR_SR2_PVDO) != 0U;
    #endif
}
