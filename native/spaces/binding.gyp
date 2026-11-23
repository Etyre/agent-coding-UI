{
  "targets": [
    {
      "target_name": "spaces",
      "sources": ["spaces.mm"],
      "defines": ["NAPI_VERSION=8"],
      "xcode_settings": {
        "MACOSX_DEPLOYMENT_TARGET": "11.0",
        "OTHER_LDFLAGS": ["-framework", "AppKit"]
      }
    }
  ]
}
