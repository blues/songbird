/**
 * @file SongbirdLiveness.h
 * @brief Per-task heartbeats that gate the IWDG kick
 *
 * MainTask refreshes the watchdog only when every task has checked in
 * within WATCHDOG_LIVENESS_PERIOD_MS. A task blocked in a Notecard
 * transaction is kept fresh by the note-c delay hook, which beats the
 * current task every time the library polls. Long vTaskDelay calls are
 * sliced so a healthy wait still checks in.
 *
 * The aggregation itself does not touch the IWDG, so the native tests
 * run it directly.
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#ifndef SONGBIRD_LIVENESS_H
#define SONGBIRD_LIVENESS_H

#include <stdint.h>
#include <stdbool.h>

enum TaskLivenessId {
    LIVENESS_MAIN = 0,
    LIVENESS_SENSOR,
    LIVENESS_AUDIO,
    LIVENESS_COMMAND,
    LIVENESS_NOTECARD,
    LIVENESS_ENV,
    LIVENESS_COUNT
};

struct TaskLivenessState {
    uint32_t lastBeatMs[LIVENESS_COUNT];
    bool seen[LIVENESS_COUNT];
};

void taskLivenessStateReset(TaskLivenessState* state);
void taskLivenessStateBeat(TaskLivenessState* state, TaskLivenessId id, uint32_t nowMs);

// True only when every task has beaten at least once and none of those
// beats is older than periodMs. Age is an unsigned difference, so a
// millis() wrap does not look stale.
bool taskLivenessStateFresh(const TaskLivenessState* state, uint32_t nowMs, uint32_t periodMs);

// Firmware singleton. Handles are the FreeRTOS task handles, stored as
// void* so this file does not include the RTOS headers.
void taskLivenessReset(void);
void taskLivenessBind(TaskLivenessId id, void* handle);
void taskLivenessBeatHandle(void* handle, uint32_t nowMs);
bool taskLivenessAllFresh(uint32_t nowMs, uint32_t periodMs);

#endif // SONGBIRD_LIVENESS_H
