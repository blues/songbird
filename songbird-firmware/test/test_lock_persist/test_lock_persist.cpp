/**
 * @file test_lock_persist.cpp
 * @brief Host tests for the production lock-record codec
 *
 * Compiles SongbirdLockPersist.cpp directly. The cases below call that
 * encode, decode, and staleness code, not a copy of it.
 */

#include <unity.h>
#include "native_stubs.h"
#include "SongbirdLockPersist.cpp"

static LockPersistRecord sampleRecord(void) {
    LockPersistRecord rec;
    memset(&rec, 0, sizeof(rec));
    rec.magic = LOCK_PERSIST_MAGIC;
    rec.version = LOCK_PERSIST_VERSION;
    rec.mode = MODE_TRANSIT;
    rec.transitLocked = 1;
    rec.demoLocked = 0;
    rec.preTransitMode = MODE_STORAGE;
    rec.preDemoMode = MODE_SLEEP;
    rec.savedAtEpoch = 1700000000ul;
    return rec;
}

void setUp(void) {}
void tearDown(void) {}

void test_round_trip(void) {
    LockPersistRecord rec = sampleRecord();
    uint8_t buf[sizeof(LockPersistRecord) + 4];
    memset(buf, 0xA5, sizeof(buf));

    size_t n = lockPersistEncode(buf, sizeof(buf), &rec);
    TEST_ASSERT_EQUAL_UINT32(sizeof(LockPersistRecord), n);
    // Encode writes one record and does not run into the caller's tail.
    TEST_ASSERT_EQUAL_UINT8(0xA5, buf[sizeof(LockPersistRecord)]);

    LockPersistRecord out;
    memset(&out, 0xFF, sizeof(out));
    // Longer than a record: decode copies one record and ignores the tail.
    TEST_ASSERT_TRUE(lockPersistDecode(buf, sizeof(buf), &out));
    TEST_ASSERT_EQUAL_UINT32(LOCK_PERSIST_MAGIC, out.magic);
    TEST_ASSERT_EQUAL_UINT8(LOCK_PERSIST_VERSION, out.version);
    TEST_ASSERT_EQUAL_UINT8(MODE_TRANSIT, out.mode);
    TEST_ASSERT_EQUAL_UINT8(1, out.transitLocked);
    TEST_ASSERT_EQUAL_UINT8(0, out.demoLocked);
    TEST_ASSERT_EQUAL_UINT8(MODE_STORAGE, out.preTransitMode);
    TEST_ASSERT_EQUAL_UINT8(MODE_SLEEP, out.preDemoMode);
    TEST_ASSERT_EQUAL_UINT32(1700000000ul, out.savedAtEpoch);
    TEST_ASSERT_EQUAL_UINT8(0, out.pad0);
    TEST_ASSERT_EQUAL_UINT8(0, out.pad1);

    // The hex form the Notecard note carries is the same bytes.
    char hex[LOCK_PERSIST_HEX_CHARS + 1];
    TEST_ASSERT_EQUAL_UINT32(LOCK_PERSIST_HEX_CHARS,
                             lockPersistHexEncode(buf, n, hex, sizeof(hex)));
    uint8_t decoded[sizeof(LockPersistRecord)];
    TEST_ASSERT_EQUAL_UINT32(sizeof(LockPersistRecord),
                             lockPersistHexDecode(hex, decoded, sizeof(decoded)));
    TEST_ASSERT_EQUAL_MEMORY(buf, decoded, sizeof(LockPersistRecord));
}

