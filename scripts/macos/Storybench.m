#import <AppKit/AppKit.h>

@interface StorybenchDelegate : NSObject <NSApplicationDelegate>
@property(nonatomic, strong) NSStatusItem *tray;
@property(nonatomic, strong) NSTask *server;
@property(nonatomic, strong) NSFileHandle *serverInput;
@property(nonatomic, copy) NSString *cli;
@property(nonatomic, copy) NSString *root;
@property(nonatomic, copy) NSString *port;
@property(nonatomic, copy) NSDictionary<NSString *, NSString *> *taskEnvironment;
@end

@implementation StorybenchDelegate

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    self.cli = [NSBundle.mainBundle.executablePath.stringByDeletingLastPathComponent
        stringByAppendingPathComponent:@"storybench"];
    NSDictionary *env = NSProcessInfo.processInfo.environment;
    NSString *home = env[@"HOME"] ?: NSHomeDirectory();
    NSString *root = env[@"STORYBENCH_ROOT"];
    self.root = root.length ? root : [home stringByAppendingPathComponent:@"Storybench"];
    if (![self.root hasPrefix:@"/"]) {
        self.root = [NSFileManager.defaultManager.currentDirectoryPath stringByAppendingPathComponent:self.root];
    }
    self.port = env[@"SC_DEV_PORT"] ?: @"4716";
    NSMutableDictionary *taskEnvironment = [env mutableCopy];
#if defined(__arm64__)
    NSString *brew = @"/opt/homebrew";
    NSString *alternateBrew = @"/usr/local";
#else
    NSString *brew = @"/usr/local";
    NSString *alternateBrew = @"/opt/homebrew";
#endif
    NSMutableArray *path = [NSMutableArray new];
    for (NSString *prefix in @[brew, alternateBrew]) {
        [path addObject:[prefix stringByAppendingPathComponent:@"opt/python@3.14/libexec/bin"]];
        [path addObject:[prefix stringByAppendingPathComponent:@"opt/python@3.14/bin"]];
    }

    NSString *current = [[home stringByAppendingPathComponent:@".local/share/storybench-next/current"]
        stringByResolvingSymlinksInPath];
    NSString *appPath = [self releaseText:current file:@"app-path"];
    NSString *bundledApp = NSBundle.mainBundle.bundlePath.stringByResolvingSymlinksInPath;
    if ([appPath.stringByResolvingSymlinksInPath isEqualToString:bundledApp]) {
        // Keep the CLI and its resources in one immutable managed release.
        NSString *installedCLI = [current stringByAppendingPathComponent:@"Storybench Next.app/Contents/MacOS/storybench"];
        if ([NSFileManager.defaultManager isExecutableFileAtPath:installedCLI]) {
            self.cli = installedCLI;
            NSString *runtime = [self releaseText:current file:@"runtime-path"];
            if (runtime.length) [path addObject:runtime];
        }
    }
    [path addObject:env[@"PATH"] ?: @"/usr/bin:/bin:/usr/sbin:/sbin"];
    taskEnvironment[@"PATH"] = [path componentsJoinedByString:@":"];
    taskEnvironment[@"PYTHONDONTWRITEBYTECODE"] = @"1";
    self.taskEnvironment = taskEnvironment;

    NSMenu *main = [NSMenu new];
    NSMenuItem *app = [NSMenuItem new];
    NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"Storybench Next"];
    [appMenu addItemWithTitle:@"Quit Storybench" action:@selector(terminate:) keyEquivalent:@"q"];
    app.submenu = appMenu;
    [main addItem:app];
    NSApp.mainMenu = main;

    NSMenu *menu = [[NSMenu alloc] initWithTitle:@"Storybench Next"];
    [menu addItemWithTitle:@"Open Storybench" action:@selector(openWorkspace:) keyEquivalent:@""].target = self;
    [menu addItemWithTitle:@"Show Library in Finder" action:@selector(showLibrary:) keyEquivalent:@""].target = self;
    [menu addItem:NSMenuItem.separatorItem];
    [menu addItemWithTitle:@"Quit Storybench" action:@selector(terminate:) keyEquivalent:@"q"].target = NSApp;
    self.tray = [NSStatusBar.systemStatusBar statusItemWithLength:NSVariableStatusItemLength];
    NSImage *mark = [NSImage imageNamed:@"StorybenchTemplate"];
    if (mark) {
        mark.template = YES;
        mark.size = NSMakeSize(20, 20);
        self.tray.button.image = mark;
    } else {
        self.tray.button.title = @"Storybench";
    }
    self.tray.button.toolTip = @"Storybench Next";
    self.tray.menu = menu;
    [self openWorkspace:nil];
}

