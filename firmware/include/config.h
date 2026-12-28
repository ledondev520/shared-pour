#pragma once
#if __has_include("secrets.h")
#include "secrets.h"
#else
// Build-only defaults; upload tooling rejects missing production secrets.
static const char *INGEST_URL = "";
static const char *INGEST_TOKEN = "";
static const char *ROOT_CA = "";
#endif
static const char *DEVICE_ID = "bookoo-s3-01";
static const char *FIRMWARE_VERSION = "2.0.0-autostop-ota";
