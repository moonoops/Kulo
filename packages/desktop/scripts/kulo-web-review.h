#pragma once
#import <AppKit/AppKit.h>

static NSAlert *KuloWebReviewAlert(BOOL apply, NSString *baseHash, NSString *sourceDigest, NSString *artifactHash, NSString *diff, BOOL zh) {
    NSAlert *alert = [[NSAlert alloc] init];
    alert.alertStyle = apply ? NSAlertStyleWarning : NSAlertStyleInformational;
    alert.messageText = apply ? (zh ? @"下次启动时使用这份界面？" : @"Use this interface at next launch?")
                              : (zh ? @"构建并验证界面副本？" : @"Build and test this interface draft?");
    alert.informativeText = apply
        ? (zh ? @"通过本机身份验证后安排更新。当前版本会继续运行。" : @"After authentication, the update will be scheduled for next launch. The current version will keep running.")
        : (zh ? @"通过本机身份验证后只测试副本。生效前还需要你确认。" : @"After authentication, only the draft will be tested. Activation requires separate approval.");
    NSButton *confirm = [alert addButtonWithTitle:apply ? (zh ? @"安排下次启动生效" : @"Schedule for Next Launch") : (zh ? @"仅验证副本" : @"Test Copy Only")];
    NSButton *cancel = [alert addButtonWithTitle:zh ? @"取消" : @"Cancel"];

    NSMutableString *body = [NSMutableString string];
    if (baseHash) [body appendFormat:@"%@  %@\n%@  %@", zh ? @"基线" : @"Base", baseHash, zh ? @"源码" : @"Source", sourceDigest];
    else [body appendFormat:@"%@  %@", zh ? @"操作" : @"Change", sourceDigest];
    if (apply) [body appendFormat:@"\n%@  %@", zh ? @"制品" : @"Artifact", artifactHash];
    [body appendFormat:@"\n\n%@", diff];

    NSScrollView *scroll = [[NSScrollView alloc] initWithFrame:NSMakeRect(0.0, 0.0, 580.0, 280.0)];
    scroll.borderType = NSBezelBorder;
    scroll.hasVerticalScroller = YES;
    scroll.hasHorizontalScroller = YES;
    scroll.autohidesScrollers = NO;
    scroll.scrollerStyle = NSScrollerStyleLegacy;
    scroll.backgroundColor = [NSColor textBackgroundColor];
    [scroll setAccessibilityLabel:(zh ? @"变更审查内容" : @"Update review details")];
    NSSize contentSize = scroll.contentSize;
    NSTextView *text = [[NSTextView alloc] initWithFrame:NSMakeRect(0.0, 0.0, contentSize.width, contentSize.height)];
    text.editable = NO;
    text.selectable = YES;
    text.richText = NO;
    text.importsGraphics = NO;
    text.automaticLinkDetectionEnabled = NO;
    text.automaticDataDetectionEnabled = NO;
    text.continuousSpellCheckingEnabled = NO;
    text.drawsBackground = YES;
    text.backgroundColor = [NSColor textBackgroundColor];
    text.minSize = contentSize;
    text.maxSize = NSMakeSize(CGFLOAT_MAX, CGFLOAT_MAX);
    text.verticallyResizable = YES;
    text.horizontallyResizable = YES;
    text.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    text.textContainerInset = NSMakeSize(8.0, 8.0);
    text.textContainer.containerSize = NSMakeSize(CGFLOAT_MAX, CGFLOAT_MAX);
    text.textContainer.widthTracksTextView = NO;
    text.string = body;
    text.font = [NSFont monospacedSystemFontOfSize:12.0 weight:NSFontWeightRegular];
    text.textColor = [NSColor textColor];
    [text setAccessibilityLabel:(zh ? @"完整哈希与只读变更差异" : @"Full hashes and read-only diff")];
    scroll.documentView = text;

    alert.accessoryView = scroll;
    [alert layout];
    alert.window.defaultButtonCell = nil;
    confirm.keyEquivalent = @"";
    cancel.keyEquivalent = @"\033";
    alert.window.initialFirstResponder = text;
    return alert;
}

