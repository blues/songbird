/**
 * @file SongbirdLockPersist.h
 * @brief Encode, decode, and staleness for the lock/mode record
 *
 * The bytes produced here are what the firmware stores in a single lock.dbx
 * note. Native tests compile this file; they do not keep a second copy.
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#ifndef SONGBIRD_LOCK_PERSIST_H
#define SONGBIRD_LOCK_PERSIST_H

#include <stddef.h>
#include <stdint.h>
#include <stdbool.h>

// "SBLK" — same style as STATE_MAGIC. A layout change bumps the version so
// an older note fails the version check and the boot stays cold.
#define LOCK_PERSIST_MAGIC   0x53424C4Bu
#define LOCK_PERSIST_VERSION 1u

// One day. The future-stamp window and the lock refresh period both use it.
// The 7-day staleness limit stays put.
#define LOCK_PERSIST_DAY_SEC (24UL * 60UL * 60UL)

// Anything strictly older than this is a cold boot. Defined once, here.
// Override with -D LOCK_PERSIST_MAX_AGE_SEC=... before the include.
#ifndef LOCK_PERSIST_MAX_AGE_SEC
#define LOCK_PERSIST_MAX_AGE_SEC (7UL * LOCK_PERSIST_DAY_SEC)
#endif

// A stamp more than about a day ahead of card.time is rejected.
#define LOCK_PERSIST_MAX_FUTURE_SEC LOCK_PERSIST_DAY_SEC

// While a lock is held, rewrite the same note once the stamp is this old
// so a long-held lock does not cross LOCK_PERSIST_MAX_AGE_SEC.
#define LOCK_PERSIST_REFRESH_SEC LOCK_PERSIST_DAY_SEC

// How often a locked device asks card.time to see if that rewrite is due.
// The rewrite itself is still once per LOCK_PERSIST_REFRESH_SEC.
#define LOCK_PERSIST_REFRESH_CHECK_MS (60UL * 60UL * 1000UL)

/**
 * On-wire lock and mode record. 16 bytes, naturally aligned, no compiler
 * padding. Locks depend on the mode they captured when they engaged
 * (preTransitMode / preDemoMode) and on the mode the device is in while
 * the lock is held.
 */
typedef struct {
    uint32_t magic;
    uint32_t savedAtEpoch;
    uint8_t version;
    uint8_t mode;
    uint8_t transitLocked;
    uint8_t demoLocked;
    uint8_t preTransitMode;
    uint8_t preDemoMode;
    uint8_t pad0;
    uint8_t pad1;
} LockPersistRecord;

#define LOCK_PERSIST_HEX_CHARS (2u * (unsigned)sizeof(LockPersistRecord))

/**
 * @brief Write one record into dst
 *
 * @return Number of bytes written, or 0 if dst is too small or the record
 *         is not this version
 */
size_t lockPersistEncode(uint8_t* dst, size_t dstSize, const LockPersistRecord* rec);

/**
 * @brief Validate magic, version, and field ranges, then copy one record
 *
 * A source shorter than a record is rejected and out is left untouched.
 * A longer source is not rejected: exactly sizeof(LockPersistRecord) bytes
 * are copied into out, and the tail is ignored.
 *
 * @return true if out now holds a structurally valid record
 */
bool lockPersistDecode(const uint8_t* src, size_t srcLen, LockPersistRecord* out);

/**
 * @brief True when the stamp cannot be trusted or is older than maxAgeSec
 *
 * nowEpoch and savedAtEpoch are Notecard card.time values (UNIX seconds).
 * A zero stamp or a zero "now" is stale: the age cannot be shown to be
 * inside the window. A savedAt in the future is not older than the max.
 * Age equal to maxAgeSec is still accepted; only strictly older is stale.
 */
bool lockPersistIsStale(uint32_t savedAtEpoch, uint32_t nowEpoch, uint32_t maxAgeSec);

