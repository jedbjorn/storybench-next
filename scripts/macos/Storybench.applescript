use framework "Foundation"
use framework "AppKit"
use scripting additions

-- Keep ownership of exactly the server started from this Dock icon.
property serverTask : missing value
property trayItem : missing value

on run
    my installTray()
    my showWorkspace()
end run

on reopen
    my showWorkspace()
end reopen

on installTray()
    if my trayItem is not missing value then return
    set trayMenu to current application's NSMenu's alloc()'s initWithTitle:"Storybench Next"
    set openItem to trayMenu's addItemWithTitle:"Open Storybench" action:"openWorkspace:" keyEquivalent:""
    openItem's setTarget:me
    set libraryItem to trayMenu's addItemWithTitle:"Show Library in Finder" action:"showLibrary:" keyEquivalent:""
    libraryItem's setTarget:me
    trayMenu's addItem:(current application's NSMenuItem's separatorItem())
    set quitItem to trayMenu's addItemWithTitle:"Quit Storybench" action:"quitStorybench:" keyEquivalent:"q"
    quitItem's setTarget:me

    set bar to current application's NSStatusBar's systemStatusBar()
    set my trayItem to bar's statusItemWithLength:(current application's NSVariableStatusItemLength)
    set trayButton to my trayItem's |button|()
    set mark to current application's NSImage's imageNamed:"StorybenchTemplate"
    if mark is missing value then
        trayButton's setTitle:"Storybench"
    else
        mark's setTemplate:true
        mark's setSize:{20, 20}
        trayButton's setImage:mark
    end if
    trayButton's setToolTip:"Storybench Next"
    my trayItem's setMenu:trayMenu
end installTray

on openWorkspace:sender
    my showWorkspace()
end openWorkspace:

on showLibrary:sender
    try
        set libraryPath to (POSIX path of (path to home folder)) & "Storybench"
        do shell script ("/usr/bin/open " & quoted form of libraryPath)
    on error messageText
        display alert "Couldn’t open the library" message messageText as warning
    end try
end showLibrary:

on quitStorybench:sender
    quit
end quitStorybench:

on showWorkspace()
    try
        set homePath to POSIX path of (path to home folder)
        set cliPath to homePath & ".local/bin/storybench-next"
        set actionName to do shell script (quoted form of cliPath & " --mac-probe")
        if actionName is "open" then
            do shell script "/usr/bin/open http://127.0.0.1:4716"
        else if actionName is "start" and not my runningServer() then
            set newTask to current application's NSTask's alloc()'s init()
            newTask's setLaunchPath:cliPath
            newTask's setArguments:{"serve", "--open", "--port", "4716", "--root", homePath & "Storybench"}
            newTask's |launch|()
            set my serverTask to newTask
        end if
    on error messageText
        display alert "Storybench couldn’t open" message messageText as warning
        if not my runningServer() then quit
    end try
end showWorkspace

on runningServer()
    if my serverTask is missing value then return false
    return (my serverTask's isRunning()) as boolean
end runningServer

on idle
    if my serverTask is not missing value and not my runningServer() then
        set my serverTask to missing value
        display alert "Storybench stopped" message "To see details, run ~/.local/bin/storybench-next --open in Terminal." as warning
        quit
    end if
    return 3
end idle

on quit
    if my trayItem is not missing value then
        current application's NSStatusBar's systemStatusBar()'s removeStatusItem:(my trayItem)
        set my trayItem to missing value
    end if
    if my runningServer() then my serverTask's terminate()
    set my serverTask to missing value
    continue quit
end quit
