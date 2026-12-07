#pragma once
#include <stddef.h>
#include <stdint.h>

inline bool validFrame(const uint8_t *data, size_t length) {
  if (length != 20 || data[0] != 3) return false;
  uint8_t checksum = 0;
  for (size_t i = 0; i < length; i++) checksum ^= data[i];
  return checksum == 0;
}