void test_stale_payload_rejected(void) {
    LockPersistRecord rec = sampleRecord();
    uint8_t buf[sizeof(LockPersistRecord)];
    size_t n = lockPersistEncode(buf, sizeof(buf), &rec);
    LockPersistRecord out;
    TEST_ASSERT_TRUE(lockPersistDecode(buf, n, &out));

    const uint32_t week = 7UL * 24UL * 60UL * 60UL;
    TEST_ASSERT_EQUAL_UINT32(week, LOCK_PERSIST_MAX_AGE_SEC);

    // Equal to the max is not older than the max.
    TEST_ASSERT_FALSE(lockPersistIsStale(out.savedAtEpoch,
                                          out.savedAtEpoch + LOCK_PERSIST_MAX_AGE_SEC,
                                          LOCK_PERSIST_MAX_AGE_SEC));
    TEST_ASSERT_TRUE(lockPersistIsStale(out.savedAtEpoch,
                                         out.savedAtEpoch + LOCK_PERSIST_MAX_AGE_SEC + 1u,
                                         LOCK_PERSIST_MAX_AGE_SEC));

    // The limit is an argument, so a caller can tighten it without a new codec.
    TEST_ASSERT_FALSE(lockPersistIsStale(out.savedAtEpoch, out.savedAtEpoch + 10u, 10u));
    TEST_ASSERT_TRUE(lockPersistIsStale(out.savedAtEpoch, out.savedAtEpoch + 11u, 10u));

    // No stamp, or no card.time, cannot be shown to be fresh.
    TEST_ASSERT_TRUE(lockPersistIsStale(0, out.savedAtEpoch, LOCK_PERSIST_MAX_AGE_SEC));
    TEST_ASSERT_TRUE(lockPersistIsStale(out.savedAtEpoch, 0, LOCK_PERSIST_MAX_AGE_SEC));

    // A stamp ahead of the clock is not older than the max.
    TEST_ASSERT_FALSE(lockPersistIsStale(out.savedAtEpoch + 5u,
                                          out.savedAtEpoch,
                                          LOCK_PERSIST_MAX_AGE_SEC));
}

void test_wrong_magic_rejected(void) {
    LockPersistRecord rec = sampleRecord();
    uint8_t buf[sizeof(LockPersistRecord)];
    size_t n = lockPersistEncode(buf, sizeof(buf), &rec);
    buf[0] ^= 0xff;

    LockPersistRecord out;
    memset(&out, 0xFF, sizeof(out));
    TEST_ASSERT_FALSE(lockPersistDecode(buf, n, &out));
    TEST_ASSERT_EQUAL_UINT32(0xFFFFFFFFu, out.magic);
}

void test_wrong_version_rejected(void) {
    LockPersistRecord rec = sampleRecord();
    uint8_t buf[sizeof(LockPersistRecord)];
    size_t n = lockPersistEncode(buf, sizeof(buf), &rec);
    buf[offsetof(LockPersistRecord, version)] = (uint8_t)(LOCK_PERSIST_VERSION + 1u);

    LockPersistRecord out;
    memset(&out, 0xFF, sizeof(out));
    TEST_ASSERT_FALSE(lockPersistDecode(buf, n, &out));
    TEST_ASSERT_EQUAL_UINT8(0xFF, out.version);
}

void test_truncated_payload_rejected(void) {
    LockPersistRecord rec = sampleRecord();
    uint8_t buf[sizeof(LockPersistRecord)];
    memset(buf, 0x5A, sizeof(buf));
    size_t n = lockPersistEncode(buf, sizeof(buf), &rec);
    TEST_ASSERT_EQUAL_UINT32(sizeof(LockPersistRecord), n);

    LockPersistRecord out;
    memset(&out, 0xFF, sizeof(out));
    TEST_ASSERT_FALSE(lockPersistDecode(buf, n - 1, &out));
    TEST_ASSERT_FALSE(lockPersistDecode(buf, 0, &out));
    TEST_ASSERT_FALSE(lockPersistDecode(NULL, n, &out));
    // Rejected copies do not write a partial record over the destination.
    TEST_ASSERT_EQUAL_UINT32(0xFFFFFFFFu, out.magic);

    uint8_t small[sizeof(LockPersistRecord) - 1];
    memset(small, 0x5A, sizeof(small));
    TEST_ASSERT_EQUAL_UINT32(0, lockPersistEncode(small, sizeof(small), &rec));
    TEST_ASSERT_EQUAL_UINT8(0x5A, small[0]);

    // A short hex payload decodes to fewer bytes than a record, which
    // lockPersistDecode rejects as truncated.
    char hex[LOCK_PERSIST_HEX_CHARS + 1];
    TEST_ASSERT_TRUE(lockPersistHexEncode(buf, n, hex, sizeof(hex)) > 4u);
    hex[4] = '\0';
    uint8_t shortBytes[sizeof(LockPersistRecord)];
    size_t shortLen = lockPersistHexDecode(hex, shortBytes, sizeof(shortBytes));
    TEST_ASSERT_EQUAL_UINT32(2, shortLen);
    TEST_ASSERT_FALSE(lockPersistDecode(shortBytes, shortLen, &out));
}

