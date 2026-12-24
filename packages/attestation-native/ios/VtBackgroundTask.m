//
//  VtBackgroundTask.m — UIApplication background-task bracket for src/background-hold.ts.
//
//  iOS has no foreground service. `beginBackgroundTask` asks the system for a short extension
//  (about 30 s, not guaranteed) after the app leaves the screen, so a long operation that is already
//  running (a network join, a signed write, a released share replicating) gets a chance to finish
//  before the app is suspended. React Native's timers keep firing during it (RCTTiming switches to an
//  NSTimer in the background). The expiration handler ends the task itself, as iOS requires; a later
//  `end` from JS for an ended task is a no-op.
//
//  A plain Objective-C module (RCT_EXPORT_MODULE), served through TurboModule interop the same way
//  as the Swift AttestationNative module in this pod. The podspec's `ios/**/*.{swift,h,m,mm}` glob
//  picks this file up; a `pod install` in each app's ios/ directory adds it to the Pods project.
//
#import <React/RCTBridgeModule.h>
#import <UIKit/UIKit.h>

@interface VtBackgroundTask : NSObject <RCTBridgeModule>
@end

@implementation VtBackgroundTask {
  // Live task identifiers, touched only on the main queue.
  NSMutableSet<NSNumber *> *_live;
}

RCT_EXPORT_MODULE(VtBackgroundTask)

+ (BOOL)requiresMainQueueSetup
{
  return NO;
}

// UIApplication must be used from the main thread.
- (dispatch_queue_t)methodQueue
{
  return dispatch_get_main_queue();
}

- (instancetype)init
{
  if (self = [super init]) {
    _live = [NSMutableSet new];
  }
  return self;
}

- (void)endTask:(UIBackgroundTaskIdentifier)taskId
{
  NSNumber *key = @(taskId);
  if (![_live containsObject:key]) {
    return;
  }
  [_live removeObject:key];
  [[UIApplication sharedApplication] endBackgroundTask:taskId];
}

/** Resolves the task id, or -1 when iOS refused (for example when the app is already suspended). */
RCT_EXPORT_METHOD(begin:(NSString *)name
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  __block UIBackgroundTaskIdentifier taskId = UIBackgroundTaskInvalid;
  __weak VtBackgroundTask *weakSelf = self;
  taskId = [[UIApplication sharedApplication] beginBackgroundTaskWithName:name
                                                        expirationHandler:^{
                                                          // Runs on the main thread when the time is up.
                                                          [weakSelf endTask:taskId];
                                                        }];
  if (taskId == UIBackgroundTaskInvalid) {
    resolve(@(-1));
    return;
  }
  [_live addObject:@(taskId)];
  resolve(@(taskId));
}

RCT_EXPORT_METHOD(end:(double)taskId
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
{
  if (taskId >= 0) {
    [self endTask:(UIBackgroundTaskIdentifier)taskId];
  }
  resolve(@(YES));
}

@end
