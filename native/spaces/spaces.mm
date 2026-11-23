// Desktops (Mission Control "Spaces") for Agent Coding's own windows: which
// desktop a window is on, and putting a window on a given desktop. This is
// what lets a relaunch reopen every window where it was.
//
// macOS has no public API for either. These are window-server calls that
// AppKit itself uses; they are unsupported and may stop working in a future
// macOS, in which case the functions fail or do nothing and the app simply
// opens its windows on the current desktop (src/main.js treats every failure
// here as "feature off"). Moving only works on the calling program's own
// windows, which is why this is an in-process addon and not a helper tool
// (verified on macOS 26.6, 2026-11-22: a helper's move is silently ignored).
//
// Exports:
//   list()                  JSON text: [{display, id, uuid, type, current}]
//                           in Mission Control order; type 0 is an ordinary
//                           desktop, 4 a full-screen app.
//   windowSpace(windowId)   id of the desktop the window is on, 0 if unknown
//   moveWindow(windowId, id)
// Build: npm run rebuild (node-gyp; plain N-API, so no Electron headers needed).

#import <AppKit/AppKit.h>
#include <dlfcn.h>
#include <node_api.h>

// Looked up by name when the addon loads, not linked: if a macOS release
// drops one, loading fails cleanly (the module exports nothing) where a
// linked call would abort the whole app the first time it ran.
static int (*CGSMainConnectionID)(void);
static CFArrayRef (*CGSCopyManagedDisplaySpaces)(int cid);
static CFArrayRef (*CGSCopySpacesForWindows)(int cid, int mask, CFArrayRef windowIds);
static void (*CGSMoveWindowsToManagedSpace)(int cid, CFArrayRef windowIds, uint64_t spaceId);

// Every answer from these calls is checked for its type, and each function
// catches Objective-C exceptions: one escaping into Node would kill the app,
// and this runs during launch.
static NSString *ListJson(void) {
  @try {
    NSMutableArray *out = [NSMutableArray array];
    NSArray *displays = CFBridgingRelease(CGSCopyManagedDisplaySpaces(CGSMainConnectionID()));
    if (![displays isKindOfClass:[NSArray class]]) return @"[]";
    for (NSDictionary *d in displays) {
      if (![d isKindOfClass:[NSDictionary class]] || ![d[@"Spaces"] isKindOfClass:[NSArray class]]) continue;
      id current = [d[@"Current Space"] isKindOfClass:[NSDictionary class]] ? d[@"Current Space"][@"ManagedSpaceID"] : nil;
      for (NSDictionary *s in d[@"Spaces"]) {
        if (![s isKindOfClass:[NSDictionary class]] || ![s[@"ManagedSpaceID"] isKindOfClass:[NSNumber class]]) continue;
        [out addObject:@{
          @"display" : [d[@"Display Identifier"] isKindOfClass:[NSString class]] ? d[@"Display Identifier"] : @"",
          @"id" : s[@"ManagedSpaceID"],
          @"uuid" : [s[@"uuid"] isKindOfClass:[NSString class]] ? s[@"uuid"] : @"",
          @"type" : [s[@"type"] isKindOfClass:[NSNumber class]] ? s[@"type"] : @(-1),
          @"current" : @([s[@"ManagedSpaceID"] isEqual:current]),
        }];
      }
    }
    NSData *json = [NSJSONSerialization dataWithJSONObject:out options:0 error:nil];
    return json ? [[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] autorelease] : @"[]";
  } @catch (NSException *e) {
    return @"[]";
  }
}

static napi_value List(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value result = NULL;
    napi_create_string_utf8(env, [ListJson() ?: @"[]" UTF8String], NAPI_AUTO_LENGTH, &result);
    return result;
  }
}

static bool Numbers(napi_env env, napi_callback_info info, size_t want, double *values) {
  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < want) return false;
  for (size_t i = 0; i < want; i++) {
    if (napi_get_value_double(env, argv[i], &values[i]) != napi_ok || !(values[i] > 0)) return false;
  }
  return true;
}

static napi_value WindowSpace(napi_env env, napi_callback_info info) {
  double v[2];
  double space = 0;
  if (Numbers(env, info, 1, v)) {
    @autoreleasepool {
      @try {
        // Mask 7: every kind of space the window is on.
        NSArray *spaces = CFBridgingRelease(CGSCopySpacesForWindows(CGSMainConnectionID(), 7, (__bridge CFArrayRef) @[ @((long long)v[0]) ]));
        if ([spaces isKindOfClass:[NSArray class]] && spaces.count == 1 && [spaces[0] isKindOfClass:[NSNumber class]]) space = [spaces[0] doubleValue];
      } @catch (NSException *e) {
      }
    }
  }
  napi_value result = NULL;
  napi_create_double(env, space, &result);
  return result;
}

static napi_value MoveWindow(napi_env env, napi_callback_info info) {
  double v[2];
  if (Numbers(env, info, 2, v)) {
    @autoreleasepool {
      @try {
        CGSMoveWindowsToManagedSpace(CGSMainConnectionID(), (__bridge CFArrayRef) @[ @((long long)v[0]) ], (uint64_t)v[1]);
      } @catch (NSException *e) {
      }
    }
  }
  return NULL;
}

static napi_value Init(napi_env env, napi_value exports) {
  CGSMainConnectionID = (int (*)(void))dlsym(RTLD_DEFAULT, "CGSMainConnectionID");
  CGSCopyManagedDisplaySpaces = (CFArrayRef (*)(int))dlsym(RTLD_DEFAULT, "CGSCopyManagedDisplaySpaces");
  CGSCopySpacesForWindows = (CFArrayRef (*)(int, int, CFArrayRef))dlsym(RTLD_DEFAULT, "CGSCopySpacesForWindows");
  CGSMoveWindowsToManagedSpace = (void (*)(int, CFArrayRef, uint64_t))dlsym(RTLD_DEFAULT, "CGSMoveWindowsToManagedSpace");
  if (!CGSMainConnectionID || !CGSCopyManagedDisplaySpaces || !CGSCopySpacesForWindows || !CGSMoveWindowsToManagedSpace) return exports;
  napi_property_descriptor props[] = {
    {"list", NULL, List, NULL, NULL, NULL, napi_default, NULL},
    {"windowSpace", NULL, WindowSpace, NULL, NULL, NULL, napi_default, NULL},
    {"moveWindow", NULL, MoveWindow, NULL, NULL, NULL, napi_default, NULL},
  };
  napi_define_properties(env, exports, 3, props);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
