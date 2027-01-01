using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using State = System.Collections.Generic.Dictionary<string, object>;

[assembly: AssemblyTitle(LauncherText.AppNameEn + " Launcher")]
[assembly: AssemblyProduct(LauncherText.AppNameEn)]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyFileVersion("1.0.0.0")]

internal static class Launcher
{
    private const string RollbackZh = "新版本启动失败，也没有可回退的版本。将继续尝试启动，仍无法启动时请从发布页重新下载。"; // i18n-keep: launcher.rolled_back_failed 原生对话框
    private const string RollbackEn = "The new version failed to start and no previous version is available. " + LauncherText.AppNameEn + " will try again. If it still fails, download it again from the releases page.";
    private const int ApplyWaitMs = 15000;
    private const int ApplyPollMs = 250;
    private static readonly int LauncherVersion = typeof(Launcher).Assembly.GetName().Version.Major;

    [STAThread]
    private static int Main(string[] args)
    {
        return Run(args, ShowDialog, Thread.Sleep, new List<string>());
    }

    private static void ShowDialog(string key)
    {
        string lang = CultureInfo.InstalledUICulture.TwoLetterISOLanguageName;
        if (lang == "ja" && LauncherText.AppNameJa.Length != 0)
        {
            MessageBox.Show(key == "launcher.rolled_back_failed" ? LauncherText.RollbackJa : LauncherText.NoVersionJa,
                LauncherText.AppNameJa, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        bool chinese = lang == "zh";
        MessageBox.Show(DialogMessage(key, chinese), DialogTitle(chinese), MessageBoxButtons.OK, MessageBoxIcon.Error);
    }

    internal static string DialogTitle(bool chinese) { return chinese ? LauncherText.AppNameZh : LauncherText.AppNameEn; }

    internal static string DialogMessage(string key, bool chinese)
    {
        if (key == "launcher.rolled_back_failed" && LauncherText.ProductId.Length != 0)
            return chinese ? LauncherText.RollbackZh : LauncherText.RollbackEn;
        return key == "launcher.rolled_back_failed" ? (chinese ? RollbackZh : RollbackEn)
                                                  : (chinese ? LauncherText.NoVersionZh : LauncherText.NoVersionEn);
    }

    internal static int Run(string[] args, Action<string> dialog, Action<int> readDelay, List<string> rows,
        Func<string, bool> appRunning = null)
    {
        // csc targets Framework 4.x, whose legacy path switches default to on.
        AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
        AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
        try
        {
            string root = Path.GetDirectoryName(LongPath(typeof(Launcher).Assembly.Location));
            using (var sha = SHA256.Create())
            using (var gate = new Mutex(false, @"Local\Juzi.Launcher." +
                Convert.ToBase64String(sha.ComputeHash(Encoding.UTF8.GetBytes(root.ToUpperInvariant())))))
            {
                try { gate.WaitOne(); }
                catch (AbandonedMutexException) { }
                try { if (Launch(root, args, dialog, readDelay, rows, appRunning ?? AppRunning)) return 0; }
                finally { gate.ReleaseMutex(); }
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (Win32Exception) { }

        dialog("launcher.no_version");
        return 1;
    }

    private static bool Launch(string root, string[] args, Action<string> dialog, Action<int> readDelay, List<string> rows,
        Func<string, bool> appRunning)
    {
        bool apply = args.Contains("--apply-pending"), rollback = args.Contains("--previous");
        var forwarded = args.Where(arg => arg != "--apply-pending" && arg != "--previous").ToList();
        bool running = appRunning(root);
        if (apply && running)
        {
            var elapsed = Stopwatch.StartNew();
            while (running && elapsed.ElapsedMilliseconds < ApplyWaitMs)
            {
                int remaining = ApplyWaitMs - (int)elapsed.ElapsedMilliseconds;
                if (remaining <= 0) break;
                Thread.Sleep(Math.Min(ApplyPollMs, remaining));
                running = appRunning(root);
            }
            if (running) forwarded.Add("--update-apply-deferred");
        }

        // An exiting app can commit state during the first scan or while we wait.
        string file = Path.Combine(root, ".update", "state.json");
        State state = PortableState.Parse(ReadWithRetry(file, readDelay));
        var versions = ReadVersions(root);
        var ordered = PortableState.OrderVersions(versions.Keys);
        bool recover = state == null;
        if (recover) state = PortableState.Recover(ordered, LauncherVersion);
        if (state == null) return false;

        if (!running && !forwarded.Contains("--quit"))
        {
            if (recover)
            {
                rows.Add("L0");
                if (!TryWriteState(file, state)) return false;
            }
            var transitionArgs = new List<string>();
            State post = PortableState.Advance(state, ordered, rollback, LauncherVersion, transitionArgs, dialog, rows);
            if (post == null) return false;
            if (!PortableState.Same(state, post) && !TryWriteState(file, post))
            {
                // Only defer a new trial if the committed version can run without trial accounting.
                string current = PortableState.Text(state, "current");
                if (!versions.ContainsKey(current) || PortableState.Get(state, "trial") != null ||
                    PortableState.Get(post, "trial") == null || PortableState.Text(post, "current") == current)
                    return false;
                forwarded.Add("--update-apply-deferred");
            }
            else
            {
                state = post;
                forwarded.AddRange(transitionArgs);
            }
        }

        string exe;
        if (!versions.TryGetValue(PortableState.Text(state, "current"), out exe)) return false;
        exe = LongPath(exe);
        using (Process.Start(new ProcessStartInfo(exe, string.Join(" ", forwarded.Select(QuoteArgument)))
        {
            WorkingDirectory = Path.GetDirectoryName(exe),
            UseShellExecute = false
        })) { }
        return true;
    }

    private static string ReadWithRetry(string file, Action<int> delay)
    {
        for (int attempt = 1; ; attempt++)
        {
            try
            {
                using (var stream = File.OpenRead(file))
                {
                    if (stream.Length > PortableState.MaxStateBytes) return null;
                    var bytes = new byte[PortableState.MaxStateBytes + 1];
                    int length = 0;
                    while (length < bytes.Length)
                    {
                        int count = stream.Read(bytes, length, bytes.Length - length);
                        if (count == 0) break;
                        length += count;
                    }
                    return length <= PortableState.MaxStateBytes ? Encoding.UTF8.GetString(bytes, 0, length) : null;
                }
            }
            catch (FileNotFoundException) { return null; }
            catch (DirectoryNotFoundException) { return null; }
            catch (IOException) { if (attempt == 5) throw; }
            catch (UnauthorizedAccessException) { if (attempt == 5) throw; }
            delay(200);
        }
    }

    private static bool TryWriteState(string file, State state)
    {
        // Encode the exact file contents (including the newline) before touching the disk.
        byte[] bytes = new UTF8Encoding(false, true).GetBytes(PortableState.Json.Serialize(state) + "\n");
        if (bytes.Length > PortableState.MaxStateBytes) return false;

        Directory.CreateDirectory(Path.GetDirectoryName(file));
        string temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllBytes(temp, bytes);
            if (File.Exists(file)) File.Replace(temp, file, null, ignoreMetadataErrors: true);
            else File.Move(temp, file);
        }
        finally { File.Delete(temp); }
        return true;
    }

    private static Dictionary<string, string> ReadVersions(string root)
    {
        var versions = new Dictionary<string, string>(StringComparer.Ordinal);
        if (LauncherText.ProductId.Length != 0)
        {
            string marker = Path.Combine(root, "covekin-root.json");
            if (IsLink(marker) || new FileInfo(marker).Length > 4096) return versions;
            State product;
            try { product = new JavaScriptSerializer().Deserialize<State>(File.ReadAllText(marker)); }
            catch (ArgumentException) { return versions; }
            catch (InvalidOperationException) { return versions; }
            if (product == null || !Object.Equals(PortableState.Get(product, "format"), 1) ||
                PortableState.Text(product, "market") != "overseas" ||
                PortableState.Text(product, "product") != LauncherText.ProductId ||
                PortableState.Text(product, "roleId") != LauncherText.RoleId ||
                PortableState.Text(product, "exe") + ".exe" != LauncherText.ExeName) return versions;
        }
        foreach (string directory in Directory.EnumerateDirectories(root, "app-*"))
        {
            string version = PortableState.DirectoryVersion(Path.GetFileName(directory));
            if (version == null) continue;
            string exe = Path.Combine(directory, LauncherText.ExeName);
            string marker = Path.Combine(directory, ".complete");
            if (!IsLink(directory) && File.Exists(exe) && File.Exists(marker) && !IsLink(exe) && !IsLink(marker) &&
                (LauncherText.ProductId.Length == 0 || MatchesProduct(directory, version, marker)))
                versions.Add(version, exe);
        }
        return versions;
    }

    // Independent trials have no download source. A mixed/incomplete local copy cannot
    // enter a trial or be chosen as a rollback, even when someone copied .complete too.
    private static bool MatchesProduct(string directory, string version, string marker)
    {
        try
        {
            if (new FileInfo(marker).Length > 2048) return false;
            string[] fields = File.ReadAllLines(marker);
            if ((fields.Length != 7 && fields.Length != 8) || fields[0] != LauncherText.ProductId ||
                fields[1] != LauncherText.RoleId || fields[2] != version) return false;
            string resources = Path.Combine(directory, "resources");
            string bundle = Path.Combine(resources, "independent");
            if (IsLink(resources) || IsLink(bundle) || IsLink(Path.Combine(bundle, "packs"))) return false;
            string[] files = { Path.Combine(directory, LauncherText.ExeName), Path.Combine(resources, "app.asar"),
                Path.Combine(bundle, "cards.json"), Path.Combine(bundle, "packs", LauncherText.RoleId + ".dpet"),
                Path.Combine(bundle, "collection.json") };
            if (File.Exists(files[4]) != (fields.Length == 8)) return false;
            using (var sha = new SHA256CryptoServiceProvider())
                for (int i = 0; i < fields.Length - 3; i++)
                {
                    if (IsLink(files[i])) return false;
                    using (var stream = File.OpenRead(files[i]))
                    {
                        string actual = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
                        if (actual != fields[i + 3]) return false;
                    }
                }
            return true;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    private static bool IsLink(string file)
    {
        try { return (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0; }
        catch (FileNotFoundException) { return true; }
        catch (DirectoryNotFoundException) { return true; }
    }

    private static bool AppRunning(string root)
    {
        string prefix = root.TrimEnd('\\') + "\\";
        Process[] processes = Process.GetProcesses();
        try
        {
            var buffer = new StringBuilder(32768);
            foreach (Process process in processes)
            {
                string path = ProcessPath(process.Id, buffer);
                if (path == null || !path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) continue;
                int end = path.IndexOf('\\', prefix.Length);
                if (end >= 0 && PortableState.DirectoryVersion(path.Substring(prefix.Length, end - prefix.Length)) != null)
                    return true;
            }
            return false;
        }
        finally { foreach (Process process in processes) process.Dispose(); }
    }

    internal static string ProcessPath(int pid, StringBuilder buffer)
    {
        const uint queryLimitedInformation = 0x1000;
        IntPtr handle = OpenProcess(queryLimitedInformation, false, pid);
        if (handle == IntPtr.Zero) return null;
        try
        {
            int length = buffer.Capacity;
            return QueryFullProcessImageNameW(handle, 0, buffer, ref length) ? buffer.ToString() : null;
        }
        finally { CloseHandle(handle); }
    }

    private static string LongPath(string path)
    {
        var buffer = new StringBuilder(32768);
        uint size = GetLongPathNameW(path, buffer, (uint)buffer.Capacity);
        if (size == 0 || size >= buffer.Capacity) throw new Win32Exception();
        return buffer.ToString();
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, int processId);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder path, ref int length);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern uint GetLongPathNameW(string path, StringBuilder longPath, uint capacity);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private static string QuoteArgument(string arg)
    {
        // Windows argv parsing treats backslashes before a quote as escapes.
        var quoted = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\') { slashes++; continue; }
            quoted.Append('\\', c == '"' ? 2 * slashes + 1 : slashes).Append(c);
            slashes = 0;
        }
        return quoted.Append('\\', 2 * slashes).Append('"').ToString();
    }
}

internal static class PortableState
{
    internal const int MaxStateBytes = 128 * 1024;
    private const int MaxCleanupEntries = 256;
    internal static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly Regex Version = new Regex(@"\A(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}\z");
    private static readonly Regex Sha256 = new Regex(@"\A[a-f0-9]{64}\z");
    private static readonly string[] Used = { "current", "previous", "pending", "failedVersion" };
    private static readonly string[] Fields = {
        "format", "current", "previous", "pending", "pendingKind", "trial", "failedVersion",
        "highestSeen", "highestSeenSha256", "launcherVersion", "cleanup"
    };
    private static readonly string[] StateFields = Fields.Concat(new[] { "cleanupDeferred", "updateSources" }).ToArray();
    private static readonly string[] TrialFields = { "version", "attempts" };

    internal static bool IsVersion(object value)
    {
        return value is string && ((string)value).Length <= 64 && Version.IsMatch((string)value);
    }

    internal static int CompareVersions(string left, string right)
    {
        string[] a = left.Split('.'), b = right.Split('.');
        for (int i = 0; i < a.Length; i++)
        {
            int result = a[i].Length.CompareTo(b[i].Length);
            if (result == 0) result = string.CompareOrdinal(a[i], b[i]);
            if (result != 0) return result;
        }
        return 0;
    }

    internal static string DirectoryVersion(string name)
    {
        if (!name.StartsWith("app-", StringComparison.Ordinal)) return null;
        string version = name.Substring(4);
        return IsVersion(version) ? version : null;
    }

    internal static string[] OrderVersions(IEnumerable<string> versions)
    {
        return versions.OrderByDescending(v => v, Comparer<string>.Create(CompareVersions)).ToArray();
    }

    internal static object Get(State state, string key)
    {
        object value;
        return state.TryGetValue(key, out value) ? value : null;
    }

    internal static string Text(State state, string key) { return Get(state, key) as string; }

    private static bool Integer(object value)
    {
        if (!(value is int || value is long || value is decimal || value is double)) return false;
        double number = Convert.ToDouble(value, CultureInfo.InvariantCulture);
        return number >= 0 && number <= 9007199254740991d && Math.Truncate(number) == number;
    }

    private static double Number(object value) { return Convert.ToDouble(value, CultureInfo.InvariantCulture); }
    private static bool Digest(object value) { return value is string && Sha256.IsMatch((string)value); }
    private static bool Kind(object value) { return value == null || Equals(value, "update") || Equals(value, "manual"); }

    private static bool Valid(State state)
    {
        if (state == null || !Fields.All(state.ContainsKey) ||
            !Integer(state["format"]) || Number(state["format"]) != 1 ||
            !IsVersion(state["current"]) || !Kind(state["pendingKind"]) || !Integer(state["launcherVersion"]))
            return false;
        if (new[] { "previous", "pending", "failedVersion", "highestSeen" }
            .Any(field => state[field] != null && !IsVersion(state[field]))) return false;
        if (state["highestSeenSha256"] != null && !Digest(state["highestSeenSha256"])) return false;
        var cleanup = state["cleanup"] as IList;
        if (cleanup == null || cleanup.Count > MaxCleanupEntries || !cleanup.Cast<object>().All(IsVersion) ||
            (state.ContainsKey("cleanupDeferred") && !Equals(state["cleanupDeferred"], true))) return false;
        var trial = state["trial"] as State;
        return state["trial"] == null || (trial != null && IsVersion(Get(trial, "version")) && Integer(Get(trial, "attempts")));
    }

    // JavaScriptSerializer accepts some non-JSON tokens and treats __type and
    // escaped /Date(...)/ specially. Require JSON tokens and prefix quoted ones
    // so both reserved forms arrive as ordinary data.
    private static readonly Regex Token = new Regex(
        @"\G(?:[ \t\r\n]+|(?<string>""(?:[^""\\\x00-\x1f]|\\(?:[""\\/bfnrt]|u[0-9a-fA-F]{4}))*"")|" +
        @"(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)(?=[ \t\r\n,\]}]|\z)|[{}\[\],:])");

    internal static object Decode(string text)
    {
        var escaped = new StringBuilder(text.Length);
        for (int offset = 0; offset < text.Length; )
        {
            Match token = Token.Match(text, offset);
            if (!token.Success) throw new ArgumentException("Invalid JSON token");
            if (token.Groups["string"].Success) escaped.Append("\"_").Append(text, offset + 1, token.Length - 1);
            else escaped.Append(text, offset, token.Length);
            offset += token.Length;
        }
        return Unprefix(Json.DeserializeObject(escaped.ToString()));
    }

    private static object Unprefix(object value)
    {
        var record = value as State;
        if (record != null)
            return record.ToDictionary(pair => UnprefixText(pair.Key), pair => Unprefix(pair.Value));
        var array = value as object[];
        if (array != null) return array.Select(Unprefix).ToArray();
        var str = value as string;
        return str == null ? value : UnprefixText(str);
    }

    private static string UnprefixText(string value)
    {
        if (!value.StartsWith("_", StringComparison.Ordinal)) throw new ArgumentException("Expected a JSON string token");
        return value.Substring(1);
    }

    internal static State Parse(string text)
    {
        if (text == null || Encoding.UTF8.GetByteCount(text) > MaxStateBytes) return null;
        try
        {
            if (text.StartsWith("\uFEFF", StringComparison.Ordinal)) text = text.Substring(1);
            var state = Decode(text) as State;
            return Valid(state) ? state : null;
        }
        catch (ArgumentException) { return null; }
        catch (InvalidOperationException) { return null; }
        catch (FormatException) { return null; }
        catch (OverflowException) { return null; }
    }

    internal static State Recover(string[] ordered, int launcherVersion)
    {
        if (ordered.Length == 0) return null;
        var state = new State {
            { "format", 1 }, { "current", ordered[0] }, { "previous", ordered.ElementAtOrDefault(1) },
            { "pending", null }, { "pendingKind", null }, { "trial", null }, { "failedVersion", null },
            { "highestSeen", ordered[0] }, { "highestSeenSha256", null },
            { "launcherVersion", launcherVersion }
        };
        SetCleanup(state, ordered.Skip(2));
        return state;
    }

    internal static State Advance(State pre, string[] ordered, bool rollback, int launcherVersion,
        List<string> args, Action<string> dialog, List<string> rows)
    {
        var post = new State(pre);
        var legal = new HashSet<string>(ordered);
        string previous = Text(pre, "previous");
        if (rollback && legal.Contains(previous))
        {
            rows.Add("A1");
            post["pending"] = previous;
            post["pendingKind"] = "manual";
        }
        else if (rollback)
        {
            rows.Add("A2");
            args.Add("--update-no-previous");
        }

        string pending = Text(post, "pending"), kind = Text(post, "pendingKind");
        if (pending != null && legal.Contains(pending) && kind == "manual")
        {
            rows.Add("B1");
            post["failedVersion"] = post["current"];
            Select(post, pending);
            ClearPending(post);
        }
        else if (pending != null && legal.Contains(pending) && kind == "update")
        {
            rows.Add("B2");
            post["previous"] = post["current"];
            post["current"] = pending;
            post["trial"] = new State { { "version", pending }, { "attempts", 0 } };
            ClearPending(post);
        }
        else if (pending != null && !legal.Contains(pending))
        {
            rows.Add("B3");
            ClearPending(post);
            args.Add("--update-pending-invalid");
        }

        var trial = post["trial"] as State;
        string current = Text(post, "current");
        previous = Text(post, "previous");
        if (trial != null)
        {
            double attempts = Number(trial["attempts"]) + 1;
            if (Text(trial, "version") != current)
            {
                rows.Add("C4");
                post["trial"] = null;
            }
            else if (attempts < 3)
            {
                rows.Add("C1");
                var counted = new State(trial);
                counted["attempts"] = (int)attempts;
                post["trial"] = counted;
            }
            else if (legal.Contains(previous))
            {
                rows.Add("C2");
                post["failedVersion"] = current;
                Select(post, previous);
                args.Add("--update-rolled-back=" + current);
            }
            else
            {
                rows.Add("C3");
                post["trial"] = null;
                dialog("launcher.rolled_back_failed");
            }
        }

        previous = Text(post, "previous");
        if (legal.Contains(Text(post, "current")))
        {
            rows.Add("D1");
            if (!legal.Contains(previous)) post["previous"] = null;
        }
        else if (legal.Contains(previous))
        {
            rows.Add("D2");
            Select(post, previous);
        }
        else
        {
            rows.Add("D3");
            string failed = Text(post, "failedVersion");
            string best = ordered.FirstOrDefault(v => v != failed) ?? ordered.FirstOrDefault();
            if (best == null) return null;
            Select(post, best);
        }
        post["launcherVersion"] = launcherVersion;
        var inUse = new HashSet<string>(UsedVersions(post));
        var cleanup = ((IList)pre["cleanup"]).Cast<string>().Concat(UsedVersions(pre));
        if (Equals(Get(pre, "cleanupDeferred"), true)) cleanup = cleanup.Concat(ordered);
        SetCleanup(post, cleanup.Distinct().Where(v => !inUse.Contains(v)));
        return post;
    }

    private static void SetCleanup(State state, IEnumerable<string> cleanup)
    {
        var batch = cleanup.Take(MaxCleanupEntries + 1).ToArray();
        state["cleanup"] = batch.Take(MaxCleanupEntries).ToArray();
        if (batch.Length > MaxCleanupEntries) state["cleanupDeferred"] = true;
        else state.Remove("cleanupDeferred");
    }

    private static IEnumerable<string> UsedVersions(State state)
    {
        return Used.Select(field => Text(state, field)).Where(IsVersion);
    }

    private static void ClearPending(State state)
    {
        state["pending"] = state["pendingKind"] = null;
    }

    private static void Select(State state, string current)
    {
        state["current"] = current;
        state["previous"] = state["trial"] = null;
    }

    internal static bool Same(object a, object b)
    {
        if (Equals(a, b)) return true;
        var left = a as State;
        var right = b as State;
        if (left != null && right != null)
            return left.Count == right.Count && left.All(kv => right.ContainsKey(kv.Key) && Same(kv.Value, right[kv.Key]));
        var x = a as IList;
        var y = b as IList;
        if (x != null && y != null)
            return x.Count == y.Count && x.Cast<object>().Zip(y.Cast<object>(), Same).All(equal => equal);
        return Integer(a) && Integer(b) && Number(a) == Number(b);
    }

    private static bool ExtensionsChanged(State pre, State post, string[] known)
    {
        return pre.Any(kv => !known.Contains(kv.Key) && (!post.ContainsKey(kv.Key) || !Same(kv.Value, post[kv.Key])));
    }

    internal static string[] Check(State pre, State post, string[] rows, IEnumerable<string> versions)
    {
        if (post == null) return new[] { "I9" };
        var errors = new SortedSet<string>(StringComparer.Ordinal);
        var legal = new HashSet<string>(versions);
        var inUse = new HashSet<string>(UsedVersions(post));
        var cleanup = Get(post, "cleanup") as IList;
        var queued = new HashSet<object>(cleanup == null ? new object[0] : cleanup.Cast<object>());
        string current = Text(post, "current"), previous = Text(post, "previous"), pending = Text(post, "pending");
        bool launcher = rows.Any(row => Regex.IsMatch(row, @"\A(L0|[A-D][1-4])\z"));
        bool program = rows.Any(row => Regex.IsMatch(row, @"\AP[1-6]\z"));
        bool deferred = Equals(Get(post, "cleanupDeferred"), true);
        var previousCleanup = pre == null ? null : Get(pre, "cleanup") as IList;
        if (legal.Any(v => !inUse.Contains(v) && !queued.Contains(v) &&
            (!deferred || (rows.Contains("P6") && previousCleanup != null && previousCleanup.Contains(v))))) errors.Add("I1");
        if (cleanup == null || queued.Count != cleanup.Count || queued.Any(v => !IsVersion(v) || inUse.Contains(v as string)))
            errors.Add("I2");
        if (!legal.Contains(current) || (pre != null && program && Text(pre, "current") != current)) errors.Add("I3");
        if (pre != null && !rows.Contains("L0"))
        {
            string failed = Text(pre, "failedVersion");
            var active = Get(pre, "trial") as State;
            if (rows.Contains("P1") && active != null && Text(active, "version") == Text(pre, "current")) failed = null;
            if (rows.Contains("B1") || rows.Contains("C2")) failed = Text(pre, "current");
            if (Text(post, "failedVersion") != failed) errors.Add("I4");
            bool sourcesChanged = !Same(Get(pre, "updateSources"), Get(post, "updateSources"));
            if (sourcesChanged || !Equals(Get(pre, "highestSeen"), Get(post, "highestSeen")) ||
                !Equals(Get(pre, "highestSeenSha256"), Get(post, "highestSeenSha256")))
            {
                string next = Text(post, "highestSeen");
                if (!rows.Contains("P5") || !IsVersion(next) || !Digest(Get(post, "highestSeenSha256")) ||
                    next == Text(pre, "failedVersion") || CompareVersions(next, Text(pre, "current")) <= 0 ||
                    CompareVersions(next, Text(pre, "highestSeen") ?? Text(pre, "current")) <= 0) errors.Add("I5");
            }
        }
        var trial = Get(post, "trial") as State;
        object attempts = trial == null ? null : Get(trial, "attempts");
        if (Get(post, "trial") != null && (trial == null || Text(trial, "version") != current ||
            !Integer(attempts) || (Number(attempts) != 1 && Number(attempts) != 2))) errors.Add("I6");
        string kind = Text(post, "pendingKind");
        if (!Kind(Get(post, "pendingKind")) || (Get(post, "pending") == null) != (kind == null) ||
            (Get(post, "pending") != null && (launcher || !legal.Contains(pending) ||
            (kind == "update" && (!IsVersion(current) || CompareVersions(pending, current) <= 0)) ||
            (kind == "manual" && pending != previous)))) errors.Add("I7");
        if (Get(post, "previous") != null && (!legal.Contains(previous) || previous == current)) errors.Add("I8");
        if (!Valid(post)) errors.Add("I9");
        if (pre != null)
        {
            var oldTrial = Get(pre, "trial") as State;
            if (ExtensionsChanged(pre, post, StateFields) ||
                (!launcher && !Same(Get(pre, "launcherVersion"), Get(post, "launcherVersion"))) ||
                (oldTrial != null && trial != null && Text(oldTrial, "version") == Text(trial, "version") &&
                 ExtensionsChanged(oldTrial, trial, TrialFields))) errors.Add("I9");
        }
        return errors.ToArray();
    }
}
