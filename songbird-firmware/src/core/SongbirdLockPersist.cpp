/**
 * @file SongbirdLockPersist.cpp
 * @brief Encode, decode, and staleness for the lock/mode record
 *
 * Songbird - Blues Sales Demo Device
 * Copyright (c) 2025 Blues Inc.
 */

#include "SongbirdConfig.h"
#include "SongbirdLockPersist.h"

#include <string.h>

static_assert(sizeof(LockPersistRecord) == 16, "lock record layout changed");
static_assert(offsetof(LockPersistRecord, magic) == 0, "magic moved");
static_assert(offsetof(LockPersistRecord, savedAtEpoch) == 4, "savedAt moved");
static_assert(offsetof(LockPersistRecord, version) == 8, "version moved");

static bool modeInRange(uint8_t mode) {
    return mode <= (uint8_t)MODE_SLEEP;
}

size_t lockPersistEncode(uint8_t* dst, size_t dstSize, const LockPersistRecord* rec) {
    if (dst == NULL || rec == NULL) {
        return 0;
    }
    if (dstSize < sizeof(LockPersistRecord)) {
        return 0;
    }
    if (rec->magic != LOCK_PERSIST_MAGIC || rec->version != LOCK_PERSIST_VERSION) {
        return 0;
    }
    if (!modeInRange(rec->mode) ||
        !modeInRange(rec->preTransitMode) ||
        !modeInRange(rec->preDemoMode)) {
        return 0;
    }
    if (rec->transitLocked > 1 || rec->demoLocked > 1) {
        return 0;
    }

    LockPersistRecord tmp;
    memset(&tmp, 0, sizeof(tmp));
    tmp.magic = LOCK_PERSIST_MAGIC;
    tmp.version = LOCK_PERSIST_VERSION;
    tmp.mode = rec->mode;
    tmp.transitLocked = rec->transitLocked;
    tmp.demoLocked = rec->demoLocked;
    tmp.preTransitMode = rec->preTransitMode;
    tmp.preDemoMode = rec->preDemoMode;
    tmp.savedAtEpoch = rec->savedAtEpoch;
    memcpy(dst, &tmp, sizeof(tmp));
    return sizeof(tmp);
}

bool lockPersistDecode(const uint8_t* src, size_t srcLen, LockPersistRecord* out) {
    if (src == NULL || out == NULL) {
        return false;
    }
    // Truncated: do not read past src and do not touch out.
    if (srcLen < sizeof(LockPersistRecord)) {
        return false;
    }

    // Bounded copy. A longer buffer (a future note, or trailing junk) cannot
    // write past this record.
    LockPersistRecord rec;
    memcpy(&rec, src, sizeof(rec));

    if (rec.magic != LOCK_PERSIST_MAGIC) {
        return false;
    }
    if (rec.version != LOCK_PERSIST_VERSION) {
        return false;
    }
    if (!modeInRange(rec.mode) ||
        !modeInRange(rec.preTransitMode) ||
        !modeInRange(rec.preDemoMode)) {
        return false;
    }
    if (rec.transitLocked > 1 || rec.demoLocked > 1) {
        return false;
    }

    *out = rec;
    return true;
}

bool lockPersistIsStale(uint32_t savedAtEpoch, uint32_t nowEpoch, uint32_t maxAgeSec) {
    if (savedAtEpoch == 0 || nowEpoch == 0) {
        return true;
    }
    if (nowEpoch < savedAtEpoch) {
        return false;
    }
    return (nowEpoch - savedAtEpoch) > maxAgeSec;
}

bool lockPersistIsFuture(uint32_t savedAtEpoch, uint32_t nowEpoch, uint32_t maxFutureSec) {
    if (savedAtEpoch == 0 || nowEpoch == 0) {
        return false;
    }
    if (savedAtEpoch <= nowEpoch) {
        return false;
    }
    return (savedAtEpoch - nowEpoch) > maxFutureSec;
}

uint8_t lockPersistModeAfterEnv(uint8_t stateMode, uint8_t envMode,
                                bool transitLocked, bool demoLocked) {
    if (transitLocked || demoLocked) {
        return stateMode;
    }
    return envMode;
}

