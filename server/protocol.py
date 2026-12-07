"""BOOKOO Ultra public 20-byte notifications; retain raw bytes for reprocessing."""
from functools import reduce
from operator import xor


def decode(raw: str) -> dict:
    if not isinstance(raw, str) or len(raw) != 40:
        raise ValueError("expected 20-byte hex frame")
    try:
        b = bytes.fromhex(raw)
    except ValueError:
        raise ValueError("invalid hex frame") from None
    if len(b) != 20 or b[0] != 3 or reduce(xor, b) != 0:
        raise ValueError("invalid header or checksum")
    unknown = {"kind": "unknown", "timer_ms": None, "weight_cg": None,
               "flow_cgps": None, "battery_pct": None, "event": None,
               "result_centi": None, "powder_cg": None}
    result = dict(unknown)

    def signed(sign, start, end):
        if b[sign] not in (ord("+"), ord("-")):
            raise ValueError("invalid sign")
        return int.from_bytes(b[start:end], "big") * (1 if b[sign] == ord("+") else -1)

    def optional_signed(sign, start, end):
        if b[sign] == 0 and not any(b[start:end]):
            return None
        return signed(sign, start, end)

    try:
        if b[1] == 0x0B:
            if b[5] not in (1, 2) or b[13] > 100:
                raise ValueError("invalid unit or battery")
            result.update(kind="weight", timer_ms=int.from_bytes(b[2:5], "big"),
                          weight_cg=signed(6, 7, 10), flow_cgps=signed(10, 11, 13),
                          battery_pct=b[13])
        elif b[1] == 0x0D:
            if b[2] > 4:
                raise ValueError("invalid automatic event")
            result.update(kind="event", event=b[2], timer_ms=int.from_bytes(b[3:6], "big"),
                          weight_cg=optional_signed(6, 7, 10),
                          result_centi=optional_signed(10, 11, 13))
        elif b[1] == 0x0F:
            result.update(kind="powder", powder_cg=optional_signed(2, 3, 6))
    except ValueError:
        # Preserve any checksum-valid 20-byte frame as unknown instead of blocking the device queue.
        return unknown
    return result