void test_cleared_lock_not_restored(void) {
    LockPersistRecord locked = sampleRecord();
    locked.transitLocked = 1;
    locked.demoLocked = 1;
    locked.mode = MODE_TRANSIT;
    locked.preTransitMode = MODE_DEMO;
    locked.preDemoMode = MODE_STORAGE;

    uint8_t buf[sizeof(LockPersistRecord)];
    TEST_ASSERT_EQUAL_UINT32(sizeof(buf), lockPersistEncode(buf, sizeof(buf), &locked));

    // Clearing the lock overwrites the stored bytes. A later restore reads
    // that overwrite, not the lock that used to be there.
    LockPersistRecord cleared = locked;
    cleared.transitLocked = 0;
    cleared.demoLocked = 0;
    cleared.mode = MODE_DEMO;
    TEST_ASSERT_EQUAL_UINT32(sizeof(buf), lockPersistEncode(buf, sizeof(buf), &cleared));

    LockPersistRecord out;
    memset(&out, 0xFF, sizeof(out));
    TEST_ASSERT_TRUE(lockPersistDecode(buf, sizeof(buf), &out));
    TEST_ASSERT_FALSE(lockPersistIsStale(out.savedAtEpoch,
                                          out.savedAtEpoch + 60u,
                                          LOCK_PERSIST_MAX_AGE_SEC));
    TEST_ASSERT_EQUAL_UINT8(0, out.transitLocked);
    TEST_ASSERT_EQUAL_UINT8(0, out.demoLocked);
    TEST_ASSERT_EQUAL_UINT8(MODE_DEMO, out.mode);
    // The mode to return to is still in the record, but the lock flags are not.
    TEST_ASSERT_EQUAL_UINT8(MODE_DEMO, out.preTransitMode);
    TEST_ASSERT_EQUAL_UINT8(MODE_STORAGE, out.preDemoMode);
}

static LockRestoreAction decide(const uint8_t* payload, size_t len,
                                uint32_t nowEpoch, LockPersistRecord* out) {
    return lockPersistDecideRestore(false, true, payload, len, nowEpoch,
                                    LOCK_PERSIST_MAX_AGE_SEC,
                                    LOCK_PERSIST_MAX_FUTURE_SEC, out);
}

void test_env_fetch_keeps_locked_mode(void) {
    // Boot env fetch builds a config from envInitDefaults(), so the env
    // result is DEMO when the locked device ignores the env mode var.
    // The mode that is applied must stay the one in state.
    TEST_ASSERT_EQUAL_UINT8(MODE_TRANSIT,
                            lockPersistModeAfterEnv(MODE_TRANSIT, MODE_DEMO, true, false));
    TEST_ASSERT_EQUAL_UINT8(MODE_DEMO,
                            lockPersistModeAfterEnv(MODE_DEMO, MODE_STORAGE, false, true));
    TEST_ASSERT_EQUAL_UINT8(MODE_TRANSIT,
                            lockPersistModeAfterEnv(MODE_TRANSIT, MODE_DEMO, true, true));

    // Unlocked: the env result wins, including that DEMO default.
    TEST_ASSERT_EQUAL_UINT8(MODE_STORAGE,
                            lockPersistModeAfterEnv(MODE_TRANSIT, MODE_STORAGE, false, false));
    TEST_ASSERT_EQUAL_UINT8(MODE_DEMO,
                            lockPersistModeAfterEnv(MODE_TRANSIT, MODE_DEMO, false, false));
}

void test_restore_applies_fresh_lock(void) {
    LockPersistRecord rec = sampleRecord();
    rec.savedAtEpoch = 1700000000ul;
    uint8_t buf[sizeof(LockPersistRecord)];
    size_t n = lockPersistEncode(buf, sizeof(buf), &rec);

    LockPersistRecord out;
    memset(&out, 0, sizeof(out));
    TEST_ASSERT_EQUAL_INT(LOCK_RESTORE_APPLY,
                          decide(buf, n, rec.savedAtEpoch + 60u, &out));
    TEST_ASSERT_EQUAL_UINT8(1, out.transitLocked);
    TEST_ASSERT_EQUAL_UINT8(MODE_TRANSIT, out.mode);
    TEST_ASSERT_EQUAL_UINT8(MODE_STORAGE, out.preTransitMode);
}

