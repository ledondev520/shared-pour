#pragma once
#include <stddef.h>
#include <stdint.h>

// Official BOOKOO Themis Ultra BLE command (Service 0x0FFE, Char 0xFF12):
// [0x03, 0x0A, 0x05, 0x00, 0x00, XOR=0x0C] = Stop timer (timing-mode & ratio-mode).
static const uint8_t BOOKOO_STOP_TIMER_CMD[6] = {0x03, 0x0A, 0x05, 0x00, 0x00, 0x0C};

inline bool validFrame(const uint8_t *data, size_t length) {
  if (!data || length != 20 || data[0] != 3) return false;
  uint8_t checksum = 0;
  for (size_t i = 0; i < length; i++) checksum ^= data[i];
  return checksum == 0;
}

inline bool validCommandChecksum(const uint8_t *cmd, size_t length) {
  if (!cmd || length < 2) return false;
  uint8_t checksum = 0;
  for (size_t i = 0; i + 1 < length; i++) checksum ^= cmd[i];
  return checksum == cmd[length - 1];
}

inline bool deriveOtaUrl(const char *ingestUrl, const char *suffix, char *out, size_t outCap) {
  if (!ingestUrl || !suffix || !out || outCap == 0) return false;
  const char *needle = "/v1/samples";
  const size_t nlen = 11;
  size_t ilen = 0;
  while (ingestUrl[ilen] != '\0') ilen++;
  size_t slen = 0;
  while (suffix[slen] != '\0') slen++;
  if (ilen < nlen) return false;
  for (size_t i = 0; i < nlen; i++) {
    if (ingestUrl[ilen - nlen + i] != needle[i]) return false;
  }
  size_t baseLen = ilen - nlen;
  if (baseLen + slen + 1 > outCap) return false;
  for (size_t i = 0; i < baseLen; i++) out[i] = ingestUrl[i];
  for (size_t i = 0; i < slen; i++) out[baseLen + i] = suffix[i];
  out[baseLen + slen] = '\0';
  return true;
}

inline bool isHex64(const char *s) {
  if (!s) return false;
  for (size_t i = 0; i < 64; i++) {
    char c = s[i];
    bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
    if (!ok) return false;
  }
  return s[64] == '\0';
}

inline bool shouldApplyOta(const char *currentVer, const char *remoteVer,
                           const char *sha256Hex, uint32_t size, uint32_t maxSize) {
  if (!currentVer || !remoteVer || !remoteVer[0]) return false;
  size_t i = 0;
  bool same = true;
  while (currentVer[i] != '\0' || remoteVer[i] != '\0') {
    if (currentVer[i] != remoteVer[i]) { same = false; break; }
    i++;
  }
  if (same) return false;
  if (!isHex64(sha256Hex)) return false;
  return size > 0 && size <= maxSize;
}

inline bool parseBookooWeightFrame(const uint8_t *data, size_t length, uint32_t *timerMsOut, int32_t *weightCgOut) {
  if (!validFrame(data, length) || data[1] != 0x0B) return false;
  if (data[5] != 1 && data[5] != 2) return false;
  if (data[6] != '+' && data[6] != '-') return false;
  uint32_t timerMs = (uint32_t(data[2]) << 16) | (uint32_t(data[3]) << 8) | uint32_t(data[4]);
  int32_t mag = int32_t((uint32_t(data[7]) << 16) | (uint32_t(data[8]) << 8) | uint32_t(data[9]));
  if (timerMsOut) *timerMsOut = timerMs;
  if (weightCgOut) *weightCgOut = (data[6] == '-') ? -mag : mag;
  return true;
}

// Detects sustained dripper/server lift-off after a real pour-over brew so the bridge
// can send a reverse BLE stop-timer command without false-stopping multi-stage pauses.
struct AutoStopTracker {
  static const uint32_t MIN_BREW_TIMER_MS = 20000;
  static const int32_t MIN_PEAK_CG = 6000;           // >= 60.0 g poured
  static const int32_t LIFT_DROP_CG = 6500;          // >= 65.0 g drop (dripper or server)
  static const uint64_t LIFT_HOLD_MS = 1200;         // sustained 1.2s to ignore swirls/bumps
  static const uint64_t TIMER_ACTIVE_WINDOW_MS = 1500;
  static const uint64_t STOP_RETRY_MS = 450;
  static const uint8_t MAX_STOP_ATTEMPTS = 2;

