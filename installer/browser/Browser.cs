using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace LileBrowser
{
    internal enum ViewKind { App, External }

    internal static class VoiceKeys
    {
        public const uint InputKeyboard = 1;
        public const uint KeyEventKeyUp = 0x0002;
        public const uint KeyEventScanCode = 0x0008;
        public const uint KeyEventExtendedKey = 0x0001;

        [StructLayout(LayoutKind.Sequential)]
        public struct KeyEvent
        {
            public ushort VirtualKey;
            public ushort ScanCode;
            public uint Flags;
            public uint Time;
            public IntPtr ExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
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

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint count, Input[] inputs, int size);

        [DllImport("user32.dll")]
        private static extern uint MapVirtualKey(uint code, uint mapType);

        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int virtualKey);

        [DllImport("user32.dll")]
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
            int size = Marshal.SizeOf(typeof(Input));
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
        public string LiteResourcePrefix = "";
        public readonly TaskCompletionSource<bool> FirstNavigation = new TaskCompletionSource<bool>();

        public BrowserTab(ViewKind kind, string title)
        {
            Kind = kind;
            View = new WebView2 { Dock = DockStyle.Fill, AllowExternalDrop = false };
            Page = new TabPage(title);
            Page.Controls.Add(View);
        }
    }

    internal sealed class MainForm : Form
    {
        private readonly string appAddress;
        private readonly string initialAddress;
        private readonly Uri appOrigin;
        private readonly string appData;
        private readonly string externalData;
        private readonly bool appMode;
        private bool pageCaptionReady;
        private bool restoringFrame;
        private bool chineseUi;
        private readonly bool allowLoopbackForSmoke;
        private readonly bool voiceDryRun;
        private readonly string voiceDryRunFile;
        private readonly string appRootPath;
        private readonly string voiceRequestPath;
        private int voiceSeq;
        private string voiceDocId;
        private DateTime lastVoiceSent = DateTime.MinValue;
        private bool updatingWindowRegion;
        private int appliedRegionWidth = -1, appliedRegionHeight = -1, appliedRegionRadius = -1;
        private bool appliedRegionSquare;
        private bool voiceHotkeysEnabled;
        private bool voiceSpaceEnabled;
        private bool voiceVEnabled;
        private DateTime voiceHotkeyGrantUntil = DateTime.MinValue;
        private const int VoiceHotkeySpaceId = 0x4C31;
        private const int VoiceHotkeyVId = 0x4C32;
        private readonly TabControl tabs = new TabControl();
        private readonly FlowLayoutPanel toolbar = new FlowLayoutPanel {
            Dock = DockStyle.Top, Height = 38, Padding = new Padding(5, 4, 5, 2), WrapContents = false
        };
        private readonly TextBox address = new TextBox();
        private readonly Button back = new Button();
        private readonly Button forward = new Button();
        private readonly Button reload = new Button();
        private readonly Button go = new Button();
        private readonly Button newTab = new Button();
        private readonly Button closeTab = new Button();
        private readonly Label status = new Label();
        private readonly List<BrowserTab> views = new List<BrowserTab>();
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
            appMode = isApp;
            chineseUi = System.Globalization.CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";
            Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            allowLoopbackForSmoke = allowLoopbackForTest;
            this.initialAddress = initialAddress;
            appAddress = isApp ? initialAddress : "";
            Uri parsedApp = null;
            if (isApp && (!TryHttpUri(initialAddress, out parsedApp) || !IsLoopback(parsedApp.Host)))
                throw new ArgumentException("The app URL must use HTTP or HTTPS on a loopback host.");
            appOrigin = isApp ? parsedApp : null;
            appRootPath = isApp ? AppRootPath(appAddress) : "";
            voiceRequestPath = appRootPath + VoicePath;
            string dryRun = Environment.GetEnvironmentVariable("LILE_BROWSER_VOICE_DRYRUN");
            voiceDryRun = string.Equals(dryRun, "1", StringComparison.Ordinal) || string.Equals(dryRun, "true", StringComparison.OrdinalIgnoreCase);
            string dryRunFile = Environment.GetEnvironmentVariable("LILE_BROWSER_VOICE_DRYRUN_FILE");
            voiceDryRunFile = string.IsNullOrWhiteSpace(dryRunFile)
                ? Path.Combine(Path.GetTempPath(), "lile-voice-dryrun.log")
                : Path.GetFullPath(dryRunFile);

            string customData = Environment.GetEnvironmentVariable("LILE_BROWSER_DATA_DIR");
            string root = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string profiles = string.IsNullOrWhiteSpace(customData) ? Path.Combine(root, "lile", "browser-data") : Path.GetFullPath(customData);
            appData = Path.Combine(profiles, "app");
            externalData = Path.Combine(profiles, "external");

            Text = isApp
                ? (chineseUi ? "Lite Cowork · 工作区" : "Lite Cowork · Workspace")
                : "Lite Cowork · Browser";
            Width = 1120;
            Height = 760;
            StartPosition = FormStartPosition.CenterScreen;
            MinimumSize = new System.Drawing.Size(640, 420);
            SizeChanged += delegate { UpdateWindowCorners(); };
            DpiChanged += delegate { UpdateWindowCorners(); };

            back.Text = "←"; back.Width = 38; back.Enabled = false; back.Click += delegate { BrowserTab v = CurrentView(); if (v != null && v.View.CoreWebView2 != null) v.View.CoreWebView2.GoBack(); };
            forward.Text = "→"; forward.Width = 38; forward.Enabled = false; forward.Click += delegate { BrowserTab v = CurrentView(); if (v != null && v.View.CoreWebView2 != null) v.View.CoreWebView2.GoForward(); };
            reload.Text = "↻"; reload.Width = 38; reload.Click += delegate { BrowserTab v = CurrentView(); if (v != null && v.View.CoreWebView2 != null) v.View.CoreWebView2.Reload(); };
            address.Width = 690; address.Anchor = AnchorStyles.Left | AnchorStyles.Right; address.KeyDown += AddressKeyDown;
            go.Text = "Go"; go.Width = 44; go.Click += delegate { NavigateAddress(); };
            newTab.Text = "+"; newTab.Width = 34; newTab.Click += delegate { OpenBrowserTab(); };
            closeTab.Text = "×"; closeTab.Width = 34; closeTab.Click += delegate { CloseCurrentTab(); };
            toolbar.Controls.AddRange(new Control[] { back, forward, reload, address, go, newTab, closeTab });
            tabs.Dock = DockStyle.Fill;
            tabs.SelectedIndexChanged += delegate { UpdateToolbar(); };
            status.Dock = DockStyle.Bottom;
            status.Height = 20;
            status.Padding = new Padding(6, 2, 0, 0);
            status.Text = "Ready";
            SizeChanged += delegate
            {
                BrowserTab current = CurrentView();
                if (pageCaptionReady && current != null && current.View.CoreWebView2 != null)
                    try { current.View.CoreWebView2.PostWebMessageAsString(WindowState == FormWindowState.Maximized ? "lc:maximized" : "lc:normal"); }
                    catch (InvalidOperationException) { }
            };
            Controls.Add(tabs);
            Controls.Add(status);
            Controls.Add(toolbar);
            UpdateWorkspaceChrome(null);
            FormClosing += delegate { DisableVoiceHotkeys(); foreach (BrowserTab item in views.ToArray()) item.View.Dispose(); };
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
            core.Settings.IsWebMessageEnabled = tab.Kind == ViewKind.App;
            if (tab.Kind == ViewKind.App)
            {
                core.WebMessageReceived += delegate(object sender, CoreWebView2WebMessageReceivedEventArgs e)
                {
                    Uri messageSource;
                    if (tab != CurrentView() || views.Count != 1 || tab.View.Source == null
                        || !TryHttpUri(e.Source, out messageSource) || !SameOrigin(messageSource, appOrigin)) return;
                    string command;
                    try { command = e.TryGetWebMessageAsString(); } catch (ArgumentException) { return; }
                    const string mcpCapturePrefix = "lc:mcp-capture:";
                    Uri topSource;
                    string desktopPath = messageSource.AbsolutePath;
                    if (string.Equals(desktopPath, "/api/desktop", StringComparison.OrdinalIgnoreCase)
                        && IsLiteAppsQuery(messageSource.Query))
                    {
                        if (command.StartsWith("lc:lite-register:", StringComparison.Ordinal))
                        {
                            string candidate = command.Substring("lc:lite-register:".Length);
                            if (TryLiteResourcePrefix(candidate, out topSource))
                            {
                                tab.LiteResourcePrefix = topSource.AbsoluteUri;
                                NotifyHost(tab, "lc:lite-registered:" + topSource.AbsoluteUri);
                            }
                            return;
                        }
                        if (command.StartsWith("lc:lite-unregister:", StringComparison.Ordinal))
                        {
                            string candidate = command.Substring("lc:lite-unregister:".Length);
                            if (!string.IsNullOrEmpty(tab.LiteResourcePrefix) && string.Equals(candidate, tab.LiteResourcePrefix, StringComparison.Ordinal)) tab.LiteResourcePrefix = "";
                            return;
                        }
                    }
                    if (command.StartsWith(mcpCapturePrefix, StringComparison.Ordinal))
                    {
                        string frameId = command.Substring(mcpCapturePrefix.Length);
                        if (frameId.Length > 96 || frameId.Length == 0 || frameId.Any(ch => !(char.IsLetterOrDigit(ch) || ch == '-' || ch == '_'))) return;
                        CaptureMcpFrame(tab, frameId);
                        return;
                    }
                    const string mcpZoomPrefix = "lc:mcp-zoom:";
                    if (command.StartsWith(mcpZoomPrefix, StringComparison.Ordinal))
                    {
                        int percent;
                        if (int.TryParse(command.Substring(mcpZoomPrefix.Length), System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out percent)
                            && percent >= 50 && percent <= 200)
                        {
                            tab.View.ZoomFactor = percent / 100.0;
                            NotifyHost(tab, "lc:zoom:" + percent.ToString(System.Globalization.CultureInfo.InvariantCulture));
                        }
                        return;
                    }
                    if (command == "lc:mcp-window:normal" || command == "lc:mcp-window:maximized")
                    {
                        FormWindowState requested = command == "lc:mcp-window:maximized" ? FormWindowState.Maximized : FormWindowState.Normal;
                        if (WindowState != requested) WindowState = requested;
                        PostCaptionState(tab);
                        return;
                    }
                    if (command == "lc:ready")
                    {
                        SetCaptionReady(true);
                        PostCaptionState(tab);
                        return;
                    }
                    if (command == "lc:voice-on") { EnableVoiceHotkeys(tab); return; }
                    if (command == "lc:voice-on-v") { EnableVoiceHotkeyV(tab); return; }
                    if (command == "lc:voice-off") { DisableVoiceHotkeys(); NotifyHost(tab, "lc:voice-disabled"); return; }
                    if (command == "lc:focused") { HandleVoiceHotkeyFocus(tab); return; }
                    HandleCaptionMessage(tab, command);
                };
            }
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
            core.WebResourceRequested += delegate(object sender, CoreWebView2WebResourceRequestedEventArgs e)
            {
                int voiceSeq = 0;
                if (tab.Kind == ViewKind.App && IsVoicePath(e.Request.Uri))
                {
                    // The voice request never reaches the app server: the host answers it here.
                    e.Response = core.Environment.CreateWebResourceResponse(null, 204, "No Content", "Content-Length: 0");
                    if (TryReadVoiceRequest(e.Request.Uri, out voiceSeq))
                    {
                        int seq = voiceSeq;
                        BeginInvoke(new Action(delegate { HandleVoiceRequest(tab, seq); }));
                    }
                    return;
                }
                Uri resource;
                if (!AllowedResource(tab, e.Request.Uri, out resource))
                    e.Response = core.Environment.CreateWebResourceResponse(null, 403, "Blocked", "Content-Type: text/plain");
            };
            core.NavigationStarting += delegate(object sender, CoreWebView2NavigationStartingEventArgs e)
            {
                Uri targetUri;
                bool valid = TryHttpUri(e.Uri, out targetUri);
                if (tab.Kind == ViewKind.App)
                {
                    tab.LiteResourcePrefix = "";
                    SetCaptionReady(false);
                    // A new document invalidates any pending voice click grant.
                    voiceDocId = null;
                    voiceSeq = 0;
                    if ((valid && SameOrigin(targetUri, appOrigin)) || IsSameAppBlob(e.Uri)) return;
                    e.Cancel = true;
                    if (valid && e.IsUserInitiated && !IsAppOrigin(targetUri))
                        OpenSystemBrowser(targetUri);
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
                    tab.View.CoreWebView2.Navigate(targetUri.AbsoluteUri);
                else if (tab.Kind == ViewKind.App)
                    OpenSystemBrowser(targetUri);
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
                if (e.IsSuccess && tab.Kind == ViewKind.App && tab == CurrentView() && views.Count == 1 && tab.View.Source != null && SameOrigin(tab.View.Source, appOrigin))
                    try { tab.View.CoreWebView2.PostWebMessageAsString("lc:probe"); } catch (InvalidOperationException) { }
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
                    Text = chineseUi ? "Lite Cowork · 工作区" : "Lite Cowork · Workspace";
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

        private async void OpenExternalTab(string target)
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
            }
            catch (Exception ex) { ShowStartupError(ex); }
        }

        private void OpenSystemBrowser(Uri target)
        {
            Uri validated;
            if (target == null || !TryHttpUri(target.AbsoluteUri, out validated) || IsAppOrigin(validated))
            {
                SetStatus("Only public HTTP(S) links can be opened in Chrome.");
                return;
            }
            target = validated;
            string dryRunPath = Environment.GetEnvironmentVariable("LILE_BROWSER_EXTERNAL_DRYRUN_FILE");
            if (!string.IsNullOrWhiteSpace(dryRunPath))
            {
                try { File.AppendAllText(Path.GetFullPath(dryRunPath), target.AbsoluteUri + Environment.NewLine, Encoding.UTF8); }
                catch (Exception ex) { SetStatus("Could not record external link test: " + ex.Message); return; }
                return;
            }
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string programFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string[] candidates = new string[] {
                Path.Combine(local, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(programFilesX86, "Google", "Chrome", "Application", "chrome.exe")
            };
            string chrome = candidates.FirstOrDefault(File.Exists);
            if (chrome == null)
            {
                SetStatus("Google Chrome is not installed. External links were not opened.");
                return;
            }
            try
            {
                ProcessStartInfo start = new ProcessStartInfo();
                start.FileName = chrome;
                start.Arguments = "\"" + target.AbsoluteUri.Replace("\"", "") + "\"";
                start.UseShellExecute = false;
                Process.Start(start);
            }
            catch (Exception ex) { SetStatus("Could not open this link in Chrome: " + ex.Message); }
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

        private void UpdateWorkspaceChrome(BrowserTab selected)
        {
            bool external = selected != null && selected.Kind == ViewKind.External;
            toolbar.Visible = !appMode || external;
            status.Visible = !appMode || external;
            bool singleWorkspace = appMode && views.Count <= 1 && !external;
            tabs.Appearance = singleWorkspace ? TabAppearance.FlatButtons : TabAppearance.Normal;
            tabs.SizeMode = singleWorkspace ? TabSizeMode.Fixed : TabSizeMode.Normal;
            tabs.ItemSize = singleWorkspace ? new System.Drawing.Size(1, 1) : System.Drawing.Size.Empty;
            if (!singleWorkspace) SetCaptionReady(false);
            else if (!pageCaptionReady && selected != null && selected.View.CoreWebView2 != null && selected.View.Source != null && SameOrigin(selected.View.Source, appOrigin))
                try { selected.View.CoreWebView2.PostWebMessageAsString("lc:probe"); } catch (InvalidOperationException) { }
        }

        private bool IsTrustedCaptionPage(BrowserTab tab, string source)
        {
            Uri uri;
            return appMode && tab != null && tab == CurrentView() && tab.Kind == ViewKind.App && views.Count == 1
                && pageCaptionReady && TryHttpUri(source, out uri) && SameOrigin(uri, appOrigin);
        }

        private void SetCaptionReady(bool ready)
        {
            if (!appMode || restoringFrame) return;
            bool allowed = ready && views.Count == 1 && CurrentView() != null && CurrentView().Kind == ViewKind.App;
            if (pageCaptionReady == allowed) return;
            if (!allowed) DisableVoiceHotkeys();
            BrowserTab oldTab = views.FirstOrDefault(v => v.Kind == ViewKind.App);
            if (!allowed && pageCaptionReady && oldTab != null && oldTab.View.CoreWebView2 != null)
                try { oldTab.View.CoreWebView2.PostWebMessageAsString("lc:off"); } catch (InvalidOperationException) { }
            pageCaptionReady = allowed;
            restoringFrame = true;
            try
            {
                FormBorderStyle = allowed ? FormBorderStyle.None : FormBorderStyle.Sizable;
                if (allowed)
                {
                    int style = GetWindowLong(Handle, -16);
                    style = (style & ~0x00C00000) | 0x00040000 | 0x00020000 | 0x00010000 | 0x00080000;
                    SetWindowLong(Handle, -16, style);
                    SetWindowPos(Handle, IntPtr.Zero, 0, 0, 0, 0, 0x0027);
                }
            }
            finally { restoringFrame = false; }
        }

        private void PostCaptionState(BrowserTab tab)
        {
            if (tab == null || tab.View.CoreWebView2 == null || tab != CurrentView() || tab.Kind != ViewKind.App) return;
            if (!IsTrustedCaptionPage(tab, tab.View.Source == null ? "" : tab.View.Source.AbsoluteUri)) return;
            try { tab.View.CoreWebView2.PostWebMessageAsString(WindowState == FormWindowState.Maximized ? "lc:maximized" : "lc:normal"); }
            catch (InvalidOperationException) { }
            try { tab.View.CoreWebView2.PostWebMessageAsString("lc:zoom:" + Math.Round(tab.View.ZoomFactor * 100.0).ToString(System.Globalization.CultureInfo.InvariantCulture)); }
            catch (InvalidOperationException) { }
        }

        private async void CaptureMcpFrame(BrowserTab tab, string frameId)
        {
            if (tab == null || tab.Kind != ViewKind.App || tab != CurrentView() || tab.View.CoreWebView2 == null) return;
            try
            {
                using (MemoryStream stream = new MemoryStream())
                {
                    await tab.View.CoreWebView2.CapturePreviewAsync(CoreWebView2CapturePreviewImageFormat.Png, stream);
                    string data = "data:image/png;base64," + Convert.ToBase64String(stream.ToArray());
                    NotifyHost(tab, "lc:mcp-frame:" + frameId + ":" + data);
                }
            }
            catch (Exception ex)
            {
                NotifyHost(tab, "lc:mcp-frame:" + frameId + ":error:" + ex.GetType().Name);
            }
        }

        private void HandleCaptionMessage(BrowserTab tab, string command)
        {
            if (command == "lc:leave") { SetCaptionReady(false); return; }
            if (!IsTrustedCaptionPage(tab, tab.View.Source == null ? "" : tab.View.Source.AbsoluteUri)) return;
            if (command == "lc:minimize") WindowState = FormWindowState.Minimized;
            else if (command == "lc:maximize") WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
            else if (command == "lc:close") Close();
            else if (command == "lc:drag")
            {
                ReleaseCapture();
                int x = Cursor.Position.X, y = Cursor.Position.Y;
                IntPtr position = new IntPtr(((y & 0xffff) << 16) | (x & 0xffff));
                SendMessage(Handle, 0x00A1, new IntPtr(2), position);
            }
            else if (command == "lc:menu")
            {
                IntPtr menu = GetSystemMenu(Handle, false);
                if (menu != IntPtr.Zero)
                {
                    int selected = TrackPopupMenu(menu, 0x0100 | 0x0002, Cursor.Position.X, Cursor.Position.Y, 0, Handle, IntPtr.Zero);
                    if (selected != 0) SendMessage(Handle, 0x0112, new IntPtr(selected), IntPtr.Zero);
                }
            }
        }

        [DllImport("user32.dll")] private static extern bool ReleaseCapture();
        [DllImport("user32.dll")] private static extern IntPtr SendMessage(IntPtr hwnd, int message, IntPtr wparam, IntPtr lparam);
        [DllImport("user32.dll")] private static extern IntPtr GetSystemMenu(IntPtr hwnd, bool revert);
        [DllImport("user32.dll")] private static extern int TrackPopupMenu(IntPtr menu, uint flags, int x, int y, int reserved, IntPtr hwnd, IntPtr rect);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] private static extern int GetWindowLong(IntPtr hwnd, int index);
        [DllImport("user32.dll", EntryPoint = "SetWindowLongW")] private static extern int SetWindowLong(IntPtr hwnd, int index, int value);
        [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int width, int height, uint flags);

        protected override void WndProc(ref Message message)
        {
            if (message.Msg == 0x0047 || message.Msg == 0x02E0 || message.Msg == 0x0005)
            {
                base.WndProc(ref message);
                UpdateWindowCorners();
                return;
            }
            if (message.Msg == 0x0312 && (message.WParam.ToInt32() == VoiceHotkeySpaceId || message.WParam.ToInt32() == VoiceHotkeyVId))
            {
                BrowserTab tab = CurrentView();
                if (voiceHotkeysEnabled && IsTrustedCaptionPage(tab, tab == null || tab.View.Source == null ? "" : tab.View.Source.AbsoluteUri))
                {
                    voiceHotkeyGrantUntil = DateTime.UtcNow.AddSeconds(3);
                    NotifyHost(tab, "lc:dictate");
                }
                message.Result = IntPtr.Zero;
                return;
            }
            if (message.Msg == 0x0083 && pageCaptionReady)
            {
                message.Result = IntPtr.Zero;
                return;
            }
            if (message.Msg == 0x0084 && pageCaptionReady && WindowState != FormWindowState.Maximized)
            {
                int edge = Math.Max(6, (int)Math.Round(8 * DeviceDpi / 96.0));
                int x = unchecked((short)((long)message.LParam & 0xffff));
                int y = unchecked((short)(((long)message.LParam >> 16) & 0xffff));
                System.Drawing.Rectangle r = Bounds;
                bool left = x < r.Left + edge, right = x >= r.Right - edge;
                bool top = y < r.Top + edge, bottom = y >= r.Bottom - edge;
                if (top && left) { message.Result = new IntPtr(13); return; }
                if (top && right) { message.Result = new IntPtr(14); return; }
                if (bottom && left) { message.Result = new IntPtr(16); return; }
                if (bottom && right) { message.Result = new IntPtr(17); return; }
                if (left) { message.Result = new IntPtr(10); return; }
                if (right) { message.Result = new IntPtr(11); return; }
                if (top) { message.Result = new IntPtr(12); return; }
                if (bottom) { message.Result = new IntPtr(15); return; }
            }
            base.WndProc(ref message);
        }

        private void UpdateWindowCorners()
        {
            if (!IsHandleCreated || IsDisposed || updatingWindowRegion) return;
            bool square = WindowState == FormWindowState.Maximized || IsSnappedToWorkArea();
            int radius = square ? 0 : Math.Max(1, (int)Math.Round(10 * DeviceDpi / 96.0));
            if (Width <= 0 || Height <= 0 || (appliedRegionWidth == Width && appliedRegionHeight == Height && appliedRegionRadius == radius && appliedRegionSquare == square)) return;
            updatingWindowRegion = true;
            try
            {
                if (square) SetWindowRgn(Handle, IntPtr.Zero, true);
                else
                {
                    IntPtr region = CreateRoundRectRgn(0, 0, Width + 1, Height + 1, radius * 2, radius * 2);
                    if (region != IntPtr.Zero && SetWindowRgn(Handle, region, true) == 0) { DeleteObject(region); return; }
                }
                appliedRegionWidth = Width; appliedRegionHeight = Height; appliedRegionRadius = radius; appliedRegionSquare = square;
            }
            finally { updatingWindowRegion = false; }
        }

        private bool IsSnappedToWorkArea()
        {
            System.Drawing.Rectangle bounds = Bounds;
            foreach (Screen screen in Screen.AllScreens)
            {
                System.Drawing.Rectangle work = screen.WorkingArea;
                int tolerance = Math.Max(2, (int)Math.Round(2 * DeviceDpi / 96.0));
                bool left = Math.Abs(bounds.Left - work.Left) <= tolerance;
                bool right = Math.Abs(bounds.Right - work.Right) <= tolerance;
                bool top = Math.Abs(bounds.Top - work.Top) <= tolerance;
                bool bottom = Math.Abs(bounds.Bottom - work.Bottom) <= tolerance;
                bool fullWidth = Math.Abs(bounds.Width - work.Width) <= tolerance;
                bool fullHeight = Math.Abs(bounds.Height - work.Height) <= tolerance;
                if ((left || right) && top && bottom && !fullWidth) return true;
                if ((top || bottom) && left && right && !fullHeight) return true;
            }
            return false;
        }

        [DllImport("gdi32.dll", SetLastError = true)] private static extern IntPtr CreateRoundRectRgn(int left, int top, int right, int bottom, int ellipseWidth, int ellipseHeight);
        [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr value);
        [DllImport("user32.dll", SetLastError = true)] private static extern int SetWindowRgn(IntPtr hwnd, IntPtr region, bool redraw);

        private void EnableVoiceHotkeys(BrowserTab tab)
        {
            if (!IsTrustedCaptionPage(tab, tab == null || tab.View.Source == null ? "" : tab.View.Source.AbsoluteUri)) return;
            DisableVoiceHotkeys();
            voiceSpaceEnabled = RegisterHotKey(Handle, VoiceHotkeySpaceId, 0x0002 | 0x0001, 0x20);
            voiceHotkeysEnabled = voiceSpaceEnabled;
            NotifyHost(tab, voiceHotkeysEnabled ? "lc:voice-enabled" : "lc:voice-error");
        }

        private void EnableVoiceHotkeyV(BrowserTab tab)
        {
            if (!IsTrustedCaptionPage(tab, tab == null || tab.View.Source == null ? "" : tab.View.Source.AbsoluteUri)) return;
            DisableVoiceHotkeys();
            voiceVEnabled = RegisterHotKey(Handle, VoiceHotkeyVId, 0x0002 | 0x0001, 0x56);
            voiceHotkeysEnabled = voiceVEnabled;
            NotifyHost(tab, voiceHotkeysEnabled ? "lc:voice-enabled" : "lc:voice-error");
        }

        private void DisableVoiceHotkeys()
        {
            if (IsHandleCreated)
            {
                UnregisterHotKey(Handle, VoiceHotkeySpaceId);
                UnregisterHotKey(Handle, VoiceHotkeyVId);
            }
            voiceHotkeysEnabled = false;
            voiceSpaceEnabled = false;
            voiceVEnabled = false;
            voiceHotkeyGrantUntil = DateTime.MinValue;
        }

        private async void HandleVoiceHotkeyFocus(BrowserTab tab)
        {
            if (!voiceHotkeysEnabled || DateTime.UtcNow > voiceHotkeyGrantUntil || tab != CurrentView()
                || !IsTrustedCaptionPage(tab, tab == null || tab.View.Source == null ? "" : tab.View.Source.AbsoluteUri)
                || !IsForeground() || !IsExactAppPage(tab) || !tab.View.ContainsFocus) return;
            voiceHotkeyGrantUntil = DateTime.MinValue;
            string focused;
            try { focused = await tab.View.CoreWebView2.ExecuteScriptAsync("(function(){var a=document.activeElement;return !!(a&&a.tagName==='TEXTAREA'&&a.matches('textarea[data-voice-draft]')&&a.closest('[data-voice-composer=\\\"hotkey\\\"]')&&document.hasFocus())})()"); }
            catch (InvalidOperationException) { return; }
            catch (System.Runtime.InteropServices.COMException) { return; }
            if (!string.Equals(focused, "true", StringComparison.OrdinalIgnoreCase)) return;
            DateTime releaseDeadline = DateTime.UtcNow.AddSeconds(1.2);
            while (VoiceKeys.AnyModifierHeld() && DateTime.UtcNow < releaseDeadline) await Task.Delay(35);
            if (VoiceKeys.AnyModifierHeld() || !voiceHotkeysEnabled
                || tab != CurrentView() || !IsForeground() || !IsExactAppPage(tab) || !tab.View.ContainsFocus
                || (DateTime.UtcNow - lastVoiceSent).TotalSeconds < 1.5) return;
            lastVoiceSent = DateTime.UtcNow;
            bool sent = SendVoiceShortcut("hotkey", (int)(DateTime.UtcNow.Ticks & 0x7fffffff));
            NotifyVoiceResult(tab, sent ? (voiceDryRun ? "dry-run" : "submitted") : "failed", sent ? "" : "key-send-failed");
        }

        private static void NotifyHost(BrowserTab tab, string message)
        {
            if (tab == null || tab.View.IsDisposed || tab.View.CoreWebView2 == null) return;
            try { tab.View.CoreWebView2.PostWebMessageAsString(message); }
            catch (InvalidOperationException) { }
        }

        [DllImport("user32.dll", SetLastError = true)] private static extern bool RegisterHotKey(IntPtr hwnd, int id, uint modifiers, uint key);
        [DllImport("user32.dll", SetLastError = true)] private static extern bool UnregisterHotKey(IntPtr hwnd, int id);

        private void OpenBrowserTab()
        {
            if (appMode) return;
            OpenExternalTab("https://www.example.com/");
        }

        protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
        {
            if (!appMode && keyData == (Keys.Control | Keys.T))
            {
                OpenBrowserTab();
                return true;
            }
            return base.ProcessCmdKey(ref msg, keyData);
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
        // Windows+H shortcut, and only after a trusted human click on
        // button[data-voice-type] inside the top-level document of the app origin.
        private const string VoicePath = "/__lile/voice-type";

        private string BuildVoiceScript()
        {
            string origin = appOrigin.GetLeftPart(UriPartial.Authority);
            string endpoint = origin + appRootPath + VoicePath + "?s=";
            // Trusted-click gate. The grant is created inside an isTrusted click
            // listener, is bound to this document, is consumed at most once and
            // expires quickly. The page is given no public request entry point
            // and no secret: only a real human click on the mic button of an
            // app-root page can reach the host, and the host confirms the grant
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
                + "var c=b.closest('[data-voice-composer=\"main\"]');if(!c)return;"
                + "if(!c.querySelector('textarea[data-voice-draft]'))return;"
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
                File.AppendAllText(voiceDryRunFile, line, Encoding.UTF8);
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
            + "else if(!a.tagName||a.tagName.toUpperCase()!=='TEXTAREA')code=3;"
            + "else if(!a.hasAttribute||!a.hasAttribute('data-voice-draft'))code=4;"
            + "else if(!document.hasFocus())code=9;"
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
                if (tab.Kind == ViewKind.App) return SameOrigin(uri, appOrigin) || IsRegisteredLiteResource(tab, value);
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
        private static bool TryLiteResourcePrefix(string value, out Uri uri)
        {
            uri = null;
            if (!Uri.TryCreate(value, UriKind.Absolute, out uri) || uri.Scheme != Uri.UriSchemeHttp
                || !string.Equals(uri.Host, "127.0.0.1", StringComparison.OrdinalIgnoreCase)
                || uri.Port < 1 || uri.Port > 65535 || !string.IsNullOrEmpty(uri.UserInfo)
                || !string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment)
                || uri.AbsolutePath.Contains("%") || uri.AbsolutePath.Contains("\\")
                || !System.Text.RegularExpressions.Regex.IsMatch(uri.AbsolutePath, @"^/lite/[a-z0-9]+(?:-[a-z0-9]+)*/$")) return false;
            return true;
        }

        private static bool IsRegisteredLiteResource(BrowserTab tab, string value)
        {
            if (tab == null || string.IsNullOrEmpty(tab.LiteResourcePrefix)) return false;
            Uri uri;
            if (!Uri.TryCreate(value, UriKind.Absolute, out uri) || uri.Scheme != Uri.UriSchemeHttp
                || !string.Equals(uri.Host, "127.0.0.1", StringComparison.OrdinalIgnoreCase)
                || !string.IsNullOrEmpty(uri.UserInfo)) return false;
            string normalizedPrefix = tab.LiteResourcePrefix;
            return uri.AbsoluteUri.StartsWith(normalizedPrefix, StringComparison.Ordinal);
        }
        private static bool SameOrigin(Uri a, Uri b)
        {
            return a != null && b != null && string.Equals(a.Scheme, b.Scheme, StringComparison.OrdinalIgnoreCase) && string.Equals(a.Host, b.Host, StringComparison.OrdinalIgnoreCase) && a.Port == b.Port;
        }

        internal static bool IsLiteAppsQuery(string query)
        {
            if (string.IsNullOrEmpty(query)) return false;
            string liteApps = null;
            string launch = null;
            foreach (string part in query.TrimStart('?').Split('&'))
            {
                string[] pair = part.Split(new[] { '=' }, 2);
                string key = Uri.UnescapeDataString(pair[0]);
                string value = pair.Length == 2 ? Uri.UnescapeDataString(pair[1]) : "";
                if (string.Equals(key, "liteapps", StringComparison.OrdinalIgnoreCase) && liteApps == null) liteApps = value;
                else if (string.Equals(key, "launch", StringComparison.OrdinalIgnoreCase) && launch == null && value.Length <= 128) launch = value;
                else return false;
            }
            return (liteApps == "" || liteApps == "1") && (launch == null || launch.Length > 0);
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
            if (args.Length != 2 || args[0] != "--app")
            {
                MessageBox.Show("Usage: lile-browser.exe --app <local Lite Cowork URL>", "Lite Cowork", MessageBoxButtons.OK, MessageBoxIcon.Information);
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
                MainForm form = new MainForm(true, initial.AbsoluteUri);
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