static void KuloSettingsReview(NSAlert *alert, BOOL undo, BOOL zh) {
    alert.alertStyle = NSAlertStyleWarning;
    alert.messageText = undo ? (zh ? @"撤回这次设置更改？" : @"Undo this settings change?")
                             : (zh ? @"允许 Agent 更改 Kulo 设置？" : @"Allow the agent to change Kulo settings?");
    alert.informativeText = undo
        ? (zh ? @"请核对下方原始改动。通过本机身份验证后将撤回这次更改。" : @"Review the original change below. Authentication will undo it.")
        : (zh ? @"通过本机身份验证后，只执行下列更改。" : @"Authentication authorizes only the changes below.");
    alert.buttons.firstObject.title = undo ? (zh ? @"确认撤回" : @"Undo Change") : (zh ? @"确认修改" : @"Apply Changes");
    [alert layout];
    alert.window.defaultButtonCell = nil;
    alert.buttons.firstObject.keyEquivalent = @"";
}

static NSString *KuloDecisionLabel(NSString *operation, BOOL zh) {
    if ([operation isEqualToString:@"device_update"]) return zh ? @"更新目标设备上的 Kulo" : @"Update Kulo on the Target Device";
    if ([operation isEqualToString:@"experiment"]) return zh ? @"仅运行本次对照" : @"Run This Comparison Only";
    if ([operation isEqualToString:@"schedule"]) return zh ? @"允许定期复盘" : @"Allow Recurring Reviews";
    if ([operation isEqualToString:@"adopt"]) return zh ? @"应用分拣策略" : @"Apply Sorting Policy";
    if ([operation isEqualToString:@"rollback"]) return zh ? @"撤回分拣策略" : @"Undo Sorting Policy";
    if ([operation isEqualToString:@"background"]) return zh ? @"允许潜意识模型处理" : @"Allow Background Inference";
    return nil;
}

static void KuloDecisionReview(NSAlert *alert, NSString *label, BOOL zh) {
    alert.alertStyle = NSAlertStyleWarning;
    alert.messageText = [label stringByAppendingString:zh ? @"？" : @"?"];
    alert.informativeText = zh ? @"请核对下方范围。通过本机身份验证后才会执行。取消后不会执行。"
                               : @"Check the scope below. Authentication authorizes this action. Cancel to leave things unchanged.";
    alert.buttons.firstObject.title = label;
    [alert layout];
    alert.window.defaultButtonCell = nil;
    alert.buttons.firstObject.keyEquivalent = @"";
}

static void KuloWebWithdrawalReview(NSAlert *alert, BOOL zh) {
    alert.messageText = zh ? @"撤回这次界面改动？" : @"Undo this interface change?";
    alert.informativeText = zh ? @"下一次启动将使用修改前的界面。当前对话不会中断。" :
        @"The next launch will use the previous interface. Your current conversation will stay open.";
    alert.buttons.firstObject.title = zh ? @"确认撤回" : @"Undo Change";
    [alert layout];
    alert.window.defaultButtonCell = nil;
    alert.buttons.firstObject.keyEquivalent = @"";
}

static void KuloSourceCopyReview(NSAlert *alert, BOOL restore, BOOL zh) {
    alert.alertStyle = NSAlertStyleWarning;
    alert.messageText = restore ? (zh ? @"撤回开发副本中的改动？" : @"Restore the original files in the development copy?")
                                : (zh ? @"将试验中的改动写入开发副本？" : @"Write the tested changes to the development copy?");
    alert.informativeText = zh ? @"请核对目录和差异。身份验证后只修改下列源文件，不会安装、重启或发布。" :
        @"Check the folder and changes. Authentication changes only these source files. No install, restart or publication.";
    alert.buttons.firstObject.title = restore ? (zh ? @"恢复原文件" : @"Restore Files") : (zh ? @"写入副本" : @"Write to Copy");
    [alert layout];
    alert.window.defaultButtonCell = nil;
    alert.buttons.firstObject.keyEquivalent = @"";
}