void test_restore_stale_or_timeless_overwrites(void) {
    LockPersistRecord rec = sampleRecord();
    rec.savedAtEpoch = 1700000000ul;
    uint8_t buf[sizeof(LockPersistRecord)];
    size_t n = lockPersistEncode(buf, sizeof(buf), &rec);

    LockPersistRecord out;
    memset(&out, 0xA5, sizeof(out));
    uint32_t staleNow = rec.savedAtEpoch + LOCK_PERSIST_MAX_AGE_SEC + 1u;
    TEST_ASSERT_EQUAL_INT(LOCK_RESTORE_REJECT_OVERWRITE,
                          decide(buf, n, staleNow, &out));
    // Rejected copies do not apply the old lock.
    TEST_ASSERT_EQUAL_UINT8(0xA5, out.transitLocked);

    // card.time succeeded and reported 0. The record is locked, so it is
    // replaced. A failed card.time request is not this case.
    TEST_ASSERT_EQUAL_INT(LOCK_RESTORE_REJECT_OVERWRITE,
                          decide(buf, n, 0, &out));
}

void test_clock_read_failure_does_not_overwrite_lock(void) {
    LockPersistRecord rec = sampleRecord();
    uint8_t buf[sizeof(LockPersistRecord)];
    size_t n = lockPersistEncode(buf, sizeof(buf), &rec);

    LockPersistRecord out;
    memset(&out, 0xA5, sizeof(out));
    // ioError is what stateRestore passes when notecardGetEpoch() returns
    // false. nowEpoch 0 must not be treated as a successful zero clock.
    TEST_ASSERT_EQUAL_INT(LOCK_RESTORE_IO_ERROR,
                          lockPersistDecideRestore(true, true, buf, n, 0,
                                                   LOCK_PERSIST_MAX_AGE_SEC,
                                                   LOCK_PERSIST_MAX_FUTURE_SEC,
                                                   &out));
    TEST_ASSERT_EQUAL_UINT8(0xA5, out.transitLocked);
}

void test_cleared_record_kept_when_clock_is_zero(void) {
    LockPersistRecord rec = sampleRecord();
    rec.transitLocked = 0;
    rec.demoLocked = 0;
    rec.mode = MODE_DEMO;
    uint8_t buf[sizeof(LockPersistRecord)];
    size_t n = lockPersistEncode(buf, sizeof(buf), &rec);

    LockPersistRecord out;
    memset(&out, 0xA5, sizeof(out));
    TEST_ASSERT_EQUAL_INT(LOCK_RESTORE_REJECT_KEEP, decide(buf, n, 0, &out));
    TEST_ASSERT_EQUAL_UINT8(0xA5, out.mode);

    // A stale cleared record is also left in place.
    uint32_t staleNow = rec.savedAtEpoch + LOCK_PERSIST_MAX_AGE_SEC + 1u;
    TEST_ASSERT_EQUAL_INT(LOCK_RESTORE_REJECT_KEEP, decide(buf, n, staleNow, &out));
}

void test_restore_future_stamp_rejected(void) {
    LockPersistRecord rec = sampleRecord();
    rec.savedAtEpoch = 1700000000ul + LOCK_PERSIST_MAX_FUTURE_SEC;
    uint8_t buf[sizeof(LockPersistRecord)];
    size_t n = lockPersistEncode(buf, sizeof(buf), &rec);
    uint32_t now = 1700000000ul;

    // Exactly one day ahead is still accepted.
    TEST_ASSERT_FALSE(lockPersistIsFuture(rec.savedAtEpoch, now, LOCK_PERSIST_MAX_FUTURE_SEC));
    TEST_ASSERT_EQUAL_INT(LOCK_RESTORE_APPLY, decide(buf, n, now, NULL));

    rec.savedAtEpoch = now + LOCK_PERSIST_MAX_FUTURE_SEC + 1u;
    n = lockPersistEncode(buf, sizeof(buf), &rec);
    TEST_ASSERT_TRUE(lockPersistIsFuture(rec.savedAtEpoch, now, LOCK_PERSIST_MAX_FUTURE_SEC));
    TEST_ASSERT_EQUAL_INT(LOCK_RESTORE_REJECT_OVERWRITE, decide(buf, n, now, NULL));
}

