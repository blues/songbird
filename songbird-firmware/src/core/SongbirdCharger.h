/**
 * @file SongbirdCharger.h
 * @brief BQ25628E charger status for the Songbird Rev A carrier
 *
 * Rev A charges from USB through a BQ25628E (U2, I2C 0x6A) with an NVDC power
 * path. This module reads the charger's own view of the power path: whether
 * VBUS is present, the charge state, faults, and the cell voltage.
 *
 * The Notecard can also tell USB from battery, because its VUSB pin is wired
 * to VBUS (field data from songbird-20 shows its USB power events tracking
 * the cable). What it cannot do is measure the cell while USB is present:
 * its supply is the charger's system rail, held 50 mV above the battery.
 *
 * It is a status reader. Charging is enabled in hardware (R23 holds CE low)
 * and every charge parameter stays at the value the charger's pins and reset
 * defaults give it. The only register written is ADC control, to request a
 * single battery-voltage conversion. On Rev A that conversion is the second
 * pack-voltage sample for low-battery decisions (SongbirdVoltage.h), in the
 * place the Mojo holds on the Cygnet build.
 *
 * All functions that touch the bus must be called with the I2C mutex held
 * once the scheduler is running.
 *
 * Register numbers and bit positions are from TI SLUSFA4C (BQ25628E),
 * sections 8.6.2.17 to 8.6.2.19, 8.6.2.26, 8.6.2.32 and 8.6.2.34.
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#ifndef SONGBIRD_CHARGER_H
#define SONGBIRD_CHARGER_H

#include <Arduino.h>
#include "SongbirdConfig.h"

#ifdef SONGBIRD_REVA

// CHG_STAT field of REG0x1E, bits 4:3
typedef enum {
    CHARGE_STATE_NONE   = 0,    // Not charging, or charge terminated
    CHARGE_STATE_CC     = 1,    // Trickle, pre-charge or fast charge
    CHARGE_STATE_CV     = 2,    // Taper charge
    CHARGE_STATE_TOPOFF = 3     // Top-off timer running
} ChargeState;

typedef struct {
    bool        vbusPresent;    // REG0x1E VBUS_STAT != 0: powered from USB
    ChargeState chargeState;    // REG0x1E CHG_STAT
    uint8_t     status0;        // REG0x1D raw (regulation loops, timers)
    uint8_t     fault;          // REG0x1F raw; bits 7,6,5,3 are faults
    uint8_t     tsZone;         // REG0x1F TS_STAT, bits 2:0
    bool        statPinLow;     // CHG_STAT pin (PB8): low while charging
} ChargerStatus;

// Bits of ChargerStatus.fault that mean something is wrong (TS_STAT excluded)
#define CHARGER_FAULT_MASK      0xE8

/**
 * @brief Confirm the charger answers and is the expected part
 * @return true if REG0x38 reports a BQ25628E
 */
bool chargerInit(void);

/**
 * @brief Read the three status registers and the STAT pin
 * @return true if the bus read succeeded
 */
bool chargerRead(ChargerStatus* status);

/**
 * @brief Battery voltage at the charger's BAT pin, from a one-shot ADC run
 *
 * Unlike card.voltage this is the cell itself, including while USB is
 * supplying the system rail. Blocks for the conversion, up to 150 ms.
 *
 * A non-zero result is always from a conversion that ran and completed
 * during this call. The charger will not run its ADC on battery alone below
 * 3.2 V, and the result is then 0, never the previous reading. Reading the
 * voltage clears the charger's latched event flags (REG0x20).
 *
 * @return millivolts, or 0 if no conversion completed
 */
uint16_t chargerReadBatteryMv(void);

/**
 * @brief Inhibit or allow charging through the CE pin (PA15)
 *
 * Nothing calls this yet. It is the hook for design-spec P0-21, a firmware
 * temperature limit on charging, which needs a decision on thresholds first.
 */
void chargerSetInhibit(bool inhibit);

const char* chargerStateName(ChargeState state);

#endif // SONGBIRD_REVA
#endif // SONGBIRD_CHARGER_H
