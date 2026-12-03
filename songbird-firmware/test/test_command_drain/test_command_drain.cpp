/**
 * @file test_command_drain.cpp
 * @brief Native tests for commandsDrain() (M7)
 *
 * The production drain loop lives in SongbirdCommandDrain.cpp. These tests
 * drive it with a mock queue: stop on empty, stop at the cap, execute in
 * order, return the count, and invoke the per-iteration hook before each get.
 */

#include <unity.h>
#include "native_stubs.h"
#include "SongbirdConfig.h"
#include "SongbirdCommandDrain.h"
#include "SongbirdCommandDrain.cpp"

static Command s_queue[COMMAND_DRAIN_MAX_PER_POLL + 8];
static int s_queued;
static int s_next;
static int s_getCalls;
static int s_hookCalls;
static int s_execCalls;
static CommandType s_execTypes[COMMAND_DRAIN_MAX_PER_POLL + 8];
static char s_execIds[COMMAND_DRAIN_MAX_PER_POLL + 8][32];
static char s_trace[64];
static int s_traceLen;

static void trace(char mark) {
    if (s_traceLen < (int)sizeof(s_trace) - 1) {
        s_trace[s_traceLen++] = mark;
        s_trace[s_traceLen] = '\0';
    }
}

static void enqueue(CommandType type, const char* id) {
    Command* cmd = &s_queue[s_queued++];
    memset(cmd, 0, sizeof(*cmd));
    cmd->type = type;
    if (id != NULL) {
        strncpy(cmd->commandId, id, sizeof(cmd->commandId) - 1);
    }
}

static void onIteration(void* ctx) {
    (void)ctx;
    s_hookCalls++;
    trace('H');
}

static bool mockGet(Command* cmd, void* ctx) {
    (void)ctx;
    s_getCalls++;
    trace('G');
    if (s_next >= s_queued) {
        return false;
    }
    *cmd = s_queue[s_next++];
    return true;
}

static void mockExec(const Command* cmd, void* ctx) {
    (void)ctx;
    trace('E');
    if (s_execCalls < (int)(sizeof(s_execTypes) / sizeof(s_execTypes[0]))) {
        s_execTypes[s_execCalls] = cmd->type;
        strncpy(s_execIds[s_execCalls], cmd->commandId, sizeof(s_execIds[0]) - 1);
    }
    s_execCalls++;
}

static uint8_t drain(uint8_t max) {
    return commandsDrain(mockGet, mockExec, onIteration, NULL, max);
}

void setUp(void) {
    memset(s_queue, 0, sizeof(s_queue));
    memset(s_execTypes, 0, sizeof(s_execTypes));
    memset(s_execIds, 0, sizeof(s_execIds));
    s_queued = 0;
    s_next = 0;
    s_getCalls = 0;
    s_hookCalls = 0;
    s_execCalls = 0;
    s_traceLen = 0;
    s_trace[0] = '\0';
}

void tearDown(void) {}

// An empty queue processes nothing. The hook still runs once, before the
// probe that finds the queue empty.
void test_drain_empty_queue_processes_none(void) {
    uint8_t processed = drain(COMMAND_DRAIN_MAX_PER_POLL);
    TEST_ASSERT_EQUAL_UINT8(0, processed);
    TEST_ASSERT_EQUAL_INT(0, s_execCalls);
    TEST_ASSERT_EQUAL_INT(1, s_getCalls);
    TEST_ASSERT_EQUAL_INT(1, s_hookCalls);
    TEST_ASSERT_EQUAL_STRING("HG", s_trace);
}