- (NSString *)releaseText:(NSString *)release file:(NSString *)file {
    NSString *path = [release stringByAppendingPathComponent:file];
    NSString *text = [NSString stringWithContentsOfFile:path encoding:NSUTF8StringEncoding error:NULL];
    return [text stringByTrimmingCharactersInSet:NSCharacterSet.newlineCharacterSet];
}

- (BOOL)applicationShouldHandleReopen:(NSApplication *)application hasVisibleWindows:(BOOL)visible {
    [self openWorkspace:nil];
    return NO;
}

- (void)warning:(NSString *)title detail:(NSString *)detail {
    [NSApp activateIgnoringOtherApps:YES];
    NSAlert *alert = [NSAlert new];
    alert.alertStyle = NSAlertStyleWarning;
    alert.messageText = title;
    alert.informativeText = detail;
    [alert runModal];
}

- (void)showLibrary:(id)sender {
    NSURL *url = [NSURL fileURLWithPath:self.root isDirectory:YES];
    if (![NSWorkspace.sharedWorkspace openURL:url]) {
        [self warning:@"Couldn’t open the library" detail:self.root];
    }
}

- (NSTask *)task:(NSString *)command flags:(NSArray<NSString *> *)flags {
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:self.cli];
    task.environment = self.taskEnvironment;
    task.arguments = [@[command, @"--root", self.root, @"--port", self.port] arrayByAddingObjectsFromArray:flags];
    return task;
}

- (void)openWorkspace:(id)sender {
    NSTask *probe = [self task:@"probe" flags:@[]];
    NSPipe *reply = [NSPipe pipe];
    probe.standardOutput = reply;
    probe.standardError = reply;
    NSError *error;
    if (![probe launchAndReturnError:&error]) {
        [self warning:@"Storybench couldn’t open" detail:error.localizedDescription];
        if (!self.server.running) [NSApp terminate:nil];
        return;
    }
    NSData *bytes = [reply.fileHandleForReading readDataToEndOfFile];
    [probe waitUntilExit];
    NSString *output = [[[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding]
        stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (!probe.terminationStatus && [output isEqualToString:@"open"]) {
        NSString *url = [NSString stringWithFormat:@"http://127.0.0.1:%d", self.port.intValue];
        [NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:url]];
        return;
    }
    if (probe.terminationStatus || ![output isEqualToString:@"start"]) {
        [self warning:@"Storybench couldn’t open" detail:output.length ? output : @"The CLI did not return a probe result."];
        if (!self.server.running) [NSApp terminate:nil];
        return;
    }
    if (self.server.running) return;

    NSTask *server = [self task:@"serve" flags:@[@"--open", @"--shutdown-on-stdin-close"]];
    NSPipe *input = [NSPipe pipe];
    server.standardInput = input;
    __weak StorybenchDelegate *delegate = self;
    server.terminationHandler = ^(NSTask *task) {
        dispatch_async(dispatch_get_main_queue(), ^{
            StorybenchDelegate *owner = delegate;
            if (owner.server != task) return;
            owner.server = nil;
            [owner.serverInput closeFile];
            owner.serverInput = nil;
            [owner warning:@"Storybench stopped"
                    detail:@"To see details, run the bundled storybench CLI with serve --open in Terminal."];
            [NSApp terminate:nil];
        });
    };
    if (![server launchAndReturnError:&error]) {
        [self warning:@"Storybench couldn’t open" detail:error.localizedDescription];
        [NSApp terminate:nil];
        return;
    }
    self.server = server;
    self.serverInput = input.fileHandleForWriting;
}

- (void)applicationWillTerminate:(NSNotification *)notification {
    self.server = nil;
    [self.serverInput closeFile];
    self.serverInput = nil;
    [NSStatusBar.systemStatusBar removeStatusItem:self.tray];
}

@end

int main(void) {
    @autoreleasepool {
        __attribute__((objc_precise_lifetime)) StorybenchDelegate *delegate = [StorybenchDelegate new];
        NSApplication *app = NSApplication.sharedApplication;
        app.delegate = delegate;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        [app run];
    }
    return 0;
}