LockRestoreAction lockPersistDecideRestore(bool ioError,
                                            bool notePresent,
                                            const uint8_t* payload,
                                            size_t len,
                                            uint32_t nowEpoch,
                                            uint32_t maxAgeSec,
                                            uint32_t maxFutureSec,
                                            LockPersistRecord* out) {
    if (ioError) {
        return LOCK_RESTORE_IO_ERROR;
    }
    if (!notePresent) {
        return LOCK_RESTORE_REJECT_KEEP;
    }

    LockPersistRecord decoded;
    if (!lockPersistDecode(payload, len, &decoded)) {
        return LOCK_RESTORE_REJECT_KEEP;
    }
    // A locked record whose stamp we cannot trust is replaced with the
    // cold-boot state. A cleared record is left alone: a no-clock boot must
    // not rewrite it on every reset. A bad layout is left alone too.
    // nowEpoch 0 here means card.time succeeded and reported no time. A
    // failed card.time request is ioError, handled above.
    if (nowEpoch == 0 ||
        lockPersistIsFuture(decoded.savedAtEpoch, nowEpoch, maxFutureSec) ||
        lockPersistIsStale(decoded.savedAtEpoch, nowEpoch, maxAgeSec)) {
        if (decoded.transitLocked != 0 || decoded.demoLocked != 0) {
            return LOCK_RESTORE_REJECT_OVERWRITE;
        }
        return LOCK_RESTORE_REJECT_KEEP;
    }
    if (out != NULL) {
        *out = decoded;
    }
    return LOCK_RESTORE_APPLY;
}

void lockPersistDirtyInit(LockPersistDirtyState* state) {
    if (state == NULL) {
        return;
    }
    state->dirty = false;
    state->generation = 0;
}

void lockPersistDirtyMark(LockPersistDirtyState* state) {
    if (state == NULL) {
        return;
    }
    state->dirty = true;
    state->generation++;
}

bool lockPersistDirtyClear(LockPersistDirtyState* state, uint32_t generation) {
    if (state == NULL) {
        return false;
    }
    if (!state->dirty || state->generation != generation) {
        return false;
    }
    state->dirty = false;
    return true;
}

bool lockPersistStampForSave(bool transitLocked, bool demoLocked,
                             uint32_t nowEpoch, uint32_t* stampOut) {
    if (stampOut == NULL) {
        return false;
    }
    if (nowEpoch != 0) {
        *stampOut = nowEpoch;
        return true;
    }
    if (!transitLocked && !demoLocked) {
        *stampOut = 0;
        return true;
    }
    return false;
}

bool lockPersistRefreshDue(bool transitLocked, bool demoLocked,
                           uint32_t savedAtEpoch, uint32_t nowEpoch,
                           uint32_t refreshSec) {
    if (!transitLocked && !demoLocked) {
        return false;
    }
    if (savedAtEpoch == 0 || nowEpoch == 0 || refreshSec == 0) {
        return false;
    }
    if (nowEpoch < savedAtEpoch) {
        return false;
    }
    return (nowEpoch - savedAtEpoch) >= refreshSec;
}

size_t lockPersistHexEncode(const uint8_t* src, size_t srcLen, char* dst, size_t dstSize) {
    static const char kHex[] = "0123456789abcdef";
    if (src == NULL || dst == NULL) {
        return 0;
    }
    if (dstSize == 0 || srcLen > (dstSize - 1) / 2) {
        return 0;
    }
    for (size_t i = 0; i < srcLen; i++) {
        dst[i * 2] = kHex[src[i] >> 4];
        dst[i * 2 + 1] = kHex[src[i] & 0x0f];
    }
    dst[srcLen * 2] = '\0';
    return srcLen * 2;
}

static int hexNibble(char c) {
    if (c >= '0' && c <= '9') {
        return c - '0';
    }
    if (c >= 'a' && c <= 'f') {
        return c - 'a' + 10;
    }
    if (c >= 'A' && c <= 'F') {
        return c - 'A' + 10;
    }
    return -1;
}

size_t lockPersistHexDecode(const char* hex, uint8_t* dst, size_t dstSize) {
    if (hex == NULL || dst == NULL) {
        return 0;
    }
    size_t hexLen = strlen(hex);
    if (hexLen == 0 || (hexLen & 1u)) {
        return 0;
    }
    size_t n = hexLen / 2;
    if (n > dstSize) {
        return 0;
    }
    for (size_t i = 0; i < n; i++) {
        int hi = hexNibble(hex[i * 2]);
        int lo = hexNibble(hex[i * 2 + 1]);
        if (hi < 0 || lo < 0) {
            return 0;
        }
        dst[i] = (uint8_t)((hi << 4) | lo);
    }
    return n;
}
