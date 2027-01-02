// Built with the .NET Framework compiler included with Windows.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyProduct("Storybench")]
[assembly: System.Reflection.AssemblyCompany("AnJ Arch-Tech LLC")]

internal static class Storybench
{
    const string StopName = @"Local\StorybenchNext.Stop";
    const string MutexName = @"Local\StorybenchNext.Desktop";
    const int Port = 4716;
    const string Url = "http://127.0.0.1:4716/";

    static void Open(string target)
    {
        try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); }
        catch (Exception e) { MessageBox.Show(e.Message, "Storybench"); }
    }

    static string ResolveLibrary(string directory)
    {
        string library = Environment.GetEnvironmentVariable("STORYBENCH_ROOT");
        if (String.IsNullOrEmpty(library))
        {
            // Match the CLI and 3.19.0's os.homedir() on Windows.
            string home = Environment.GetEnvironmentVariable("USERPROFILE");
            if (String.IsNullOrEmpty(home))
                home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            library = Path.Combine(home, "Storybench");
        }
        return Path.GetFullPath(Path.Combine(directory, library));
    }

    [STAThread]
    static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        bool quiet = Array.IndexOf(args, "--no-open") >= 0;
        try
        {
            if (Array.IndexOf(args, "--quit") >= 0)
            {
                EventWaitHandle existing;
                if (EventWaitHandle.TryOpenExisting(StopName, out existing))
                    using (existing) existing.Set();
                return 0;
            }
            string directory = AppDomain.CurrentDomain.BaseDirectory;
            string library = ResolveLibrary(directory);
            string executable = Path.Combine(directory, @"app\storybench.exe");
            var timeout = Stopwatch.StartNew();
            while (timeout.ElapsedMilliseconds < 30000)
            {
                bool owner;
                using (var running = new Mutex(false, MutexName, out owner))
                {
                    if (owner)
                        using (var stop = new EventWaitHandle(false, EventResetMode.ManualReset, StopName))
                            return Run(executable, library, stop, quiet);
                }
                if (IsOpen(executable, library))
                {
                    if (!quiet) Open(Url);
                    return 0;
                }
                Thread.Sleep(150);
            }
            throw new TimeoutException("Storybench could not open the library.");
        }
        catch (Exception e)
        {
            if (!quiet) MessageBox.Show(e.Message, "Storybench could not start");
            return 1;
        }
    }

    static ProcessStartInfo Command(string executable, string library, string command)
    {
        // ProcessStartInfo on .NET Framework accepts a Windows command line.
        string quoted = "\"" + Regex.Replace(library, @"(\\*)(""|$)", match =>
            match.Groups[1].Value + match.Groups[1].Value +
                (match.Groups[2].Value.Length == 0 ? "" : "\\\"")) + "\"";
        return new ProcessStartInfo(executable, command + " --root " + quoted + " --port " + Port) {
            WorkingDirectory = Path.GetDirectoryName(executable),
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true
        };
    }

    static bool IsOpen(string executable, string library, bool starting = false)
    {
        var info = Command(executable, library, "probe");
        info.RedirectStandardOutput = true;
        using (var probe = Process.Start(info))
        {
            var output = probe.StandardOutput.ReadToEndAsync();
            string error = probe.StandardError.ReadToEnd().Trim();
            probe.WaitForExit();
            if (probe.ExitCode != 0)
            {
                // The core binds before plugin refresh and the library sweep.
                // Only an owned child's readiness check may retry a busy port.
                if (starting) return false;
                throw new InvalidOperationException(error.Length > 0 ? error : "Storybench could not check the library.");
            }
            return output.Result.Trim() == "open";
        }
    }

    static bool WaitForServer(string executable, string library, Process child, EventWaitHandle stop)
    {
        var timeout = Stopwatch.StartNew();
        while (timeout.ElapsedMilliseconds < 30000)
        {
            if (stop.WaitOne(0) || child.HasExited) return false;
            if (IsOpen(executable, library, true))
                return !child.HasExited && !stop.WaitOne(0);
            if (child.HasExited || stop.WaitOne(150)) return false;
        }
        throw new TimeoutException("Storybench could not open the library.");
    }

    static int Run(string executable, string library, EventWaitHandle stop, bool quiet)
    {
        if (IsOpen(executable, library))
        {
            if (!quiet) Open(Url);
            return 0;
        }
        var info = Command(executable, library, "serve --shutdown-on-stdin-close");
        info.RedirectStandardInput = true;
        using (var self = Process.GetCurrentProcess())
            info.EnvironmentVariables["STORYBENCH_TRAY_PID"] = self.Id.ToString();

        using (var child = Process.Start(info))
        using (var menu = new ContextMenuStrip())
        using (var tray = new NotifyIcon())
        using (var timer = new System.Windows.Forms.Timer())
        {
            string lastError = "";
            child.ErrorDataReceived += (s, e) => { if (!String.IsNullOrWhiteSpace(e.Data)) lastError = e.Data; };
            child.BeginErrorReadLine();
            try
            {
                if (WaitForServer(executable, library, child, stop))
                {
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
                    if (!quiet) Open(Url);
                    Application.Run();
                }
            }
            finally
            {
                tray.Visible = false;
                if (!child.HasExited) child.StandardInput.Close();
                child.WaitForExit();
            }
            if (child.ExitCode != 0 && !quiet)
                MessageBox.Show(lastError.Length > 0 ? lastError : "Check the library folder and try again.",
                    "Storybench could not start");
            return child.ExitCode;
        }
    }
}
