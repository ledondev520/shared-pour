import subprocess
import tempfile
import unittest
from pathlib import Path


class FirmwareTests(unittest.TestCase):
    def test_notification_validation_on_host(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "check.cpp"
            binary = Path(directory) / "check"
            source.write_text('''
#include <cassert>
#include <cstdint>
#include <cstring>
#include "frame.h"

static void makeWeight(uint8_t out[20], uint32_t timerMs, int32_t weightCg) {
    std::memset(out, 0, 20);
    out[0] = 0x03;
    out[1] = 0x0B;
    out[2] = (timerMs >> 16) & 0xFF;
    out[3] = (timerMs >> 8) & 0xFF;
    out[4] = timerMs & 0xFF;
    out[5] = 0x01;
    out[6] = weightCg < 0 ? '-' : '+';
    uint32_t mag = weightCg < 0 ? uint32_t(-weightCg) : uint32_t(weightCg);
    out[7] = (mag >> 16) & 0xFF;
    out[8] = (mag >> 8) & 0xFF;
    out[9] = mag & 0xFF;
    out[10] = '+';
    out[13] = 70;
    uint8_t chk = 0;
    for (int i = 0; i < 19; i++) chk ^= out[i];
    out[19] = chk;
}

static void makeEvent(uint8_t out[20], uint8_t ev, uint32_t timerMs) {
    std::memset(out, 0, 20);
    out[0] = 0x03;
    out[1] = 0x0D;
    out[2] = ev;
    out[3] = (timerMs >> 16) & 0xFF;
    out[4] = (timerMs >> 8) & 0xFF;
    out[5] = timerMs & 0xFF;
    uint8_t chk = 0;
    for (int i = 0; i < 19; i++) chk ^= out[i];
    out[19] = chk;
}

int main() {
    uint8_t raw[20] = {3, 11};
    raw[19] = 8;
    assert(validFrame(raw, 20));
    assert(!validFrame(raw, 19));
    assert(!validFrame(nullptr, 0));
    raw[8] ^= 1;
    assert(!validFrame(raw, 20));
    raw[19] ^= 1;
    assert(validFrame(raw, 20));
    raw[0] = 4;
    raw[19] ^= 7;
    assert(!validFrame(raw, 20));

    // Official BOOKOO stop-timer command checksum verified
    assert(validCommandChecksum(BOOKOO_STOP_TIMER_CMD, sizeof(BOOKOO_STOP_TIMER_CMD)));
    assert(BOOKOO_STOP_TIMER_CMD[2] == 0x05 && BOOKOO_STOP_TIMER_CMD[5] == 0x0C);

    // 1) Multi-stage 10-pour brew with long pauses & mid-brew swirl (22g ripple, 0.8s brief lift) must NOT stop
    AutoStopTracker trk;
    uint8_t f[20];
    uint64_t up = 1000;
    for (uint32_t t = 0; t <= 180000; t += 1000) {
        int32_t w = (t < 30000) ? 4500 : (t < 100000 ? 18000 : 30000);
        if (t == 80000) w = 15800; // 22g ripple
        makeWeight(f, t, w);
        trk.onFrame(f, 20, up);
        assert(!trk.pollStopDue(up));
        up += 1000;
    }
    // Brief 800ms lift then set back down -> cancelled, never triggers stop
    makeWeight(f, 180200, 10000); trk.onFrame(f, 20, up); assert(!trk.pollStopDue(up)); up += 800;
    makeWeight(f, 181000, 10000); trk.onFrame(f, 20, up); assert(!trk.pollStopDue(up)); up += 200;
    makeWeight(f, 181200, 29900); trk.onFrame(f, 20, up); assert(!trk.pollStopDue(up)); up += 1000;

    // 2) End-of-brew dripper lift (300g -> 102g) held for 1.2s triggers stop once, retries once if still running
    makeWeight(f, 182200, 10200); trk.onFrame(f, 20, up); assert(!trk.pollStopDue(up)); up += 1200;
    makeWeight(f, 183400, 10200); trk.onFrame(f, 20, up);
    assert(trk.pollStopDue(up));          // attempt 1
    assert(!trk.pollStopDue(up + 100));   // rate-limited
    // Timer still advancing -> attempt 2 after 450ms
    up += 500;
    makeWeight(f, 183900, 10200); trk.onFrame(f, 20, up);
    assert(trk.pollStopDue(up));          // attempt 2
    // No 3rd attempt even if still advancing
    up += 600;
    makeWeight(f, 184500, 10200); trk.onFrame(f, 20, up);
    assert(!trk.pollStopDue(up));

    // 3) Reset timer -> next brew lifts whole server (300g -> -148g), timer freezes right after 1st stop -> no retry
    up += 1000;
    makeWeight(f, 0, 0); trk.onFrame(f, 20, up); up += 1000;
    makeWeight(f, 1000, 3000); trk.onFrame(f, 20, up); up += 24000;
    makeWeight(f, 25000, 24000); trk.onFrame(f, 20, up); up += 1000;
    makeWeight(f, 26000, -14800); trk.onFrame(f, 20, up); assert(!trk.pollStopDue(up)); up += 1200;
    makeWeight(f, 27200, -14800); trk.onFrame(f, 20, up);
    assert(trk.pollStopDue(up));          // attempt 1 sent
    // Scale stops timer at 27200 -> frozen frames -> clears stopArmed, zero retry!
    up += 500;
    makeWeight(f, 27200, -14800); trk.onFrame(f, 20, up);
    assert(!trk.pollStopDue(up));

    // 4) Manual stop BEFORE lift -> frozen timer -> lifting cup must NOT send redundant stop
    trk.reset();
    up = 5000;
    makeWeight(f, 1000, 4000); trk.onFrame(f, 20, up); up += 30000;
    makeWeight(f, 31000, 30000); trk.onFrame(f, 20, up); up += 2000;
    makeWeight(f, 31000, 30000); trk.onFrame(f, 20, up); up += 1500;
    makeWeight(f, 31000, -15000); trk.onFrame(f, 20, up); up += 1500;
    makeWeight(f, 31000, -15000); trk.onFrame(f, 20, up);
    assert(!trk.pollStopDue(up));

    // 5) Native 0x0D stop event suppresses duplicate stop
    trk.reset();
    up = 10000;
    makeWeight(f, 1000, 4000); trk.onFrame(f, 20, up); up += 25000;
    makeWeight(f, 26000, 26000); trk.onFrame(f, 20, up); up += 500;
    makeEvent(f, 0, 26500); trk.onFrame(f, 20, up); up += 500;
    makeWeight(f, 27000, -10000); trk.onFrame(f, 20, up); up += 1500;
    makeWeight(f, 28500, -10000); trk.onFrame(f, 20, up);
    assert(!trk.pollStopDue(up));

    // 6) OTA URL derivation, SHA-256 validation, and brew-idle gating
    char url[128];
    assert(deriveOtaUrl("https://coffee.example.com/v1/samples", "/v1/firmware/manifest", url, sizeof(url)));
    assert(std::strcmp(url, "https://coffee.example.com/v1/firmware/manifest") == 0);
    assert(!deriveOtaUrl("https://coffee.example.com/other", "/v1/firmware/manifest", url, sizeof(url)));
    const char *goodSha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    assert(shouldApplyOta("2.0.0", "2.1.0", goodSha, 500000, 1000000));
    assert(!shouldApplyOta("2.0.0", "2.0.0", goodSha, 500000, 1000000));
    assert(!shouldApplyOta("2.0.0", "", goodSha, 500000, 1000000));
    assert(!shouldApplyOta("2.0.0", "2.1.0", "not-a-sha", 500000, 1000000));
    assert(!shouldApplyOta("2.0.0", "2.1.0", goodSha, 2000000, 1000000));
    assert(trk.isBrewActive(up));
    assert(!trk.isBrewActive(up + 10000));
}
''')
            include = Path(__file__).resolve().parents[1] / "firmware/include"
            subprocess.run(["c++", "-std=c++11", "-I", str(include), str(source), "-o", str(binary)], check=True)
            subprocess.run([str(binary)], check=True)

    def test_mac_ble_bridge_liftoff_auto_stop_parity(self):
        from scripts.mac_ble_bridge import BOOKOO_STOP_TIMER_CMD, LiftoffAutoStop

        def wframe(timer_ms, weight_cg):
            b = bytearray(20)
            b[0], b[1] = 0x03, 0x0B
            b[2:5] = timer_ms.to_bytes(3, "big")
            b[5] = 1
            b[6] = ord("-") if weight_cg < 0 else ord("+")
            b[7:10] = abs(weight_cg).to_bytes(3, "big")
            b[10] = ord("+")
            b[13] = 70
            for x in b[:-1]:
                b[-1] ^= x
            return bytes(b)

        self.assertEqual(BOOKOO_STOP_TIMER_CMD, bytes([0x03, 0x0A, 0x05, 0x00, 0x00, 0x0C]))
        trk = LiftoffAutoStop()
        up = 1000
        for t in range(0, 120_000, 1000):
            trk.on_frame(wframe(t, 4500 if t < 30_000 else 30_000), up)
            self.assertFalse(trk.poll_stop_due(up))
            up += 1000
        # Lift dripper (300g -> 100g) held 1.2s -> triggers stop
        trk.on_frame(wframe(121_000, 10_000), up)
        self.assertFalse(trk.poll_stop_due(up))
        up += 1200
        trk.on_frame(wframe(122_200, 10_000), up)
        self.assertTrue(trk.poll_stop_due(up))
        # Freeze timer -> no retry
        up += 500
        trk.on_frame(wframe(122_200, 10_000), up)
        self.assertFalse(trk.poll_stop_due(up))
