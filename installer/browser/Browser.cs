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
            View = new WebView2 { Dock = DockStyle.Fill, AllowExternalDrop = false };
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
                browserHints.Dispose();
            };
            UpdateWorkspaceChrome(null);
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
            core.WebResourceRequested += delegate(object sender, CoreWebView2WebResourceRequestedEventArgs e)
            {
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
