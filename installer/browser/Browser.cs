using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace LileBrowser
{
    internal enum ViewKind { App, External }

    // Voice typing bridge. The page never sends key data: it can only ask the host
    // to send one fixed Windows+H shortcut, and only after a trusted human click on
    // the main composer mic button. The structures and the fixed shortcut are reused
    // unchanged from the original Lite Cowork host.
    internal static class VoiceKeys
    {
        public const uint InputKeyboard = 1;
        public const uint KeyEventKeyUp = 0x0002;
        public const uint KeyEventScanCode = 0x0008;
        public const uint KeyEventExtendedKey = 0x0001;

        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        public struct KeyEvent
        {
            public ushort VirtualKey;
            public ushort ScanCode;
            public uint Flags;
            public uint Time;
            public IntPtr ExtraInfo;
        }

        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        public struct Input
        {
            public uint Type;
            public KeyEvent Key;
            // The native INPUT union is sized by MOUSEINPUT: 32 bytes on x64 and
            // 24 bytes on x86. These two uints pad the union so the marshalled
            // structure is 40 bytes on x64 and 28 bytes on x86, which is what
            // SendInput expects in cbSize.
            public uint Padding0;
            public uint Padding1;
        }

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint count, Input[] inputs, int size);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern uint MapVirtualKey(uint code, uint mapType);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int virtualKey);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        public static bool AnyModifierHeld()
        {
            int[] keys = new int[] { 0x10, 0x11, 0x12, 0x5B, 0x5C }; // Shift, Ctrl, Alt, LWin, RWin
            for (int i = 0; i < keys.Length; i++)
                if ((GetAsyncKeyState(keys[i]) & 0x8000) != 0) return true;
            return false;
        }

        /// <summary>Sends one fixed Windows+H shortcut. No caller-supplied key data is accepted.</summary>
        public static bool SendVoiceTypingShortcut()
        {
            ushort winScan = (ushort)MapVirtualKey(0x5B, 0); // LWin
            ushort hScan = (ushort)MapVirtualKey(0x48, 0);  // H
            if (winScan == 0 || hScan == 0) return false;
            Input[] inputs = new Input[4];
            inputs[0] = Key(0x5B, winScan, KeyEventScanCode | KeyEventExtendedKey);
            inputs[1] = Key(0x48, hScan, KeyEventScanCode);
            inputs[2] = Key(0x48, hScan, KeyEventScanCode | KeyEventKeyUp);
            inputs[3] = Key(0x5B, winScan, KeyEventScanCode | KeyEventExtendedKey | KeyEventKeyUp);
            int size = System.Runtime.InteropServices.Marshal.SizeOf(typeof(Input));
            int expected = IntPtr.Size == 8 ? 40 : 28;
            if (size != expected) return false;
            uint sent = SendInput(4, inputs, size);
            return sent == 4;
        }

        private static Input Key(ushort virtualKey, ushort scanCode, uint flags)
        {
            Input input = new Input();
            input.Type = InputKeyboard;
            input.Key.VirtualKey = virtualKey;
            input.Key.ScanCode = scanCode;
            input.Key.Flags = flags;
            input.Key.Time = 0;
            input.Key.ExtraInfo = IntPtr.Zero;
            return input;
        }
    }

    internal sealed class BrowserTab
    {
        public readonly ViewKind Kind;
        public readonly WebView2 View;
        public readonly TabPage Page;
        public string CurrentAddress = "";
        public bool Ready;
        public readonly TaskCompletionSource<bool> FirstNavigation = new TaskCompletionSource<bool>();

        public BrowserTab(ViewKind kind, string title)
        {
            Kind = kind;
            View = new WebView2 { Dock = DockStyle.Fill, AllowExternalDrop = kind == ViewKind.App };
            Page = new TabPage(title);
            Page.Controls.Add(View);
        }
    }

    internal sealed class MainForm : Form
    {
        private const int WmDpiChanged = 0x02E0;
        private const int WmGetMinMaxInfo = 0x0024;
        private const int WmDisplayChange = 0x007E;
        private const int WmSettingChange = 0x001A;
        private const int WmThemeChanged = 0x031A;
        private const int LogicalClientMinWidth = 720;
        private const int LogicalClientMinHeight = 560;
        private const int BaseDpi = 96;
        private const int LogicalWindowIconSize = 24;
        private const string DefaultBrowserAddress = "https://lite-works.github.io/";
        private readonly string appAddress;
        private readonly string initialAddress;
        private readonly Uri appOrigin;
        private readonly string appData;
        private readonly string externalData;
        private readonly bool appMode;
        private bool chineseUi;
        private readonly bool allowLoopbackForSmoke;
        private readonly string appRootPath;
        private readonly string voiceRequestPath;
        private readonly bool voiceDryRun;
        private readonly string voiceDryRunFile;
        private int voiceSeq;
        private string voiceDocId;
        private DateTime lastVoiceSent = DateTime.MinValue;
        private readonly System.Windows.Forms.Timer themeTimer = new System.Windows.Forms.Timer();
        private bool themePollBusy;
        private bool titleBarDark;
        private bool titleBarThemeApplied;
        private bool captionColorsCleared;
        private bool captionColorApplied;
        private bool themeTimerStarted;
        private readonly TabControl tabs = new TabControl();
        private readonly TextBox address = new TextBox();
        private readonly Button back = new Button();
        private readonly Button forward = new Button();
        private readonly Button reload = new Button();
        private readonly Button go = new Button();
        private readonly Button newTab = new Button();
        private readonly Button closeTab = new Button();
        private readonly Label status = new Label();
        private readonly FlowLayoutPanel toolbar = new FlowLayoutPanel();
        private readonly ToolTip browserHints = new ToolTip();
        private readonly List<BrowserTab> views = new List<BrowserTab>();
        private readonly Dictionary<int, System.Drawing.Icon> dpiIcons = new Dictionary<int, System.Drawing.Icon>();
        private readonly List<Stream> dpiIconStreams = new List<Stream>();
        private System.Drawing.Size measuredFrame = System.Drawing.Size.Empty;
        private bool frameMeasured;
        private CoreWebView2Environment appEnvironment;
        private CoreWebView2Environment externalEnvironment;
        private bool settingAddress;
        public int SmokeExitCode = 1;

        public static bool TryParseInitial(bool isApp, string value, out Uri uri)
        {
            uri = null;
            if (!TryHttpUri(value, out uri)) return false;
            return isApp ? IsLoopback(uri.Host) : !IsLoopback(uri.Host);
        }

        public MainForm(bool isApp, string initialAddress, bool allowLoopbackForTest = false)
        {
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new System.Drawing.SizeF(96f, 96f);
            KeyPreview = true;
            appMode = isApp;
            chineseUi = System.Globalization.CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";
            Icon = GetDpiIcon(96);
            allowLoopbackForSmoke = allowLoopbackForTest;
            this.initialAddress = initialAddress;
            appAddress = isApp ? initialAddress : "";
            Uri parsedApp = null;
            if (isApp && (!TryHttpUri(initialAddress, out parsedApp) || !IsLoopback(parsedApp.Host)))
                throw new ArgumentException("The app URL must use HTTP or HTTPS on a loopback host.");
            appOrigin = isApp ? parsedApp : null;
            appRootPath = isApp ? AppRootPath(appAddress) : "";
            voiceRequestPath = appRootPath + VoicePath;
            string voiceDryRunValue = Environment.GetEnvironmentVariable("LILE_BROWSER_VOICE_DRYRUN");
            voiceDryRun = string.Equals(voiceDryRunValue, "1", StringComparison.Ordinal)
                || string.Equals(voiceDryRunValue, "true", StringComparison.OrdinalIgnoreCase);
            string voiceDryRunFileValue = Environment.GetEnvironmentVariable("LILE_BROWSER_VOICE_DRYRUN_FILE");
            voiceDryRunFile = string.IsNullOrWhiteSpace(voiceDryRunFileValue)
                ? Path.Combine(Path.GetTempPath(), "lile-voice-dryrun.log")
                : Path.GetFullPath(voiceDryRunFileValue);

            string customData = Environment.GetEnvironmentVariable("LILE_BROWSER_DATA_DIR");
            string root = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string profiles = string.IsNullOrWhiteSpace(customData) ? Path.Combine(root, "lile", "browser-data") : Path.GetFullPath(customData);
            appData = Path.Combine(profiles, "app");
            externalData = Path.Combine(profiles, "external");

            // The native caption stays short: the workspace draws its own header, so
            // the caption only carries the product name.
            Text = isApp ? "Lite Cowork" : "Lite Cowork · Browser";
            Width = 1120;
            Height = 760;
            StartPosition = FormStartPosition.CenterScreen;
            // The app window enforces its floor through WM_GETMINMAXINFO so the real drag
            // limit is the measured client floor plus exactly one frame. Browse keeps the
            // ordinary minimum it always had.
            MinimumSize = appMode ? System.Drawing.Size.Empty : new System.Drawing.Size(640, 420);

            toolbar.Dock = DockStyle.Top;
            toolbar.Height = 38;
            toolbar.Padding = new Padding(5, 4, 5, 2);
            toolbar.WrapContents = false;
            back.Text = "←"; back.Width = 38; back.Enabled = false; back.Click += delegate { BrowserTab v = CurrentView(); if (v != null && v.View.CoreWebView2 != null) v.View.CoreWebView2.GoBack(); };
            forward.Text = "→"; forward.Width = 38; forward.Enabled = false; forward.Click += delegate { BrowserTab v = CurrentView(); if (v != null && v.View.CoreWebView2 != null) v.View.CoreWebView2.GoForward(); };
            reload.Text = "↻"; reload.Width = 38; reload.Click += delegate { BrowserTab v = CurrentView(); if (v != null && v.View.CoreWebView2 != null) v.View.CoreWebView2.Reload(); };
            address.Width = 690; address.Anchor = AnchorStyles.Left | AnchorStyles.Right; address.KeyDown += AddressKeyDown;
            go.Text = "Go"; go.Width = 44; go.Click += delegate { NavigateAddress(); };
            newTab.Text = "+"; newTab.Width = 34; newTab.Click += delegate { OpenExternalTab(DefaultBrowserAddress); };
            closeTab.Text = "×"; closeTab.Width = 34; closeTab.Click += delegate { CloseCurrentTab(); };
            back.AccessibleName = "Back"; browserHints.SetToolTip(back, "Back (Alt+Left)");
            forward.AccessibleName = "Forward"; browserHints.SetToolTip(forward, "Forward (Alt+Right)");
            reload.AccessibleName = "Reload"; browserHints.SetToolTip(reload, "Reload (Ctrl+R)");
            address.AccessibleName = "Web address"; browserHints.SetToolTip(address, "Web address (Ctrl+L)");
            go.AccessibleName = "Go"; browserHints.SetToolTip(go, "Go to address (Enter)");
            newTab.AccessibleName = "New tab"; browserHints.SetToolTip(newTab, "New tab (Ctrl+T)");
            closeTab.AccessibleName = "Close tab"; browserHints.SetToolTip(closeTab, "Close tab (Ctrl+W)");
            toolbar.Controls.AddRange(new Control[] { back, forward, reload, address, go, newTab, closeTab });
            toolbar.SizeChanged += delegate { UpdateAddressWidth(); };
            UpdateAddressWidth();
            tabs.Dock = DockStyle.Fill;
            tabs.SelectedIndexChanged += delegate { UpdateToolbar(); };
            status.Dock = DockStyle.Bottom;
            status.Height = 20;
            status.Padding = new Padding(6, 2, 0, 0);
            status.Text = "Ready";
            Controls.Add(tabs);
            Controls.Add(status);
            Controls.Add(toolbar);
            UpdateAddressWidth();
            FormClosing += delegate { foreach (BrowserTab item in views.ToArray()) item.View.Dispose(); };
            FormClosed += delegate
            {
                foreach (System.Drawing.Icon item in dpiIcons.Values) item.Dispose();
                foreach (Stream item in dpiIconStreams) item.Dispose();
                themeTimer.Stop();
                themeTimer.Dispose();
                browserHints.Dispose();
            };
            UpdateWorkspaceChrome(null);
        }

        // ---- Native caption ---------------------------------------------------
        // The standard frame, the caption buttons, snapping and the system menu are
        // never replaced. Only supported DWM attributes are used: a Windows build
        // without them keeps its own caption, and Windows high contrast keeps full
        // control of the caption colors.
        private const int DwmUseImmersiveDarkMode = 20;
        private const int DwmUseImmersiveDarkModeLegacy = 19;
        private const int DwmBorderColor = 34;
        private const int DwmCaptionColor = 35;
        private const int DwmTextColor = 36;
        private const int DwmColorDefault = unchecked((int)0xFFFFFFFF);
        private const int LightCaptionColor = 0xF4F4F4;
        private const int LightTextColor = 0x1B1B1B;
        private const int DarkCaptionColor = 0x1F1F1F;
        private const int DarkTextColor = 0xF2F2F2;

        [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

        private bool SetDwmAttribute(int attribute, int value)
        {
            int data = value;
            try { return DwmSetWindowAttribute(Handle, attribute, ref data, 4) == 0; }
            catch (DllNotFoundException) { return false; }
            catch (EntryPointNotFoundException) { return false; }
        }

        // The caption follows the workspace theme. The page is the source of truth
        // and the Windows app theme is only the fallback when the page cannot say.
        private void ApplyTitleBarTheme(bool dark)
        {
            if (!appMode || !IsHandleCreated) return;
            if (HighContrastEnabled())
            {
                // The high contrast theme owns the caption: give the colors back to
                // Windows instead of painting over it.
                if (!captionColorsCleared)
                {
                    captionColorsCleared = true;
                    titleBarThemeApplied = false;
                    SetDwmAttribute(DwmCaptionColor, DwmColorDefault);
                    SetDwmAttribute(DwmTextColor, DwmColorDefault);
                    SetDwmAttribute(DwmBorderColor, DwmColorDefault);
                    SetDwmAttribute(DwmUseImmersiveDarkMode, 0);
                }
                return;
            }
            captionColorsCleared = false;
            if (titleBarThemeApplied && titleBarDark == dark) return;
            titleBarDark = dark;
            titleBarThemeApplied = true;
            int mode = dark ? 1 : 0;
            if (!SetDwmAttribute(DwmUseImmersiveDarkMode, mode))
                if (!SetDwmAttribute(DwmUseImmersiveDarkModeLegacy, mode))
                    return; // no immersive dark mode on this Windows: keep the system caption
            if (!SetDwmAttribute(DwmCaptionColor, dark ? DarkCaptionColor : LightCaptionColor))
                return; // the caption color is unsupported: the system caption stays
            captionColorApplied = true;
            SetDwmAttribute(DwmTextColor, dark ? DarkTextColor : LightTextColor);
            SetDwmAttribute(DwmBorderColor, DwmColorDefault);
        }

        // Native caption state for the native regression checks.
        internal string CaptionThemeReport()
        {
            return "{\"applied\":" + (titleBarThemeApplied ? "true" : "false")
                + ",\"captionColorApplied\":" + (captionColorApplied ? "true" : "false")
                + ",\"dark\":" + (titleBarDark ? "true" : "false")
                + ",\"captionColor\":" + (titleBarDark ? DarkCaptionColor : LightCaptionColor)
                + ",\"textColor\":" + (titleBarDark ? DarkTextColor : LightTextColor)
                + ",\"highContrast\":" + (HighContrastEnabled() ? "true" : "false") + "}";
        }

        private async void PollAppTheme()
        {
            if (!appMode || themePollBusy || IsDisposed || !IsHandleCreated) return;
            BrowserTab tab = views.FirstOrDefault(v => v.Kind == ViewKind.App && v.View.CoreWebView2 != null);
            if (tab == null) { ApplyTitleBarTheme(PreferredDarkMode()); return; }
            themePollBusy = true;
            try
            {
                string theme = "";
                try { theme = await tab.View.CoreWebView2.ExecuteScriptAsync(ThemeProbeScript); }
                catch (InvalidOperationException) { }
                catch (System.Runtime.InteropServices.COMException) { }
                theme = (theme == null ? "" : theme).Trim().Trim('"');
                bool dark = theme == "dark" ? true : theme == "light" ? false : PreferredDarkMode();
                ApplyTitleBarTheme(dark);
            }
            finally { themePollBusy = false; }
        }

        private static bool PreferredDarkMode()
        {
            try
            {
                using (Microsoft.Win32.RegistryKey key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(
                    @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                {
                    if (key == null) return false;
                    object value = key.GetValue("AppsUseLightTheme");
                    if (value == null) return false;
                    int light = Convert.ToInt32(value, System.Globalization.CultureInfo.InvariantCulture);
                    return light == 0;
                }
            }
            catch (Exception) { return false; }
        }

        private const string ThemeProbeScript =
            "(function(){try{var e=document.documentElement;var t=e&&e.dataset?e.dataset.theme:'';"
            + "if(t!=='light'&&t!=='dark'){var s=document.querySelector('.app-shell');t=s?s.getAttribute('data-theme'):'';};"
            + "return t||'';}catch(e){return '';}})()";

        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        private struct HighContrastData
        {
            public uint Size;
            public uint Flags;
            public uint DefaultScheme;
        }

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        private static extern bool SystemParametersInfo(uint action, uint param, ref HighContrastData data, uint winIni);

        // Windows high contrast owns the caption colors. The host only asks.
        private static bool HighContrastEnabled()
        {
            try
            {
                HighContrastData data = new HighContrastData();
                data.Size = (uint)System.Runtime.InteropServices.Marshal.SizeOf(typeof(HighContrastData));
                if (!SystemParametersInfo(0x0042, data.Size, ref data, 0)) return false;
                return (data.Flags & 0x00000001) != 0; // HCF_HIGHCONTRASTON
            }
            catch (Exception) { return false; }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            titleBarThemeApplied = false;
            captionColorsCleared = false;
            if (!appMode) return;
            if (!themeTimerStarted)
            {
                themeTimerStarted = true;
                themeTimer.Interval = 1500;
                themeTimer.Tick += delegate { PollAppTheme(); };
                themeTimer.Start();
            }
            ApplyTitleBarTheme(PreferredDarkMode());
        }

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        private static extern uint GetDpiForWindow(IntPtr hwnd);

        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        private struct NativePoint
        {
            public int X;
            public int Y;
        }

        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        private struct NativeRect
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        private struct NativeMinMaxInfo
        {
            public NativePoint Reserved;
            public NativePoint MaxSize;
            public NativePoint MaxPosition;
            public NativePoint MinTrackSize;
            public NativePoint MaxTrackSize;
        }

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        private static extern bool GetWindowRect(IntPtr hwnd, out NativeRect rect);

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        private static extern bool GetClientRect(IntPtr hwnd, out NativeRect rect);

        private System.Drawing.Icon GetDpiIcon(int dpi)
        {
            int iconSize = Math.Max(16, (int)Math.Round(LogicalWindowIconSize * dpi / 96.0));
            System.Drawing.Icon icon;
            if (dpiIcons.TryGetValue(iconSize, out icon)) return icon;
            Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("LileBrowser.lile.ico");
            if (stream == null) throw new InvalidOperationException("The DPI-aware Lite Cowork icon resource is missing.");
            try
            {
                icon = new System.Drawing.Icon(stream, new System.Drawing.Size(iconSize, iconSize));
                dpiIcons.Add(iconSize, icon);
                dpiIconStreams.Add(stream);
                return icon;
            }
            catch
            {
                stream.Dispose();
                throw;
            }
        }

        private void RefreshDpiIcon()
        {
            if (!IsHandleCreated) return;
            int dpi = 96;
            try { dpi = (int)GetDpiForWindow(Handle); }
            catch (EntryPointNotFoundException) { }
            if (dpi <= 0) dpi = 96;
            Icon = GetDpiIcon(dpi);
        }

        private int CurrentWindowDpi()
        {
            int dpi = 96;
            if (IsHandleCreated)
            {
                try { dpi = (int)GetDpiForWindow(Handle); }
                catch (EntryPointNotFoundException) { }
                catch (DllNotFoundException) { }
            }
            if (dpi <= 0) dpi = 96;
            return dpi;
        }

        // The frame comes from the native window, so the floor is the logical client floor
        // plus exactly one frame. It is never accumulated: every computation rebuilds the
        // size from the client floor.
        private System.Drawing.Size MeasureFrame(bool refresh)
        {
            if (frameMeasured && !refresh) return measuredFrame;
            if (!IsHandleCreated) return measuredFrame;
            NativeRect outer;
            NativeRect client;
            if (!GetWindowRect(Handle, out outer) || !GetClientRect(Handle, out client)) return measuredFrame;
            int width = (outer.Right - outer.Left) - (client.Right - client.Left);
            int height = (outer.Bottom - outer.Top) - (client.Bottom - client.Top);
            if (width < 0) width = 0;
            if (height < 0) height = 0;
            measuredFrame = new System.Drawing.Size(width, height);
            // WM_GETMINMAXINFO can arrive before the non-client frame exists.
            // Never cache that provisional zero for subsequent tracking queries.
            frameMeasured = width > 0 && height > 0;
            return measuredFrame;
        }

        private System.Drawing.Size WorkingAreaSize()
        {
            if (!IsHandleCreated) return System.Drawing.Size.Empty;
            try { return Screen.FromHandle(Handle).WorkingArea.Size; }
            catch (Exception) { return System.Drawing.Size.Empty; }
        }

        private System.Drawing.Size ComputeMinimumWindowSize(bool refreshFrame)
        {
            return ComputeMinimumWindowSizeAtDpi(CurrentWindowDpi(), refreshFrame);
        }

        private System.Drawing.Size ComputeMinimumWindowSizeAtDpi(int dpi, bool refreshFrame)
        {
            if (!appMode) return System.Drawing.Size.Empty;
            int clientWidth = (int)Math.Round(LogicalClientMinWidth * (double)dpi / BaseDpi);
            int clientHeight = (int)Math.Round(LogicalClientMinHeight * (double)dpi / BaseDpi);
            System.Drawing.Size frame = MeasureFrame(refreshFrame);
            int width = clientWidth + frame.Width;
            int height = clientHeight + frame.Height;
            System.Drawing.Size working = WorkingAreaSize();
            if (working.Width > 0 && width > working.Width) width = working.Width;
            if (working.Height > 0 && height > working.Height) height = working.Height;
            if (width < 1) width = 1;
            if (height < 1) height = 1;
            return new System.Drawing.Size(width, height);
        }

        // Windows asks for the tracking limits before the first frame is fully
        // laid out. Recheck normal bounds once the real frame and DPI are known.
        private void FitWorkspaceToMonitor()
        {
            if (!appMode || !IsHandleCreated || WindowState != FormWindowState.Normal) return;
            var area = Screen.FromHandle(Handle).WorkingArea;
            var minimum = ComputeMinimumWindowSize(true);
            int width = Math.Min(area.Width, Math.Max(Width, minimum.Width));
            int height = Math.Min(area.Height, Math.Max(Height, minimum.Height));
            if (width == Width && height == Height) return;
            int x = Math.Max(area.Left, Math.Min(Left, area.Right - width));
            int y = Math.Max(area.Top, Math.Min(Top, area.Bottom - height));
            SetBounds(x, y, width, height);
        }

        // The track size is what Windows uses for a real drag, so the floor is applied here
        // instead of a logical minimum. Only the minimum is touched: the window bounds, the
        // maximum and the position are left alone so a maximized or minimized window never
        // changes size.
        private void ApplyMinimumTrackSize(ref Message m)
        {
            if (!appMode || !IsHandleCreated || m.LParam == IntPtr.Zero) return;
            // Monitors can have different work areas even at the same DPI.
            System.Drawing.Size minimum = ComputeMinimumWindowSize(false);
            if (minimum.IsEmpty) return;
            NativeMinMaxInfo info = (NativeMinMaxInfo)System.Runtime.InteropServices.Marshal.PtrToStructure(
                m.LParam, typeof(NativeMinMaxInfo));
            info.MinTrackSize.X = minimum.Width;
            info.MinTrackSize.Y = minimum.Height;
            System.Runtime.InteropServices.Marshal.StructureToPtr(info, m.LParam, false);
            m.Result = IntPtr.Zero;
        }

        protected override void OnShown(EventArgs e)
        {
            RefreshDpiIcon();
            FitWorkspaceToMonitor();
            base.OnShown(e);
        }

        protected override void WndProc(ref Message m)
        {
            bool dpiChanged = m.Msg == WmDpiChanged;
            bool displayChanged = m.Msg == WmDisplayChange || m.Msg == WmSettingChange;
            base.WndProc(ref m);
            if (m.Msg == WmGetMinMaxInfo) ApplyMinimumTrackSize(ref m);
            if (dpiChanged) RefreshDpiIcon();
            if (appMode && (m.Msg == WmSettingChange || m.Msg == WmThemeChanged))
            {
                titleBarThemeApplied = false;
                PollAppTheme();
            }
            if (appMode && (dpiChanged || displayChanged))
            {
                frameMeasured = false;
                FitWorkspaceToMonitor();
            }
        }

        protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
        {
            BrowserTab tab = CurrentView();
            if (keyData == (Keys.Control | Keys.L))
            {
                if (tab != null && tab.Kind == ViewKind.External)
                {
                    address.Focus();
                    address.SelectAll();
                    return true;
                }
                if (appMode)
                {
                    OpenExternalTab(DefaultBrowserAddress, true);
                    return true;
                }
            }
            if (keyData == (Keys.Control | Keys.T))
            {
                OpenExternalTab(DefaultBrowserAddress, true);
                return true;
            }
            if (keyData == (Keys.Control | Keys.W))
            {
                CloseCurrentTab();
                return true;
            }
            if (tab != null && tab.Kind == ViewKind.External && tab.View.CoreWebView2 != null)
            {
                if (keyData == (Keys.Control | Keys.R)) { tab.View.CoreWebView2.Reload(); return true; }
                if (keyData == (Keys.Alt | Keys.Left)) { if (tab.View.CoreWebView2.CanGoBack) tab.View.CoreWebView2.GoBack(); return true; }
                if (keyData == (Keys.Alt | Keys.Right)) { if (tab.View.CoreWebView2.CanGoForward) tab.View.CoreWebView2.GoForward(); return true; }
            }
            return base.ProcessCmdKey(ref msg, keyData);
        }

        public async Task StartAsync(string initialAddress)
        {
            if (appMode)
            {
                await EnsureEnvironment(ViewKind.App);
                BrowserTab tab = AddTab(ViewKind.App, "Lite Cowork");
                await InitializeTab(tab, appAddress);
            }
            else
            {
                await EnsureEnvironment(ViewKind.External);
                BrowserTab tab = AddTab(ViewKind.External, "New tab");
                await InitializeTab(tab, initialAddress);
            }
        }

        private async Task EnsureEnvironment(ViewKind kind)
        {
            if (kind == ViewKind.App)
            {
                if (appEnvironment == null)
                {
                    Directory.CreateDirectory(appData);
                    appEnvironment = await CoreWebView2Environment.CreateAsync(null, appData, null);
                }
            }
            else if (externalEnvironment == null)
            {
                Directory.CreateDirectory(externalData);
                externalEnvironment = await CoreWebView2Environment.CreateAsync(null, externalData, null);
            }
        }

        private BrowserTab AddTab(ViewKind kind, string title)
        {
            BrowserTab tab = new BrowserTab(kind, title);
            views.Add(tab);
            tabs.TabPages.Add(tab.Page);
            tabs.SelectedTab = tab.Page;
            UpdateToolbar();
            return tab;
        }

        private async Task InitializeTab(BrowserTab tab, string target)
        {
            await EnsureEnvironment(tab.Kind);
            CoreWebView2Environment environment = tab.Kind == ViewKind.App ? appEnvironment : externalEnvironment;
            await tab.View.EnsureCoreWebView2Async(environment);
            CoreWebView2 core = tab.View.CoreWebView2;
            if (tab.Kind == ViewKind.App)
            {
                // WebView content preferences can differ from the Windows display language.
                await core.AddScriptToExecuteOnDocumentCreatedAsync(
                    "if(window===window.top) window.lileSystemLanguage='" + (chineseUi ? "zh-CN" : "en") + "';");
                // Voice typing trigger. The script only arms on a trusted (human) click on
                // button[data-voice-type] and asks the host to send one fixed Win+H.
                await core.AddScriptToExecuteOnDocumentCreatedAsync(BuildVoiceScript());
            }
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultScriptDialogsEnabled = true;
            core.Settings.IsWebMessageEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = tab.Kind == ViewKind.External;
            core.Settings.IsZoomControlEnabled = true;
            core.PermissionRequested += delegate(object sender, CoreWebView2PermissionRequestedEventArgs e)
            {
                e.State = CoreWebView2PermissionState.Deny;
                e.Handled = true;
            };
            core.DownloadStarting += delegate(object sender, CoreWebView2DownloadStartingEventArgs e)
            {
                if (tab.Kind == ViewKind.External)
                {
                    e.Cancel = true;
                    SetStatus("Downloads are disabled in the external browser.");
                }
            };
            core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
            core.WebResourceRequested += async delegate(object sender, CoreWebView2WebResourceRequestedEventArgs e)
            {
                int voiceSeqValue = 0;
                if (tab.Kind == ViewKind.App && IsVoicePath(e.Request.Uri))
                {
                    // The voice request never reaches the app server: the host answers it here.
                    e.Response = core.Environment.CreateWebResourceResponse(null, 204, "No Content", "Content-Length: 0");
                    if (TryReadVoiceRequest(e.Request.Uri, out voiceSeqValue))
                    {
                        int seq = voiceSeqValue;
                        BeginInvoke(new Action(delegate { HandleVoiceRequest(tab, seq); }));
                    }
                    return;
                }
                Uri resource;
                if (AllowedResource(tab, e.Request.Uri, out resource)) return;
                if (appAddress.Contains("?liteapps=1") && tab.Kind == ViewKind.App && resource != null && resource.IsAbsoluteUri &&
                    resource.Scheme == "http" && resource.Host == "127.0.0.1" &&
                    resource.UserInfo.Length == 0 && resource.Port > 1023 &&
                    e.Request.Method == "GET" && resource.AbsolutePath.StartsWith("/lite/", StringComparison.Ordinal))
                {
                    // The signed runtime uses a per-launch port. Only the trusted shell's
                    // sole sandboxed frame may designate it. Never grant a whole port.
                    using (var hold = e.GetDeferral())
                    {
                        try
                        {
                            Uri shell;
                            if (TryHttpUri(core.Source, out shell) && IsAppOrigin(shell))
                            {
                                string path = await core.ExecuteScriptAsync(
                                    @"(() => {
                                      const f = document.querySelector('iframe.internal-panel-frame');
                                      if (!f || window.length !== 1 || window[0] !== f.contentWindow ||
                                          f.contentWindow.length || !f.hasAttribute('sandbox')) return '';
                                      const u = new URL(f.src);
                                      return u.origin + u.pathname;
                                    })()");
                                Uri current;
                                string[] parts = resource.AbsolutePath.Split('/');
                                if (parts.Length >= 4 && System.Text.RegularExpressions.Regex.IsMatch(parts[2], "^[a-z0-9][a-z0-9-]*$") &&
                                    path == "\"" + resource.GetLeftPart(UriPartial.Authority) + "/lite/" + parts[2] + "/\"" &&
                                    TryHttpUri(core.Source, out current) && current == shell) return;
                            }
                        }
                        catch (Exception) { /* A navigation or closed tab revokes the frame. */ }
                        e.Response = core.Environment.CreateWebResourceResponse(null, 403, "Blocked", "Content-Type: text/plain");
                    }
                    return;
                }
                e.Response = core.Environment.CreateWebResourceResponse(null, 403, "Blocked", "Content-Type: text/plain");
            };
            core.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs e)
            {
                Uri targetUri;
                bool valid = TryHttpUri(e.Uri, out targetUri);
                if (tab.Kind == ViewKind.App)
                {
                    // A new document invalidates any pending voice click grant.
                    voiceDocId = null;
                    voiceSeq = 0;
                    if ((valid && SameOrigin(targetUri, appOrigin)) || IsSameAppBlob(e.Uri)) return;
                    e.Cancel = true;
                    if (valid && e.IsUserInitiated && !IsAppOrigin(targetUri))
                        OpenExternalTab(e.Uri);
                    else
                        SetStatus("Blocked navigation away from the local app.");
                    return;
                }

                if (!valid || IsAppOrigin(targetUri) || (IsLoopback(targetUri.Host) && !allowLoopbackForSmoke))
                {
                    e.Cancel = true;
                    SetStatus("Only public HTTP(S) pages can be opened here.");
                }
            };
            core.NewWindowRequested += delegate(object sender, CoreWebView2NewWindowRequestedEventArgs e)
            {
                e.Handled = true;
                Uri targetUri;
                if (!TryHttpUri(e.Uri, out targetUri))
                    SetStatus("Blocked a pop-up that did not use an HTTP(S) address.");
                else if (tab.Kind == ViewKind.App && IsAppOrigin(targetUri))
                    OpenAppTab(e.Uri);
                else if ((IsAppOrigin(targetUri) || IsLoopback(targetUri.Host)) && !allowLoopbackForSmoke)
                    SetStatus("Blocked a pop-up to the local app or a loopback address.");
                else
                    OpenExternalTab(e.Uri);
            };
            core.SourceChanged += delegate { UpdateAddress(tab); UpdateToolbar(); };
            core.HistoryChanged += delegate { UpdateToolbar(); };
            core.NavigationCompleted += delegate(object sender, CoreWebView2NavigationCompletedEventArgs e)
            {
                if (!tab.FirstNavigation.Task.IsCompleted) tab.FirstNavigation.TrySetResult(e.IsSuccess);
                UpdateToolbar();
            };
            core.DocumentTitleChanged += async delegate
            {
                if (tab.Kind != ViewKind.App)
                {
                    tab.Page.Text = CleanTitle(core.DocumentTitle);
                    return;
                }
                tab.Page.Text = "Lite Cowork";
                // The shell sets <html lang> before updating its title. Branding and
                // translated title text must never be part of the language protocol.
                try
                {
                    string isChinese = await core.ExecuteScriptAsync(
                        "document.documentElement.lang.toLowerCase().startsWith('zh')");
                    if (tab.View.IsDisposed || IsDisposed) return;
                    chineseUi = isChinese == "true";
                    Text = appAddress.Contains("?liteapps=1") ? "Lite App Manager" : "Lite Cowork";
                    go.Text = chineseUi ? "前往" : "Go";
                    if (status.Text == "Ready" || status.Text == "就绪") status.Text = chineseUi ? "就绪" : "Ready";
                }
                catch (InvalidOperationException) { } // Closed during navigation.
                catch (System.Runtime.InteropServices.COMException) { }
            };
            tab.Ready = true;
            tab.CurrentAddress = target;
            core.Navigate(target);
            UpdateToolbar();
        }

        private async void OpenExternalTab(string target, bool focusAddress = false)
        {
            Uri uri;
            if (!TryHttpUri(target, out uri) || IsAppOrigin(uri) || (IsLoopback(uri.Host) && !allowLoopbackForSmoke))
            {
                SetStatus("Only public HTTP(S) pages can be opened here.");
                return;
            }
            try
            {
                await EnsureEnvironment(ViewKind.External);
                BrowserTab tab = AddTab(ViewKind.External, "New tab");
                await InitializeTab(tab, target);
                if (focusAddress) { address.Focus(); address.SelectAll(); }
            }
            catch (Exception ex) { ShowStartupError(ex); }
        }

        private async void OpenAppTab(string target)
        {
            try
            {
                await EnsureEnvironment(ViewKind.App);
                BrowserTab tab = AddTab(ViewKind.App, "Lite Cowork");
                await InitializeTab(tab, target);
            }
            catch (Exception ex) { ShowStartupError(ex); }
        }

        public async Task RunSelfTestAsync(string externalUrl, string nextUrl, string reportPath)
        {
            var checks = new List<string>();
            try
            {
                await StartAsync(appAddress);
                BrowserTab app = await WaitForTab(v => v.Kind == ViewKind.App, 15000);
                if (!await WaitForFirstNavigation(app) || app.View.Source == null || !SameOrigin(app.View.Source, appOrigin))
                    throw new InvalidOperationException("app page did not load at its configured origin");
                checks.Add("app navigation");

                // The voice bridge must answer its own endpoint and must refuse a
                // request that no trusted click armed.
                string voiceEndpoint = new Uri(appAddress).GetLeftPart(UriPartial.Authority) + voiceRequestPath + "?s=1";
                await app.View.CoreWebView2.ExecuteScriptAsync(
                    "window.__lileVoiceEvents=[];window.addEventListener('lile-voice-type',function(e){window.__lileVoiceEvents.push(e.detail);});"
                    + "window.__lileVoiceStatus='';fetch(" + Quote(voiceEndpoint) + ",{credentials:'same-origin',cache:'no-store',mode:'same-origin'})"
                    + ".then(function(r){window.__lileVoiceStatus=String(r.status);},function(){window.__lileVoiceStatus='error';});true");
                string voiceStatus = await app.View.CoreWebView2.ExecuteScriptAsync("window.__lileVoiceStatus||''");
                int voiceWait = 0;
                while (voiceWait < 5000 && (voiceStatus == null || voiceStatus.Trim().Trim('"').Length == 0))
                {
                    await Task.Delay(100);
                    voiceWait += 100;
                    voiceStatus = await app.View.CoreWebView2.ExecuteScriptAsync("window.__lileVoiceStatus||''");
                }
                await Task.Delay(800);
                string voiceEvent = await app.View.CoreWebView2.ExecuteScriptAsync(
                    "(window.__lileVoiceEvents&&window.__lileVoiceEvents.length)?JSON.stringify(window.__lileVoiceEvents[0]):''");
                voiceStatus = (voiceStatus == null ? "" : voiceStatus).Trim().Trim('"');
                if (voiceStatus != "204") throw new InvalidOperationException("the host did not answer the voice endpoint (" + voiceStatus + ")");
                if (voiceEvent.IndexOf("denied", StringComparison.Ordinal) < 0 || voiceEvent.IndexOf("submitted", StringComparison.Ordinal) >= 0)
                    throw new InvalidOperationException("a scripted voice request was not denied: " + voiceEvent);
                checks.Add("voice endpoint answered by the host and a scripted request denied");

                await app.View.CoreWebView2.ExecuteScriptAsync("document.cookie = 'lile_probe=app; path=/'; true");
                await app.View.CoreWebView2.ExecuteScriptAsync("window.open(" + Quote(externalUrl) + ", '_blank')");
                BrowserTab external = await WaitForTab(v => v.Kind == ViewKind.External && v.View.Source != null && SameOrigin(v.View.Source, new Uri(externalUrl)), 15000);
                if (!await WaitForFirstNavigation(external)) throw new InvalidOperationException("external link did not load");
                checks.Add("app target blank opens external tab");

                string cookie = await external.View.CoreWebView2.ExecuteScriptAsync("document.cookie");
                if (cookie.IndexOf("lile_probe=app", StringComparison.Ordinal) >= 0)
                    throw new InvalidOperationException("app cookies were visible in the external profile");
                await external.View.CoreWebView2.ExecuteScriptAsync("fetch(location.origin + '/cookie-check', {credentials:'include'}).then(function(r){return r.text()})");
                await Task.Delay(500);
                checks.Add("external profile does not share app cookies");

                string currentExternal = external.View.Source.AbsoluteUri;
                Uri appUri = new Uri(appAddress);
                string blockedApp = appUri.GetLeftPart(UriPartial.Authority) + "/blocked";
                await external.View.CoreWebView2.ExecuteScriptAsync("fetch(" + Quote(blockedApp + "-subresource") + ", {mode:'no-cors', credentials:'include'}).catch(function(){})");
                await Task.Delay(300);
                external.View.CoreWebView2.Navigate(blockedApp);
                await Task.Delay(500);
                if (!string.Equals(external.View.Source.AbsoluteUri, currentExternal, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("external navigation reached the app origin");
                checks.Add("external navigation blocked from app origin");

                external.View.CoreWebView2.Navigate("file:///C:/Windows/win.ini");
                await Task.Delay(500);
                if (!string.Equals(external.View.Source.AbsoluteUri, currentExternal, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("file scheme navigation was not blocked");
                checks.Add("file scheme navigation blocked");

                external.View.CoreWebView2.Navigate(nextUrl);
                await WaitForSource(external, nextUrl, 15000);
                await Task.Delay(200);
                external.View.CoreWebView2.GoBack();
                await WaitForSource(external, currentExternal, 15000);
                await Task.Delay(200);
                UpdateToolbar();
                if (external.View.CoreWebView2.CanGoBack || !external.View.CoreWebView2.CanGoForward)
                    throw new InvalidOperationException("browser history was not at the expected back position (back=" + external.View.CoreWebView2.CanGoBack + ", forward=" + external.View.CoreWebView2.CanGoForward + ")");
                if (back.Enabled || !forward.Enabled) throw new InvalidOperationException("browser history controls did not update after back (back=" + back.Enabled + ", forward=" + forward.Enabled + ")");
                checks.Add("back and forward history");
                external.View.CoreWebView2.GoForward();
                await WaitForSource(external, nextUrl, 15000);
                await Task.Delay(200);
                UpdateToolbar();
                if (!back.Enabled || forward.Enabled) throw new InvalidOperationException("browser history controls did not update after forward (back=" + back.Enabled + ", forward=" + forward.Enabled + ")");
                external.View.CoreWebView2.Reload();
                await Task.Delay(500);
                checks.Add("reload");

                tabs.SelectedTab = app.Page;
                await app.View.CoreWebView2.ExecuteScriptAsync("location.href = URL.createObjectURL(new Blob(['lile-blob-ok'], {type:'text/plain'}))");
                await Task.Delay(500);
                if (app.View.Source == null || !app.View.Source.Scheme.Equals("blob", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("same-origin app blob navigation was blocked");
                string blobText = await app.View.CoreWebView2.ExecuteScriptAsync("document.body.innerText");
                if (blobText.IndexOf("lile-blob-ok", StringComparison.Ordinal) < 0)
                    throw new InvalidOperationException("same-origin app blob content did not load");
                checks.Add("same-origin blob navigation");
                SmokeExitCode = 0;
                File.WriteAllText(reportPath, "{\"ok\":true,\"checks\":[" + string.Join(",", checks.Select(Quote)) + "]}");
            }
            catch (Exception ex)
            {
                SmokeExitCode = 1;
                File.WriteAllText(reportPath, "{\"ok\":false,\"checks\":[" + string.Join(",", checks.Select(Quote)) + "],\"error\":" + Quote(ex.Message) + "}");
            }
            finally { Close(); }
        }

        public async Task RunBrowseSelfTestAsync(string nextUrl, string reportPath)
        {
            var checks = new List<string>();
            try
            {
                await StartAsync(initialAddress);
                BrowserTab external = await WaitForTab(v => v.Kind == ViewKind.External, 15000);
                if (!await WaitForFirstNavigation(external) || external.View.Source == null)
                    throw new InvalidOperationException("browse window did not load its initial page");
                checks.Add("standalone browse mode");

                string initial = external.View.Source.AbsoluteUri;
                external.View.CoreWebView2.Navigate(nextUrl);
                await WaitForSource(external, nextUrl, 15000);
                external.View.CoreWebView2.GoBack();
                await WaitForSource(external, initial, 15000);
                await Task.Delay(200);
                UpdateToolbar();
                if (back.Enabled || !forward.Enabled) throw new InvalidOperationException("standalone back controls did not update");
                external.View.CoreWebView2.GoForward();
                await WaitForSource(external, nextUrl, 15000);
                await Task.Delay(200);
                UpdateToolbar();
                if (!back.Enabled || forward.Enabled) throw new InvalidOperationException("standalone forward controls did not update");
                external.View.CoreWebView2.Reload();
                await Task.Delay(300);
                checks.Add("standalone browser history and reload");
                SmokeExitCode = 0;
                File.WriteAllText(reportPath, "{\"ok\":true,\"checks\":[" + string.Join(",", checks.Select(Quote)) + "]}");
            }
            catch (Exception ex)
            {
                SmokeExitCode = 1;
                File.WriteAllText(reportPath, "{\"ok\":false,\"checks\":[" + string.Join(",", checks.Select(Quote)) + "],\"error\":" + Quote(ex.Message) + "}");
            }
            finally { Close(); }
        }

        private async Task<bool> WaitForFirstNavigation(BrowserTab tab)
        {
            Task completed = await Task.WhenAny(tab.FirstNavigation.Task, Task.Delay(15000));
            return completed == tab.FirstNavigation.Task && await tab.FirstNavigation.Task;
        }

        private async Task<BrowserTab> WaitForTab(Func<BrowserTab, bool> predicate, int timeoutMs)
        {
            int elapsed = 0;
            while (elapsed < timeoutMs)
            {
                BrowserTab found = views.FirstOrDefault(predicate);
                if (found != null) return found;
                await Task.Delay(50);
                elapsed += 50;
            }
            throw new TimeoutException("timed out waiting for browser tab");
        }

        private async Task WaitForSource(BrowserTab tab, string expected, int timeoutMs)
        {
            Uri parsed;
            if (!TryHttpUri(expected, out parsed)) throw new InvalidOperationException("invalid smoke URL");
            int elapsed = 0;
            while (elapsed < timeoutMs)
            {
                if (tab.View.Source != null && SameOrigin(tab.View.Source, parsed) && tab.View.Source.AbsolutePath == parsed.AbsolutePath)
                    return;
                await Task.Delay(50);
                elapsed += 50;
            }
            throw new TimeoutException("timed out waiting for navigation to " + expected);
        }

        private static string Quote(string value)
        {
            return "\"" + value.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n") + "\"";
        }

        private void CloseCurrentTab()
        {
            BrowserTab tab = CurrentView();
            if (tab == null || (tab.Kind == ViewKind.App && views.Count == 1)) return;
            views.Remove(tab);
            tabs.TabPages.Remove(tab.Page);
            tab.View.Dispose();
            UpdateToolbar();
        }

        private BrowserTab CurrentView()
        {
            if (tabs.SelectedTab == null) return null;
            return views.FirstOrDefault(v => v.Page == tabs.SelectedTab);
        }

        private void UpdateAddress(BrowserTab tab)
        {
            if (CurrentView() != tab) return;
            string value = tab.Kind == ViewKind.App ? "Lite Cowork" : tab.View.Source == null ? "" : tab.View.Source.ToString();
            settingAddress = true;
            address.Text = value;
            address.ReadOnly = tab.Kind == ViewKind.App;
            settingAddress = false;
        }

        private void UpdateToolbar()
        {
            BrowserTab tab = CurrentView();
            UpdateWorkspaceChrome(tab);
            if (tab == null || tab.View.CoreWebView2 == null)
            {
                back.Enabled = forward.Enabled = reload.Enabled = false;
                address.Text = "";
                address.ReadOnly = appMode && tabs.SelectedTab == null;
                return;
            }
            back.Enabled = tab.View.CoreWebView2.CanGoBack;
            forward.Enabled = tab.View.CoreWebView2.CanGoForward;
            reload.Enabled = true;
            if (tab.Kind == ViewKind.App) address.ReadOnly = true;
            UpdateAddress(tab);
        }

        private void UpdateWorkspaceChrome(BrowserTab selected)
        {
            bool showBrowserChrome = selected != null && selected.Kind == ViewKind.External;
            toolbar.Visible = showBrowserChrome;
            status.Visible = showBrowserChrome;
            bool showTabHeaders = !appMode || views.Any(item => item.Kind == ViewKind.External);
            if (showTabHeaders)
            {
                tabs.Appearance = TabAppearance.Normal;
                tabs.SizeMode = TabSizeMode.Normal;
            }
            else
            {
                tabs.Appearance = TabAppearance.FlatButtons;
                tabs.SizeMode = TabSizeMode.Fixed;
                tabs.ItemSize = new System.Drawing.Size(1, 1);
            }
            if (showBrowserChrome && (status.Text == "Ready" || status.Text == "就绪"))
                status.Text = chineseUi ? "Ctrl+L 地址 · Ctrl+T 新标签 · Ctrl+W 关闭" : "Ctrl+L address · Ctrl+T new tab · Ctrl+W close";
        }

        private void UpdateAddressWidth()
        {
            int fixedWidth = back.Width + forward.Width + reload.Width + go.Width + newTab.Width + closeTab.Width;
            int controlMargins = toolbar.Controls.Count * 6;
            address.Width = Math.Max(160, toolbar.ClientSize.Width - toolbar.Padding.Horizontal - fixedWidth - controlMargins);
        }

        private void AddressKeyDown(object sender, KeyEventArgs e)
        {
            if (e.KeyCode != Keys.Enter) return;
            e.SuppressKeyPress = true;
            NavigateAddress();
        }

        private void NavigateAddress()
        {
            if (settingAddress) return;
            BrowserTab tab = CurrentView();
            if (tab == null || tab.Kind != ViewKind.External || tab.View.CoreWebView2 == null) return;
            string value = address.Text.Trim();
            if (value.IndexOf(' ') >= 0 || value.IndexOf('.') < 0) value = "https://www.google.com/search?q=" + Uri.EscapeDataString(value);
            else if (!value.Contains("://")) value = "https://" + value;
            Uri uri;
            if (!TryHttpUri(value, out uri) || IsAppOrigin(uri) || IsLoopback(uri.Host))
            {
                SetStatus("Address must be a public HTTP(S) URL.");
                return;
            }
            tab.View.CoreWebView2.Navigate(uri.AbsoluteUri);
        }

        private bool IsAppOrigin(Uri uri) { return appOrigin != null && SameOrigin(uri, appOrigin); }

        // ---- Voice typing (Win+H) ------------------------------------------------
        // The page never sends key data. It only asks the host to send one fixed
        // Windows+H shortcut, and only after a trusted human click on the main
        // composer mic button in the top-level document of the app origin.
        private const string VoicePath = "/__lile/voice-type";

        private string BuildVoiceScript()
        {
            string origin = appOrigin.GetLeftPart(UriPartial.Authority);
            string endpoint = origin + appRootPath + VoicePath + "?s=";
            // Trusted-click gate. The grant is created inside an isTrusted click
            // listener, is bound to this document, is consumed at most once and
            // expires quickly. The page is given no public request entry point
            // and no secret: only a real human click on the mic button of the
            // main composer can reach the host, and the host confirms the grant
            // itself before any shortcut is sent.
            return ";(function(){"
                + "if(window.top!==window.self)return;"
                + "if(location.origin!=='" + origin + "')return;"
                + "var root='" + appRootPath + "';"
                + "var here=location.pathname||'/';"
                + "if(here!==root&&here!==root+'/')return;"
                + "var seq=0;"
                + "var pending=null;"
                + "var used=true;"
                + "var docId=Math.random().toString(36).slice(2)+Date.now().toString(36);"
                + "function consume(){if(used||!pending)return null;used=true;var g=pending;pending=null;return g;}"
                + "function post(){try{"
                + "fetch('" + endpoint + "'+seq,{method:'GET',credentials:'same-origin',cache:'no-store',mode:'same-origin'}).catch(function(){});"
                + "}catch(e){}}"
                + "document.addEventListener('click',function(e){"
                + "if(!e.isTrusted)return;"
                + "var n=e.target;if(!n||!n.closest)return;"
                + "var b=n.closest('button[data-voice-type]');if(!b)return;"
                // Selector identity: the mic must belong to the main composer pair,
                // so an unrelated button[data-voice-type] can never arm the bridge.
                + "var c=b.closest('[data-voice-composer=\"main\"]');if(!c)return;"
                + "var d=c.querySelector('textarea[data-voice-draft]');if(!d)return;"
                // The grant is stamped at click time, never at consumption time.
                + "seq=seq+1;pending={seq:seq,docId:docId,at:Date.now()};used=false;"
                + "setTimeout(post,0);"
                + "},true);"
                + "Object.defineProperty(window,'__lileVoice',{value:Object.freeze({"
                + "consume:consume,invalidate:function(){used=true;pending=null;}})});"
                + "})();";
        }

        private bool TryReadVoiceRequest(string requestUri, out int seq)
        {
            seq = 0;
            if (appOrigin == null) return false;
            Uri uri;
            if (!Uri.TryCreate(requestUri, UriKind.Absolute, out uri)) return false;
            if (!SameOrigin(uri, appOrigin)) return false;
            string seqText = null;
            string query = uri.Query;
            if (query.StartsWith("?", StringComparison.Ordinal)) query = query.Substring(1);
            string[] parts = query.Split('&');
            for (int i = 0; i < parts.Length; i++)
            {
                int eq = parts[i].IndexOf('=');
                string key = eq < 0 ? parts[i] : parts[i].Substring(0, eq);
                string value = eq < 0 ? "" : parts[i].Substring(eq + 1);
                if (key == "s") seqText = value;
            }
            if (seqText == null) return false;
            int parsed;
            if (!int.TryParse(seqText, out parsed) || parsed < 0) return false;
            seq = parsed;
            return true;
        }

        private bool IsVoicePath(string requestUri)
        {
            if (appOrigin == null) return false;
            Uri uri;
            if (!Uri.TryCreate(requestUri, UriKind.Absolute, out uri)) return false;
            if (!SameOrigin(uri, appOrigin)) return false;
            return string.Equals(uri.AbsolutePath, voiceRequestPath, StringComparison.Ordinal);
        }

        private async void HandleVoiceRequest(BrowserTab tab, int seq)
        {
            string reason = await CheckVoiceRequest(tab, seq);
            if (reason != null)
            {
                if (reason == "duplicate") return; // the same click already submitted one shortcut
                InvalidateVoiceGrant(tab);
                SetStatus(VoiceStatusText(false, reason));
                NotifyVoiceResult(tab, "denied", reason);
                return;
            }
            lastVoiceSent = DateTime.UtcNow;
            bool sent = SendVoiceShortcut(voiceDocId, voiceSeq);
            SetStatus(VoiceStatusText(sent, sent ? "" : "key-send-failed"));
            NotifyVoiceResult(tab, sent ? (voiceDryRun ? "dry-run" : "submitted") : "failed", sent ? "" : "key-send-failed");
        }

        private async Task<string> CheckVoiceRequest(BrowserTab tab, int seq)
        {
            if (!appMode || appOrigin == null) return "not-app-mode";
            if (tab.Kind != ViewKind.App) return "external-view";
            if (tab.View.IsDisposed || IsDisposed) return "closed";
            if (tabs.SelectedTab != tab.Page) return "not-active-tab";
            if (!IsForeground()) return "not-foreground";
            if (!IsExactAppPage(tab)) return "not-app-page";
            string probe;
            try { probe = await tab.View.CoreWebView2.ExecuteScriptAsync(VoiceGrantProbe); }
            catch (InvalidOperationException) { return "page-closed"; }
            catch (System.Runtime.InteropServices.COMException) { return "page-closed"; }
            probe = (probe == null ? "" : probe).Trim().Trim('"');
            string[] parts = probe.Split('|');
            if (parts.Length < 5) return "probe-error";
            int code;
            int grantSeq;
            long grantAt;
            long pageNow;
            if (!int.TryParse(parts[0], out code)) return "probe-error";
            if (!int.TryParse(parts[1], out grantSeq)) return "probe-error";
            string docId = parts[2];
            if (!long.TryParse(parts[3], out grantAt)) return "probe-error";
            if (!long.TryParse(parts[4], out pageNow)) return "probe-error";
            if (code == 1) return "not-top-frame";
            if (code == 7) return "voice-unsupported";
            if (code == 8) return voiceDocId != null && seq == voiceSeq ? "duplicate" : "no-grant";
            if (code != 0) return VoiceProbeReason(code);
            if (grantSeq <= 0) return "not-trusted-click";
            if (grantSeq != seq) return "seq-mismatch";
            long age = pageNow - grantAt;
            if (age < 0 || age > 5000) return "stale-grant";
            if (voiceDocId == null || voiceDocId != docId) voiceSeq = 0; // new document: rebase the counter
            if (grantSeq <= voiceSeq) return "replayed-grant";
            voiceDocId = docId;
            voiceSeq = grantSeq;
            // Re-check every precondition immediately before the fixed shortcut.
            if (tabs.SelectedTab != tab.Page) return "not-active-tab";
            if (!IsForeground()) return "not-foreground";
            if (!IsExactAppPage(tab)) return "not-app-page";
            if (!tab.View.ContainsFocus) return "view-not-focused";
            if (VoiceKeys.AnyModifierHeld()) return "modifier-held";
            if ((DateTime.UtcNow - lastVoiceSent).TotalSeconds < 1.5) return "too-soon";
            return null;
        }

        private static string VoiceProbeReason(int code)
        {
            if (code == 2) return "no-active-element";
            if (code == 3) return "not-textarea";
            if (code == 4) return "not-voice-draft";
            if (code == 5) return "no-mic-button";
            if (code == 9) return "document-not-focused";
            if (code == 10) return "focus-not-in-composer";
            if (code == 11) return "not-main-composer";
            return "probe-error";
        }

        private bool IsForeground()
        {
            // Form.Focused is not reliable for a container form, so the foreground
            // window handle is compared with this form's own handle instead.
            if (!IsHandleCreated) return false;
            IntPtr foreground = VoiceKeys.GetForegroundWindow();
            if (foreground == IntPtr.Zero) return false;
            return foreground == this.Handle;
        }

        private bool SendVoiceShortcut(string docId, int seq)
        {
            if (!voiceDryRun) return VoiceKeys.SendVoiceTypingShortcut();
            try
            {
                string line = DateTime.UtcNow.ToString("o") + " voice-intent Win+H doc=" + docId + " seq=" + seq + Environment.NewLine;
                File.AppendAllText(voiceDryRunFile, line, System.Text.Encoding.UTF8);
            }
            catch (IOException) { return false; }
            catch (UnauthorizedAccessException) { return false; }
            return true;
        }

        private static string AppRootPath(string address)
        {
            if (string.IsNullOrEmpty(address)) return "";
            Uri uri;
            if (!Uri.TryCreate(address, UriKind.Absolute, out uri)) return "";
            string path = uri.AbsolutePath;
            if (path == "/") return "";
            return path.TrimEnd('/');
        }

        private bool IsExactAppPage(BrowserTab tab)
        {
            Uri source = tab.View.Source;
            if (source == null || appOrigin == null) return false;
            if (!SameOrigin(source, appOrigin)) return false;
            string path = source.AbsolutePath;
            return path == appRootPath || path == appRootPath + "/";
        }

        private void NotifyVoiceResult(BrowserTab tab, string status, string reason)
        {
            if (tab.View.IsDisposed || IsDisposed) return;
            string script = "(function(){try{window.dispatchEvent(new CustomEvent('lile-voice-type',{detail:{status:'"
                + status + "',reason:'" + reason + "'}}));}catch(e){}})();";
            try { tab.View.CoreWebView2.ExecuteScriptAsync(script); }
            catch (InvalidOperationException) { }
            catch (System.Runtime.InteropServices.COMException) { }
        }

        private void InvalidateVoiceGrant(BrowserTab tab)
        {
            if (tab.Kind != ViewKind.App || tab.View.IsDisposed || IsDisposed) return;
            try { tab.View.CoreWebView2.ExecuteScriptAsync("try{if(window.__lileVoice&&window.__lileVoice.invalidate)window.__lileVoice.invalidate();}catch(e){}"); }
            catch (InvalidOperationException) { }
            catch (System.Runtime.InteropServices.COMException) { }
        }

        private string VoiceStatusText(bool started, string reason)
        {
            if (started && voiceDryRun) return chineseUi ? "演练：已记录一次 Win+H 请求，未发送按键。" : "Dry run: one Win+H request recorded, no keys sent.";
            if (started) return chineseUi ? "已发送 Win+H 语音输入快捷键。" : "Voice typing shortcut (Win+H) submitted.";
            if (chineseUi) return "未发送语音输入快捷键（" + reason + "）。请按 Win+H 手动输入。";
            return "Voice typing shortcut was not submitted (" + reason + "). Press Win+H to dictate.";
        }

        // Consumes the pending click grant and reports the grant, the page clock and
        // the focus state of the top-level app document in one round trip.
        // Format: code|seq|docId|grantedAt|pageNow
        private const string VoiceGrantProbe =
            "(function(){try{"
            + "if(window.top!==window.self)return '1|-1||0|0';"
            + "var v=window.__lileVoice;"
            + "if(!v||typeof v.consume!=='function')return '7|-1||0|0';"
            + "var g=v.consume();"
            + "if(!g)return '8|-1||0|0';"
            + "var now=Date.now();"
            + "var a=document.activeElement;var code=0;"
            + "var c=document.querySelector('[data-voice-composer=\"main\"]');"
            + "if(!a)code=2;"
            + "else if(!c)code=11;"
            + "else if(!c.querySelector('textarea[data-voice-draft]'))code=4;"
            + "else if(!c.querySelector('button[data-voice-type]'))code=5;"
            + "else if(!document.hasFocus())code=9;"
            + "else{"
            + "var tag=a.tagName?a.tagName.toUpperCase():'';"
            + "var isDraft=tag==='TEXTAREA'&&a.hasAttribute&&a.hasAttribute('data-voice-draft');"
            + "var isMic=tag==='BUTTON'&&a.hasAttribute&&a.hasAttribute('data-voice-type');"
            + "if(!isDraft&&!isMic)code=10;"
            + "}"
            + "return code+'|'+g.seq+'|'+g.docId+'|'+g.at+'|'+now;"
            + "}catch(e){return '6|-1||0|0';}})()";

        private bool IsSameAppBlob(string value)
        {
            if (appOrigin == null || string.IsNullOrEmpty(value)) return false;
            string prefix = "blob:" + appOrigin.GetLeftPart(UriPartial.Authority) + "/";
            return value.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
        }

        private bool AllowedResource(BrowserTab tab, string value, out Uri uri)
        {
            uri = null;
            if (!Uri.TryCreate(value, UriKind.Absolute, out uri)) return false;
            if (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps)
            {
                if (tab.Kind == ViewKind.App) return SameOrigin(uri, appOrigin);
                if (IsAppOrigin(uri)) return false;
                return allowLoopbackForSmoke || !IsLoopback(uri.Host);
            }
            if (string.Equals(uri.Scheme, "data", StringComparison.OrdinalIgnoreCase)) return true;
            if (string.Equals(uri.Scheme, "blob", StringComparison.OrdinalIgnoreCase))
            {
                if (tab.Kind == ViewKind.App) return IsSameAppBlob(value);
                Uri current = tab.View.Source;
                if (current == null) return false;
                string prefix = "blob:" + current.GetLeftPart(UriPartial.Authority) + "/";
                return value.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
            }
            return false;
        }
        private static bool SameOrigin(Uri a, Uri b)
        {
            return a != null && b != null && string.Equals(a.Scheme, b.Scheme, StringComparison.OrdinalIgnoreCase) && string.Equals(a.Host, b.Host, StringComparison.OrdinalIgnoreCase) && a.Port == b.Port;
        }

        internal static bool TryHttpUri(string value, out Uri uri)
        {
            uri = null;
            if (string.IsNullOrWhiteSpace(value) || !Uri.TryCreate(value, UriKind.Absolute, out uri)) return false;
            if ((uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) || !string.IsNullOrEmpty(uri.UserInfo)) return false;
            return true;
        }

        private static bool IsLoopback(string host)
        {
            if (string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase) || host.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase)) return true;
            IPAddress ip;
            return IPAddress.TryParse(host, out ip) && IPAddress.IsLoopback(ip);
        }

        private static string CleanTitle(string value)
        {
            if (string.IsNullOrWhiteSpace(value)) return "Browser";
            value = value.Replace("\r", " ").Replace("\n", " ");
            return value.Length > 30 ? value.Substring(0, 27) + "…" : value;
        }

        private void SetStatus(string value) { status.Text = value; }

        private void ShowStartupError(Exception ex)
        {
            string message = ex.Message;
            if (message.IndexOf("WebView2 Runtime", StringComparison.OrdinalIgnoreCase) >= 0 || message.IndexOf("CoreWebView2", StringComparison.OrdinalIgnoreCase) >= 0)
                message = "Microsoft Edge WebView2 Runtime is unavailable. Install or repair the Evergreen Runtime, then reopen Lite Cowork.\r\n\r\n" + message;
            MessageBox.Show(this, message, "Lite Cowork", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            if (args.Length == 5 && args[0] == "--self-test")
            {
                Uri appUri, externalUri, nextUri;
                if (!MainForm.TryParseInitial(true, args[1], out appUri) || !MainForm.TryHttpUri(args[2], out externalUri) || !MainForm.TryHttpUri(args[3], out nextUri))
                    return 2;
                MainForm testForm = new MainForm(true, appUri.AbsoluteUri, true);
                testForm.WindowState = FormWindowState.Minimized;
                testForm.Shown += async delegate { await testForm.RunSelfTestAsync(externalUri.AbsoluteUri, nextUri.AbsoluteUri, args[4]); };
                Application.Run(testForm);
                return testForm.SmokeExitCode;
            }
            if (args.Length == 4 && args[0] == "--self-test-browse")
            {
                Uri initialUri, nextUri;
                if (!MainForm.TryHttpUri(args[1], out initialUri) || !MainForm.TryHttpUri(args[2], out nextUri)) return 2;
                MainForm testForm = new MainForm(false, initialUri.AbsoluteUri, true);
                testForm.WindowState = FormWindowState.Minimized;
                testForm.Shown += async delegate { await testForm.RunBrowseSelfTestAsync(nextUri.AbsoluteUri, args[3]); };
                Application.Run(testForm);
                return testForm.SmokeExitCode;
            }
            if (args.Length != 2 || (args[0] != "--app" && args[0] != "--browse"))
            {
                MessageBox.Show("Usage: lile-browser.exe --app <URL> | --browse <URL>", "Lite Cowork", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return 2;
            }
            Uri initial;
            if (!MainForm.TryParseInitial(args[0] == "--app", args[1], out initial))
            {
                MessageBox.Show("The address must be an absolute HTTP(S) URL without embedded credentials.", "Lite Cowork", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return 2;
            }
            try
            {
                MainForm form = new MainForm(args[0] == "--app", initial.AbsoluteUri);
                form.Shown += async delegate
                {
                    try { await form.StartAsync(initial.AbsoluteUri); }
                    catch (Exception ex) { MessageBox.Show(form, "Unable to start WebView2. Confirm the Evergreen Runtime is installed.\r\n\r\n" + ex.Message, "Lite Cowork", MessageBoxButtons.OK, MessageBoxIcon.Error); form.Close(); }
                };
                Application.Run(form);
                return 0;
            }
            catch (Exception ex)
            {
                MessageBox.Show(ex.Message, "Lite Cowork", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }
    }
}
