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
#include "frame.h"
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
}
''')
            include = Path(__file__).resolve().parents[1] / "firmware/include"
            subprocess.run(["c++", "-std=c++11", "-I", str(include), str(source), "-o", str(binary)], check=True)
            subprocess.run([str(binary)], check=True)