/**
 * @brief True when savedAt is more than maxFutureSec ahead of now
 *
 * A zero clock or a zero stamp is not "in the future"; those are stale.
 * A stamp exactly maxFutureSec ahead is still accepted.
 */
bool lockPersistIsFuture(uint32_t savedAtEpoch, uint32_t nowEpoch, uint32_t maxFutureSec);

/**
 * @brief Mode to keep after an env fetch
 *
 * While either lock is held, the mode is the one in device state. Otherwise
 * the env result wins, including the DEMO default when the env var is absent.
 */
uint8_t lockPersistModeAfterEnv(uint8_t stateMode, uint8_t envMode,
                                bool transitLocked, bool demoLocked);

/**
 * What a boot does with one load attempt.
 *
 * APPLY copies the record into out. REJECT_OVERWRITE means a locked record
 * whose stamp cannot be trusted (stale, too far ahead, or card.time succeeded
 * and reported 0): the caller marks the cold-boot state dirty so the same
 * note is replaced. A cleared record in those cases is REJECT_KEEP, as is a
 * missing note, bad magic, bad version, or truncated payload. IO_ERROR is a
 * failed note.get or a failed card.time; the caller retries and does not
 * mark dirty. nowEpoch 0 is only meaningful when ioError is false.
 */
typedef enum {
    LOCK_RESTORE_APPLY = 0,
    LOCK_RESTORE_REJECT_OVERWRITE,
    LOCK_RESTORE_REJECT_KEEP,
    LOCK_RESTORE_IO_ERROR
} LockRestoreAction;

LockRestoreAction lockPersistDecideRestore(bool ioError,
                                            bool notePresent,
                                            const uint8_t* payload,
                                            size_t len,
                                            uint32_t nowEpoch,
                                            uint32_t maxAgeSec,
                                            uint32_t maxFutureSec,
                                            LockPersistRecord* out);

/**
 * @brief In-RAM dirty flag for the one lock note
 *
 * generation increments on every mark. A clear succeeds only when the
 * generation still matches the one captured before the Notecard write, so a
 * change during the write stays pending.
 */
typedef struct {
    bool dirty;
    uint32_t generation;
} LockPersistDirtyState;

void lockPersistDirtyInit(LockPersistDirtyState* state);
void lockPersistDirtyMark(LockPersistDirtyState* state);
bool lockPersistDirtyClear(LockPersistDirtyState* state, uint32_t generation);

/**
 * @brief Choose the stamp for a save, and whether to write at all
 *
 * A real card.time is always written. With no clock, a cleared record (neither
 * lock set) is written with stamp 0. A held lock waits until card.time exists.
 *
 * @return true if the caller should write the note
 */
bool lockPersistStampForSave(bool transitLocked, bool demoLocked,
                             uint32_t nowEpoch, uint32_t* stampOut);

/**
 * @brief True when a held lock should rewrite the same note with a new stamp
 *
 * Due when either lock is set and the saved stamp is at least refreshSec old.
 * No lock, a zero stamp, or a zero clock is not due.
 */
bool lockPersistRefreshDue(bool transitLocked, bool demoLocked,
                           uint32_t savedAtEpoch, uint32_t nowEpoch,
                           uint32_t refreshSec);

/**
 * @brief Hex-encode src into a NUL-terminated dst
 *
 * @return Characters written, excluding the NUL, or 0 if dst cannot hold them
 */
size_t lockPersistHexEncode(const uint8_t* src, size_t srcLen, char* dst, size_t dstSize);

/**
 * @brief Decode a hex string into dst
 *
 * Odd length, a non-hex character, or a decoded size that does not fit in
 * dst returns 0 and does not write a partial byte. A short but valid hex
 * string returns its byte count so the caller can reject it as truncated.
 */
size_t lockPersistHexDecode(const char* hex, uint8_t* dst, size_t dstSize);

#endif // SONGBIRD_LOCK_PERSIST_H
