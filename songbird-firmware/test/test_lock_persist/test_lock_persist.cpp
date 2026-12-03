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
    return UNITY_END();
}
