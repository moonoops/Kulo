#import <Foundation/Foundation.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <dispatch/dispatch.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#import "kulo-web-review.h"

static void cancelled(void) {
    puts("cancelled");
    exit(EXIT_SUCCESS);
}

static NSString *sourceReview(int argc, const char *argv[]) {
    BOOL zh = [NSLocale.preferredLanguages.firstObject hasPrefix:@"zh"];
    NSString *decision = argc == 4 && !strcmp(argv[1], "--decision-review") ? KuloDecisionLabel(@(argv[2]), zh) : nil;
    BOOL settings = argc == 4 && !strcmp(argv[1], "--settings-review") &&
        (!strcmp(argv[2], "settings_apply") || !strcmp(argv[2], "settings_undo"));
    BOOL sourceReviewMode = argc == 5 && !strcmp(argv[1], "--source-review");
    BOOL trial = sourceReviewMode && !strcmp(argv[2], "trial");
    BOOL copy = sourceReviewMode && !strcmp(argv[2], "source_apply");
    BOOL restore = sourceReviewMode && !strcmp(argv[2], "source_restore");
    BOOL hasArtifact = argc == 6;
    BOOL withdraw = hasArtifact && !strcmp(argv[2], "withdraw");
    if (!decision && !settings && !trial && !copy && !restore && ((argc != 5 && !hasArtifact) || strcmp(argv[1], "--web-review") ||
                   (!withdraw && strcmp(argv[2], hasArtifact ? "apply" : "validate")))) return nil;
    for (int i = 3; i < argc; i++) {
        if (strlen(argv[i]) != 64 || strspn(argv[i], "0123456789abcdef") != 64) return nil;
    }
    NSData *input = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
    NSString *diff = [[NSString alloc] initWithData:input encoding:NSUTF8StringEncoding];
    if (!diff.length) return nil;
    NSString *base = argc == 4 ? nil : @(argv[3]), *source = @(argv[argc == 4 ? 3 : 4]), *artifact = hasArtifact ? @(argv[5]) : nil;
    NSApplication *app = NSApplication.sharedApplication;
    [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
    NSAlert *alert = KuloWebReviewAlert(hasArtifact, base, source, artifact, diff, zh);
    BOOL undo = settings && !strcmp(argv[2], "settings_undo");
    if (decision) KuloDecisionReview(alert, decision, zh);
    if (settings) KuloSettingsReview(alert, undo, zh);
    if (withdraw) KuloWebWithdrawalReview(alert, zh);
    if (copy || restore) KuloSourceCopyReview(alert, restore, zh);
    if (trial) {
        alert.messageText = zh ? @"在隔离机上对比这份方案？" : @"Compare this proposal on the isolated machine?";
        alert.informativeText = zh ? @"仅运行下列离线测试，原版和候选各跑一次。不修改当前程序。" :
            @"Run the baseline and candidate once per listed offline test. The installed app stays unchanged.";
        alert.buttons.firstObject.title = zh ? @"仅运行本次对照" : @"Run This Comparison Only";
        [alert layout];
    }
    if (@available(macOS 14, *)) [app activate];
    else [app activateIgnoringOtherApps:YES];
    if ([alert runModal] != NSAlertFirstButtonReturn) cancelled();
    if (decision) return [NSString stringWithFormat:@"%@ %@…", decision, [source substringToIndex:16]];
    if (settings) {
        NSString *reason = undo ? (zh ? @"撤回 Kulo 设置更改 %@…" : @"Undo Kulo settings change %@…")
                                : (zh ? @"确认 Kulo 设置更改 %@…" : @"Confirm Kulo settings change %@…");
        return [NSString stringWithFormat:reason, [source substringToIndex:16]];
    }
    if (copy || restore) {
        NSString *reason = restore
            ? (zh ? @"撤回 Kulo 开发副本中的改动 %@…" : @"Restore the original files in the Kulo development copy %@…")
            : (zh ? @"将改动 %@… 写入 Kulo 开发副本" : @"Write changes %@… to the Kulo development copy");
        return [NSString stringWithFormat:reason, [source substringToIndex:16]];
    }
    if (trial) return [NSString stringWithFormat:zh ? @"运行一次 Kulo 隔离对照 %@…" : @"Run Kulo comparison %@… once.",
                       [source substringToIndex:16]];
    if (withdraw) return [NSString stringWithFormat:zh ? @"撤回 Kulo 界面改动，恢复制品 %@…" : @"Undo the Kulo interface change and restore build %@…",
                          [artifact substringToIndex:16]];
    NSString *format = hasArtifact
        ? (zh ? @"让 Kulo 在下次启动时使用界面制品 %@…" : @"Use Kulo interface build %@… at next launch.")
        : (zh ? @"仅构建并验证 Kulo 界面副本 %@…" : @"Build and test Kulo interface draft %@… only.");
    return [NSString stringWithFormat:format, [(artifact ?: source) substringToIndex:16]];
}

// One context for one verified change. No credentials or reusable proof
// cross this process boundary.
int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSString *reason = argc == 2 ? [NSString stringWithUTF8String:argv[1]] : sourceReview(argc, argv);
        if (!reason.length) return EXIT_FAILURE;
        LAContext *context = [[LAContext alloc] init];
        LAPolicy policy = LAPolicyDeviceOwnerAuthentication;
        if (![context canEvaluatePolicy:policy error:nil]) return EXIT_FAILURE;
        [context evaluatePolicy:policy localizedReason:reason reply:^(BOOL success, NSError *error) {
            if (success && !error) {
                puts("approved");
                exit(EXIT_SUCCESS);
            }
            if ([error.domain isEqualToString:LAErrorDomain] &&
                (error.code == LAErrorUserCancel || error.code == LAErrorSystemCancel || error.code == LAErrorAppCancel)) {
                cancelled();
            }
            exit(EXIT_FAILURE);
        }];
        dispatch_main();
    }
}