void test_restore_io_error_and_missing_note(void) {
    LockPersistRecord out;
    TEST_ASSERT_EQUAL_INT(LOCK_RESTORE_IO_ERROR,
                          lockPersistDecideRestore(true, false, NULL, 0, 100u,
                                                   LOCK_PERSIST_MAX_AGE_SEC,
                                                   LOCK_PERSIST_MAX_FUTURE_SEC, &out));
    TEST_ASSERT_EQUAL_INT(LOCK_RESTORE_REJECT_KEEP,
                          lockPersistDecideRestore(false, false, NULL, 0, 100u,
                                                   LOCK_PERSIST_MAX_AGE_SEC,
                                                   LOCK_PERSIST_MAX_FUTURE_SEC, &out));

    LockPersistRecord rec = sampleRecord();
    uint8_t buf[sizeof(LockPersistRecord)];
    size_t n = lockPersistEncode(buf, sizeof(buf), &rec);
    buf[0] ^= 0xff;
    TEST_ASSERT_EQUAL_INT(LOCK_RESTORE_REJECT_KEEP,
                          decide(buf, n, rec.savedAtEpoch + 10u, &out));
}

void test_dirty_generation_tracks_changes(void) {
    LockPersistDirtyState state;
    lockPersistDirtyInit(&state);
    TEST_ASSERT_FALSE(state.dirty);

    lockPersistDirtyMark(&state);
    TEST_ASSERT_TRUE(state.dirty);
    uint32_t first = state.generation;

    lockPersistDirtyMark(&state);
    TEST_ASSERT_FALSE(lockPersistDirtyClear(&state, first));
    TEST_ASSERT_TRUE(state.dirty);

    TEST_ASSERT_TRUE(lockPersistDirtyClear(&state, state.generation));
    TEST_ASSERT_FALSE(state.dirty);
    TEST_ASSERT_FALSE(lockPersistDirtyClear(&state, state.generation));
}

void test_daily_refresh_while_lock_held(void) {
    uint32_t saved = 500000ul;
    uint32_t day = LOCK_PERSIST_REFRESH_SEC;
    TEST_ASSERT_EQUAL_UINT32(LOCK_PERSIST_DAY_SEC, day);

    TEST_ASSERT_FALSE(lockPersistRefreshDue(true, false, saved, saved + day - 1u, day));
    TEST_ASSERT_TRUE(lockPersistRefreshDue(true, false, saved, saved + day, day));
    TEST_ASSERT_TRUE(lockPersistRefreshDue(false, true, saved, saved + day + 10u, day));
    // No lock: do not keep rewriting a cleared record.
    TEST_ASSERT_FALSE(lockPersistRefreshDue(false, false, saved, saved + day + 10u, day));
    TEST_ASSERT_FALSE(lockPersistRefreshDue(true, false, 0, saved + day, day));
    TEST_ASSERT_FALSE(lockPersistRefreshDue(true, false, saved, 0, day));
}

void test_cleared_record_written_without_clock(void) {
    uint32_t stamp = 99u;
    TEST_ASSERT_TRUE(lockPersistStampForSave(false, false, 0, &stamp));
    TEST_ASSERT_EQUAL_UINT32(0, stamp);

    stamp = 99u;
    TEST_ASSERT_FALSE(lockPersistStampForSave(true, false, 0, &stamp));
    TEST_ASSERT_EQUAL_UINT32(99u, stamp);

    TEST_ASSERT_TRUE(lockPersistStampForSave(true, false, 1700000000ul, &stamp));
    TEST_ASSERT_EQUAL_UINT32(1700000000ul, stamp);
    TEST_ASSERT_TRUE(lockPersistStampForSave(false, true, 42u, &stamp));
    TEST_ASSERT_EQUAL_UINT32(42u, stamp);
}

int main(int argc, char** argv) {
    (void)argc;
    (void)argv;
    UNITY_BEGIN();
    RUN_TEST(test_round_trip);
    RUN_TEST(test_stale_payload_rejected);
    RUN_TEST(test_wrong_magic_rejected);
    RUN_TEST(test_wrong_version_rejected);
    RUN_TEST(test_truncated_payload_rejected);
    RUN_TEST(test_cleared_lock_not_restored);
    RUN_TEST(test_env_fetch_keeps_locked_mode);
    RUN_TEST(test_restore_applies_fresh_lock);
    RUN_TEST(test_restore_stale_or_timeless_overwrites);
    RUN_TEST(test_clock_read_failure_does_not_overwrite_lock);
    RUN_TEST(test_cleared_record_kept_when_clock_is_zero);
    RUN_TEST(test_restore_future_stamp_rejected);
    RUN_TEST(test_restore_io_error_and_missing_note);
    RUN_TEST(test_dirty_generation_tracks_changes);
    RUN_TEST(test_daily_refresh_while_lock_held);
    RUN_TEST(test_cleared_record_written_without_clock);
    return UNITY_END();
}
