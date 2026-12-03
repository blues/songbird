/**
 * @file SongbirdLiveness.cpp
 * @brief Per-task heartbeat aggregation
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#include "SongbirdLiveness.h"

void taskLivenessStateReset(TaskLivenessState* state) {
    if (state == 0) {
        return;
    }
    for (int i = 0; i < LIVENESS_COUNT; i++) {
        state->lastBeatMs[i] = 0;
        state->seen[i] = false;
    }
}

void taskLivenessStateBeat(TaskLivenessState* state, TaskLivenessId id, uint32_t nowMs) {
    if (state == 0 || id >= LIVENESS_COUNT) {
        return;
    }
    state->lastBeatMs[id] = nowMs;
    state->seen[id] = true;
}

bool taskLivenessStateFresh(const TaskLivenessState* state, uint32_t nowMs, uint32_t periodMs) {
    if (state == 0) {
        return false;
    }
    for (int i = 0; i < LIVENESS_COUNT; i++) {
        if (!state->seen[i]) {
            return false;
        }
        if ((nowMs - state->lastBeatMs[i]) > periodMs) {
            return false;
        }
    }
    return true;
}

static TaskLivenessState s_liveness;
static void* s_handles[LIVENESS_COUNT];

void taskLivenessReset(void) {
    taskLivenessStateReset(&s_liveness);
    for (int i = 0; i < LIVENESS_COUNT; i++) {
        s_handles[i] = 0;
    }
}

void taskLivenessBind(TaskLivenessId id, void* handle) {
    if (id >= LIVENESS_COUNT) {
        return;
    }
    s_handles[id] = handle;
}

void taskLivenessBeatHandle(void* handle, uint32_t nowMs) {
    if (handle == 0) {
        return;
    }
    for (int i = 0; i < LIVENESS_COUNT; i++) {
        if (s_handles[i] == handle) {
            taskLivenessStateBeat(&s_liveness, (TaskLivenessId)i, nowMs);
            return;
        }
    }
}

bool taskLivenessAllFresh(uint32_t nowMs, uint32_t periodMs) {
    return taskLivenessStateFresh(&s_liveness, nowMs, periodMs);
}
