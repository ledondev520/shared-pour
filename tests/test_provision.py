import json
import unittest
from scripts.provision import encode_config


class ProvisionTests(unittest.TestCase):
    def test_config_encoding_and_boundaries(self):
        config = {"ssid": '家里"Wi-Fi', "password": 'abcdefgh"\\'}
        encoded = encode_config(config)
        self.assertEqual(json.loads(encoded), config | {"op": "configure"})
        self.assertTrue(encoded.endswith(b"\n"))
        for bad in [{"ssid": "", "password": "12345678"},
                    {"ssid": "家" * 11, "password": "12345678"},
                    {"ssid": "wifi", "password": "123"},
                    {"ssid": "wifi\0", "password": "12345678"},
                    {"ssid": "wifi", "password": True}]:
            with self.assertRaises(ValueError):
                encode_config(bad)
