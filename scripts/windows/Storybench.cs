// Built with the .NET Framework compiler included with Windows.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyProduct("Storybench")]
[assembly: System.Reflection.AssemblyCompany("AnJ Arch-Tech LLC")]

internal static class Storybench
{
    const string StopName = @"Local\StorybenchNext.Stop";
    const string Url = "http://127.0.0.1:4716/";

    static void Open(string target)
    {
        try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); }
        catch (Exception e) { MessageBox.Show(e.Message, "Storybench"); }
    }

    [STAThread]
    static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        try
        {
            if (Array.IndexOf(args, "--quit") >= 0)
            {
                EventWaitHandle existing;
                if (EventWaitHandle.TryOpenExisting(StopName, out existing))
                    using (existing) existing.Set();
                return 0;
            }
            using (var running = new Mutex(false, @"Local\StorybenchNext.Desktop"))
            using (var stop = new EventWaitHandle(false, EventResetMode.ManualReset, StopName))
                return Run(stop, Array.IndexOf(args, "--no-open") >= 0);
        }
        catch (Exception e)
        {
            MessageBox.Show(e.Message, "Storybench could not start");
            return 1;
        }
    }

    static int Run(EventWaitHandle stop, bool quiet)
    {
        string home = AppDomain.CurrentDomain.BaseDirectory;
        string library = Environment.GetEnvironmentVariable("STORYBENCH_ROOT");
        if (String.IsNullOrEmpty(library))
            library = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Storybench");
        var info = new ProcessStartInfo(Path.Combine(home, @"runtime\node.exe"),
            @"app\scripts\windows\desktop.js" + (quiet ? " --no-open" : "")) {
            WorkingDirectory = home, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardError = true
        };
        info.EnvironmentVariables["NODE_NO_WARNINGS"] = "1";
        using (var child = Process.Start(info))
        using (var menu = new ContextMenuStrip())
        using (var tray = new NotifyIcon())
        using (var timer = new System.Windows.Forms.Timer())
        {
            string lastError = "";
            child.ErrorDataReceived += (s, e) => { if (!String.IsNullOrWhiteSpace(e.Data)) lastError = e.Data; };
            child.BeginErrorReadLine();
            tray.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            tray.Text = "Storybench Next";
            tray.DoubleClick += (s, e) => Open(Url);
            menu.Items.Add("Open Storybench", null, (s, e) => Open(Url));
            menu.Items.Add("Show library", null, (s, e) => Open(library));
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Quit Storybench", null, (s, e) => stop.Set());
            tray.ContextMenuStrip = menu;
            tray.Visible = true;
            timer.Interval = 250;
            timer.Tick += (s, e) => {
                if (stop.WaitOne(0) || child.HasExited) Application.ExitThread();
            };
            timer.Start();
            Application.Run();
            tray.Visible = false;
            if (!child.HasExited) child.StandardInput.Close();
            child.WaitForExit();
            if (child.ExitCode != 0 && !quiet)
                MessageBox.Show(lastError.Length > 0 ? lastError : "Check the library folder and try again.",
                    "Storybench could not start");
            return child.ExitCode;
        }
    }
}