// A backlog smaller than the budget drains fully, in order, then stops
// on the empty probe. Hook, get, exec on every success; hook, get on the stop.
void test_drain_backlog_below_budget_drains_in_order(void) {
    enqueue(CMD_PING, "one");
    enqueue(CMD_LOCATE, "two");
    enqueue(CMD_UNLOCK, "three");

    uint8_t processed = drain(COMMAND_DRAIN_MAX_PER_POLL);

    TEST_ASSERT_EQUAL_UINT8(3, processed);
    TEST_ASSERT_EQUAL_INT(3, s_execCalls);
    TEST_ASSERT_EQUAL_INT(4, s_getCalls);
    TEST_ASSERT_EQUAL_INT(4, s_hookCalls);
    TEST_ASSERT_EQUAL(CMD_PING, s_execTypes[0]);
    TEST_ASSERT_EQUAL(CMD_LOCATE, s_execTypes[1]);
    TEST_ASSERT_EQUAL(CMD_UNLOCK, s_execTypes[2]);
    TEST_ASSERT_EQUAL_STRING("one", s_execIds[0]);
    TEST_ASSERT_EQUAL_STRING("two", s_execIds[1]);
    TEST_ASSERT_EQUAL_STRING("three", s_execIds[2]);
    TEST_ASSERT_EQUAL_STRING("HGEHGEHGEHG", s_trace);
}

// A backlog larger than the budget is capped. No empty probe past the cap,
// and the hook fires once per iteration that did run.
void test_drain_respects_max_per_poll_cap(void) {
    for (int i = 0; i < COMMAND_DRAIN_MAX_PER_POLL + 5; i++) {
        enqueue(CMD_PING, "x");
    }

    uint8_t processed = drain(COMMAND_DRAIN_MAX_PER_POLL);

    TEST_ASSERT_EQUAL_UINT8(COMMAND_DRAIN_MAX_PER_POLL, processed);
    TEST_ASSERT_EQUAL_INT(COMMAND_DRAIN_MAX_PER_POLL, s_execCalls);
    TEST_ASSERT_EQUAL_INT(COMMAND_DRAIN_MAX_PER_POLL, s_getCalls);
    TEST_ASSERT_EQUAL_INT(COMMAND_DRAIN_MAX_PER_POLL, s_hookCalls);
    TEST_ASSERT_EQUAL_INT(5, s_queued - s_next);
    TEST_ASSERT_EQUAL_STRING("HGEHGEHGEHGEHGEHGEHGEHGE", s_trace);
}

// A backlog exactly equal to the budget drains fully without an extra probe.
void test_drain_backlog_equals_budget(void) {
    for (int i = 0; i < COMMAND_DRAIN_MAX_PER_POLL; i++) {
        enqueue(CMD_LOCATE, "y");
    }

    uint8_t processed = drain(COMMAND_DRAIN_MAX_PER_POLL);

    TEST_ASSERT_EQUAL_UINT8(COMMAND_DRAIN_MAX_PER_POLL, processed);
    TEST_ASSERT_EQUAL_INT(0, s_queued - s_next);
    TEST_ASSERT_EQUAL_INT(COMMAND_DRAIN_MAX_PER_POLL, s_getCalls);
    TEST_ASSERT_EQUAL_INT(COMMAND_DRAIN_MAX_PER_POLL, s_hookCalls);
}

// The hook is per iteration, including when the caller passes a smaller max.
void test_drain_hook_called_once_per_iteration(void) {
    enqueue(CMD_PING, "a");
    enqueue(CMD_PING, "b");
    enqueue(CMD_PING, "c");

    uint8_t processed = drain(2);

    TEST_ASSERT_EQUAL_UINT8(2, processed);
    TEST_ASSERT_EQUAL_INT(2, s_hookCalls);
    TEST_ASSERT_EQUAL_INT(2, s_getCalls);
    TEST_ASSERT_EQUAL_INT(2, s_execCalls);
    TEST_ASSERT_EQUAL_STRING("HGEHGE", s_trace);
    TEST_ASSERT_EQUAL_INT(1, s_queued - s_next);
}

// The configured budget stays the M7 cap.
void test_drain_budget_constant_is_eight(void) {
    TEST_ASSERT_EQUAL_INT(8, COMMAND_DRAIN_MAX_PER_POLL);
}

int main(int argc, char** argv) {
    (void)argc;
    (void)argv;
    UNITY_BEGIN();
    RUN_TEST(test_drain_empty_queue_processes_none);
    RUN_TEST(test_drain_backlog_below_budget_drains_in_order);
    RUN_TEST(test_drain_respects_max_per_poll_cap);
    RUN_TEST(test_drain_backlog_equals_budget);
    RUN_TEST(test_drain_hook_called_once_per_iteration);
    RUN_TEST(test_drain_budget_constant_is_eight);
    return UNITY_END();
}
