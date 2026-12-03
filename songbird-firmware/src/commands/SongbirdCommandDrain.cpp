/**
 * @file SongbirdCommandDrain.cpp
 * @brief Bounded command.qi drain loop
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#include "SongbirdCommandDrain.h"

#include <string.h>

uint8_t commandsDrain(bool (*get)(Command* cmd, void* ctx),
                      void (*exec)(const Command* cmd, void* ctx),
                      void (*onIteration)(void* ctx),
                      void* ctx,
                      uint8_t max) {
    uint8_t executed = 0;

    for (uint8_t i = 0; i < max; i++) {
        // Before get(). CommandTask's get may block on the I2C mutex for
        // up to I2C_MUTEX_TIMEOUT_MS, and this loop runs up to
        // COMMAND_DRAIN_MAX_PER_POLL times. The heartbeat has to land
        // first or the 15s liveness gate that guards IWDG kicks goes stale.
        if (onIteration != NULL) {
            onIteration(ctx);
        }

        Command cmd;
        memset(&cmd, 0, sizeof(cmd));
        if (get == NULL || !get(&cmd, ctx)) {
            break;
        }

        if (exec != NULL) {
            exec(&cmd, ctx);
        }
        executed++;
    }

    return executed;
}