  bool hasPrev = false;
  uint32_t prevTimerMs = 0;
  uint64_t lastAdvanceUptime = 0;
  int32_t peakCg = 0;
  int32_t lastWeightCg = 0;
  uint64_t dropSinceUptime = 0;
  bool stopArmed = false;
  bool stopDone = false;
  uint8_t stopAttempts = 0;
  uint64_t lastStopUptime = 0;

  void resetBrew() {
    lastAdvanceUptime = 0;
    peakCg = 0;
    dropSinceUptime = 0;
    stopArmed = false;
    stopDone = false;
    stopAttempts = 0;
    lastStopUptime = 0;
  }

  void reset() {
    hasPrev = false;
    prevTimerMs = 0;
    lastWeightCg = 0;
    resetBrew();
  }

  void onFrame(const uint8_t *data, size_t length, uint64_t uptimeMs) {
    if (!validFrame(data, length)) return;
    if (data[1] == 0x0D) {
      if (data[2] == 0) {
        stopArmed = false;
        stopDone = true;
        dropSinceUptime = 0;
      } else if (data[2] == 1) {
        resetBrew();
      }
      return;
    }
    uint32_t timerMs = 0;
    int32_t weightCg = 0;
    if (!parseBookooWeightFrame(data, length, &timerMs, &weightCg)) return;

    if (timerMs == 0 || (hasPrev && timerMs < prevTimerMs)) {
      resetBrew();
      hasPrev = true;
      prevTimerMs = timerMs;
      lastWeightCg = weightCg;
      return;
    }

    bool advancing = hasPrev && timerMs > prevTimerMs;
    if (advancing) lastAdvanceUptime = uptimeMs;
    hasPrev = true;
    prevTimerMs = timerMs;
    lastWeightCg = weightCg;

    if (stopArmed && !advancing && lastStopUptime > 0 && uptimeMs >= lastStopUptime &&
        (uptimeMs - lastStopUptime) >= 250) {
      stopArmed = false;
      stopDone = true;
      return;
    }

    if (stopDone || stopArmed) return;

    bool timerActive = lastAdvanceUptime > 0 && uptimeMs >= lastAdvanceUptime &&
                       (uptimeMs - lastAdvanceUptime) <= TIMER_ACTIVE_WINDOW_MS;
    if (timerMs >= MIN_BREW_TIMER_MS && timerActive) {
      if (weightCg > peakCg) {
        peakCg = weightCg;
        dropSinceUptime = 0;
      } else if (peakCg >= MIN_PEAK_CG && weightCg <= peakCg - LIFT_DROP_CG) {
        if (dropSinceUptime == 0) {
          dropSinceUptime = uptimeMs;
        } else if (uptimeMs >= dropSinceUptime && (uptimeMs - dropSinceUptime) >= LIFT_HOLD_MS) {
          stopArmed = true;
          stopAttempts = 0;
          lastStopUptime = 0;
        }
      } else {
        dropSinceUptime = 0;
      }
    } else {
      dropSinceUptime = 0;
    }
  }

  bool pollStopDue(uint64_t uptimeMs) {
    if (!stopArmed) return false;
    if (stopAttempts >= MAX_STOP_ATTEMPTS) {
      stopArmed = false;
      stopDone = true;
      return false;
    }
    if (lastAdvanceUptime == 0 || uptimeMs < lastAdvanceUptime ||
        (uptimeMs - lastAdvanceUptime) > TIMER_ACTIVE_WINDOW_MS) {
      stopArmed = false;
      stopDone = true;
      return false;
    }
    if (stopAttempts == 0 || (uptimeMs >= lastStopUptime && (uptimeMs - lastStopUptime) >= STOP_RETRY_MS)) {
      stopAttempts++;
      lastStopUptime = uptimeMs;
      return true;
    }
    return false;
  }

  bool isBrewActive(uint64_t uptimeMs) const {
    if (stopArmed) return true;
    return lastAdvanceUptime > 0 && uptimeMs >= lastAdvanceUptime && (uptimeMs - lastAdvanceUptime) <= 5000;
  }
};
