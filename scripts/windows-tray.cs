using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Windows.Forms;

static class WindowsTray
{
    static void Log(string message)
    {
        try
        {
            var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".mochimono");
            Directory.CreateDirectory(dir);
            var path = Path.Combine(dir, "tray.log");
            if (File.Exists(path) && new FileInfo(path).Length > 65536) File.WriteAllText(path, "");
            File.AppendAllText(path, DateTime.UtcNow.ToString("o") + " " + message + Environment.NewLine);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    [STAThread]
    static void Main()
    {
        try
        {
            Application.ThreadException += (sender, e) => { Log(e.Exception.ToString()); ShowError(e.Exception.Message); };
            Application.EnableVisualStyles();
            bool first;
            using (var open = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\Mochimono.Agent.Open"))
            using (var instance = new Mutex(true, @"Local\Mochimono.Agent.Tray", out first))
            {
                if (first) Run(open);
                else open.Set();
            }
        }
        catch (Exception error)
        {
            Log(error.ToString());
            ShowError(error.Message);
        }
    }

    static void Run(EventWaitHandle open)
    {
        const string readyPrefix = "Mochimono Agent: ";
        const string openPage = "/?page=files";
        var root = AppDomain.CurrentDomain.BaseDirectory;
        var start = new ProcessStartInfo(Path.Combine(root, "runtime", "node.exe"), "agent-entry.js")
        {
            WorkingDirectory = root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        start.EnvironmentVariables["MOCHIMONO_NO_OPEN"] = "1";
        start.EnvironmentVariables["MOCHIMONO_TRAY"] = "1";

        using (var agent = Process.Start(start))
        try
        {
            Log("Tray started Agent PID " + agent.Id);
            Uri ready = null;
            agent.OutputDataReceived += (sender, e) => {
                Uri url;
                if (e.Data != null && e.Data.StartsWith(readyPrefix, StringComparison.Ordinal) &&
                    Uri.TryCreate(e.Data.Substring(readyPrefix.Length), UriKind.Absolute, out url) && url.Scheme == "http")
                    Interlocked.Exchange(ref ready, url);
            };
            var errors = new System.Text.StringBuilder();
            agent.ErrorDataReceived += (sender, e) => {
                if (e.Data == null) return;
                if (e.Data.StartsWith("[job] ", StringComparison.Ordinal)) { Log(e.Data); return; }
                lock (errors)
                {
                    errors.AppendLine(e.Data);
                    if (errors.Length > 2048) errors.Remove(0, errors.Length - 2048);
                }
            };
            agent.BeginOutputReadLine();
            agent.BeginErrorReadLine();

            var startup = Stopwatch.StartNew();
            string pendingPage = openPage;
            string failure = null;
            using (var icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath))
            using (var menu = new ContextMenuStrip())
            using (var tray = new NotifyIcon { Icon = icon, Text = "Mochimono (starting)", ContextMenuStrip = menu })
            using (var timer = new System.Windows.Forms.Timer { Interval = 200 })
            {
                menu.Items.Add("Open", null, (sender, e) => pendingPage = openPage);
                menu.Items.Add("Backup", null, (sender, e) => pendingPage = "/?page=storage");
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add("Quit", null, (sender, e) => { Log("Tray Quit selected"); Application.ExitThread(); });
                tray.DoubleClick += (sender, e) => pendingPage = openPage;
                tray.Visible = true;

                timer.Tick += (sender, e) => {
                    if (agent.HasExited)
                    {
                        // Worker processes may still hold the output pipes open.
                        failure = "The Agent stopped (exit code " + agent.ExitCode + ").";
                        string detail;
                        lock (errors) detail = errors.ToString().Trim();
                        if (detail.Length > 0) failure += "\n\n" + detail;
                        Log(failure);
                        Application.ExitThread();
                        return;
                    }
                    if (open.WaitOne(0)) pendingPage = openPage;
                    var url = Volatile.Read(ref ready);
                    if (url == null)
                    {
                        if (startup.Elapsed.TotalSeconds >= 60)
                        {
                            failure = "The Agent did not start. Check whether another Agent is already running.";
                            Application.ExitThread();
                        }
                        return;
                    }
                    tray.Text = "Mochimono";
                    if (pendingPage == null) return;
                    var page = new Uri(url, pendingPage).AbsoluteUri;
                    pendingPage = null;
                    try { Process.Start(new ProcessStartInfo(page) { UseShellExecute = true }); }
                    catch (Exception error) { ShowError(error.Message); }
                };
                timer.Start();
                Application.Run();
            }
            if (failure != null) ShowError(failure);
        }
        finally
        {
            Log(agent.HasExited ? "Tray closing after Agent exit" : "Tray closing a running Agent");
            // The same pipe closes if the launcher is terminated.
            agent.StandardInput.Close();
            if (!agent.WaitForExit(3000))
            {
                try { agent.Kill(); }
                catch (InvalidOperationException) { if (!agent.HasExited) throw; }
                agent.WaitForExit();
            }
        }
    }

    static void ShowError(string message)
    {
        MessageBox.Show(message, "Mochimono", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }
}
