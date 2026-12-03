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

// Overridable from the build, and defined with the other tunables in
// SongbirdConfig.h. Anything strictly older than this is a cold boot.
#ifndef LOCK_PERSIST_MAX_AGE_SEC
#define LOCK_PERSIST_MAX_AGE_SEC (7UL * 24UL * 60UL * 60UL)
#endif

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
