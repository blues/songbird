/**
 * @file SongbirdCommandDrain.h
 * @brief Bounded command.qi drain loop (no FreeRTOS, no I2C)
 *
 * Split out of CommandTask so host tests compile the same loop the
 * firmware runs. The callbacks supply the mutex, the Notecard read,
 * command execution, and the per-iteration heartbeat.
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#ifndef SONGBIRD_COMMAND_DRAIN_H
#define SONGBIRD_COMMAND_DRAIN_H

#include <stdint.h>
#include "SongbirdConfig.h"

/**
 * @brief Drain up to max commands
 *
 * Each iteration calls onIteration (when non-NULL) before get, so a
 * blocking get cannot run ahead of the task-liveness heartbeat. Stops
 * when get returns false or max commands have been executed. exec sees
 * the Command only for the duration of the call.
 *
 * @param get Returns false when the queue is empty (or the caller gives up)
 * @param exec Runs one command; may be NULL
 * @param onIteration Hook at the top of every iteration; may be NULL
 * @param ctx Passed through to every callback
 * @param max Maximum commands to execute this call
 * @return Number of commands executed
 */
uint8_t commandsDrain(bool (*get)(Command* cmd, void* ctx),
                      void (*exec)(const Command* cmd, void* ctx),
                      void (*onIteration)(void* ctx),
                      void* ctx,
                      uint8_t max);

#endif // SONGBIRD_COMMAND_DRAIN_H
