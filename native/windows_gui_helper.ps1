param(
    [Parameter(Mandatory = $true)]
    [string]$RequestBase64
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Emit-Json([hashtable]$Obj, [int]$ExitCode = 0) {
    $json = $Obj | ConvertTo-Json -Depth 10 -Compress
    [Console]::Out.WriteLine($json)
    exit $ExitCode
}

function Fail-Json([string]$Code, [string]$Message, [hashtable]$Extra = @{}) {
    $payload = @{
        ok      = $false
        error   = $Code
        message = $Message
    }
    foreach ($k in $Extra.Keys) {
        $payload[$k] = $Extra[$k]
    }
    Emit-Json $payload 1
}

try {
    $reqJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($RequestBase64))
    $req = $reqJson | ConvertFrom-Json
} catch {
    Fail-Json 'INVALID_JSON_ARG' ('Failed to decode base64 JSON request: ' + $_.Exception.Message)
}

# Compile pure C# 5.0 Win32 helper once per PowerShell session (cached DLL in %TEMP%\jimeng-mcp-native)
$csharpSource = @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace JimengMcpWin32 {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public INPUTUNION U;
    }

    public class WinInfo {
        public long WindowId;
        public int Pid;
        public string Title;
        public int X;
        public int Y;
        public int Width;
        public int Height;
        public bool OnScreen;
    }

    public static class NativeGui {
        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern IntPtr SetProcessDpiAwarenessContext(IntPtr dpiFlag);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder strText, int maxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowTextLength(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool BringWindowToTop(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        [DllImport("user32.dll")]
        public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);

        [DllImport("user32.dll")]
        private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern IntPtr WindowFromPoint(Point Point);

        [DllImport("user32.dll")]
        private static extern bool ScreenToClient(IntPtr hWnd, ref Point lpPoint);

        private const uint WM_MOUSEMOVE = 0x0200;
        private const uint WM_LBUTTONDOWN = 0x0201;
        private const uint WM_LBUTTONUP = 0x0202;
        private const uint WM_LBUTTONDBLCLK = 0x0203;
        private const uint WM_RBUTTONDOWN = 0x0204;
        private const uint WM_RBUTTONUP = 0x0205;
        private const uint WM_MBUTTONDOWN = 0x0207;
        private const uint WM_MBUTTONUP = 0x0208;
        private const uint WM_MOUSEWHEEL = 0x020A;
        private const uint WM_MOUSEHWHEEL = 0x020E;
        private const uint WM_KEYDOWN = 0x0100;
        private const uint WM_KEYUP = 0x0101;
        private const uint WM_CHAR = 0x0102;

        private static IntPtr MakeLParam(int loWord, int hiWord) {
            int packed = (hiWord << 16) | (loWord & 0xFFFF);
            return new IntPtr(packed);
        }

        private static IntPtr ResolveTargetChildHwnd(long rootHwndVal, int screenX, int screenY, out int clientX, out int clientY) {
            IntPtr root = new IntPtr(rootHwndVal);
            Point pt = new Point(screenX, screenY);
            IntPtr hit = WindowFromPoint(pt);
            IntPtr target = (hit != IntPtr.Zero) ? hit : root;
            Point cpt = new Point(screenX, screenY);
            ScreenToClient(target, ref cpt);
            clientX = cpt.X;
            clientY = cpt.Y;
            return target;
        }

        private static int BuildMouseWParam(ushort[] modVks, uint extraMask) {
            uint mask = extraMask;
            if (modVks != null) {
                for (int i = 0; i < modVks.Length; i++) {
                    if (modVks[i] == 0x11) mask |= 0x0008; // MK_CONTROL
                    if (modVks[i] == 0x10) mask |= 0x0004; // MK_SHIFT
                }
            }
            return (int)mask;
        }

        public static void ClickAtBackground(long rootHwnd, double screenX, double screenY, string button, int clickCount, ushort[] modVks) {
            int cx;
            int cy;
            IntPtr target = ResolveTargetChildHwnd(rootHwnd, (int)Math.Round(screenX), (int)Math.Round(screenY), out cx, out cy);
            IntPtr lp = MakeLParam(cx, cy);
            string b = (button ?? "left").ToLowerInvariant();
            uint downMsg = WM_LBUTTONDOWN;
            uint upMsg = WM_LBUTTONUP;
            uint btnMask = 0x0001; // MK_LBUTTON
            if (b == "right") { downMsg = WM_RBUTTONDOWN; upMsg = WM_RBUTTONUP; btnMask = 0x0002; }
            else if (b == "middle" || b == "center") { downMsg = WM_MBUTTONDOWN; upMsg = WM_MBUTTONUP; btnMask = 0x0010; }

            PostMessageW(target, WM_MOUSEMOVE, new IntPtr(BuildMouseWParam(modVks, 0)), lp);
            Thread.Sleep(15);
            int count = Math.Max(1, clickCount);
            for (int c = 0; c < count; c++) {
                uint dm = (c == 1 && b == "left") ? WM_LBUTTONDBLCLK : downMsg;
                PostMessageW(target, dm, new IntPtr(BuildMouseWParam(modVks, btnMask)), lp);
                Thread.Sleep(20);
                PostMessageW(target, upMsg, new IntPtr(BuildMouseWParam(modVks, 0)), lp);
                if (c < count - 1) Thread.Sleep(35);
            }
        }

        public static void SmoothDragBackground(
            long rootHwnd,
            double[] flatWaypoints,
            string button,
            int stepsPerSegment,
            int durationMs,
            int holdBeforeMoveMs,
            int holdBeforeReleaseMs,
            ushort[] modVks,
            bool holdSpace
        ) {
            int ptCount = flatWaypoints.Length / 2;
            if (ptCount < 2) return;

            int cx0;
            int cy0;
            IntPtr target = ResolveTargetChildHwnd(rootHwnd, (int)Math.Round(flatWaypoints[0]), (int)Math.Round(flatWaypoints[1]), out cx0, out cy0);

            string b = (button ?? "left").ToLowerInvariant();
            uint downMsg = WM_LBUTTONDOWN;
            uint upMsg = WM_LBUTTONUP;
            uint btnMask = 0x0001;
            if (b == "right") { downMsg = WM_RBUTTONDOWN; upMsg = WM_RBUTTONUP; btnMask = 0x0002; }
            else if (b == "middle" || b == "center") { downMsg = WM_MBUTTONDOWN; upMsg = WM_MBUTTONUP; btnMask = 0x0010; }

            if (holdSpace) {
                PostMessageW(target, WM_KEYDOWN, new IntPtr(0x20), IntPtr.Zero);
                Thread.Sleep(30);
            }

            IntPtr startLp = MakeLParam(cx0, cy0);
            PostMessageW(target, WM_MOUSEMOVE, new IntPtr(BuildMouseWParam(modVks, 0)), startLp);
            Thread.Sleep(15);
            PostMessageW(target, downMsg, new IntPtr(BuildMouseWParam(modVks, btnMask)), startLp);
            Thread.Sleep(Math.Max(10, holdBeforeMoveMs));

            int segments = ptCount - 1;
            int steps = Math.Max(4, stepsPerSegment);
            int totalSteps = segments * steps;
            int stepSleep = Math.Max(3, durationMs / Math.Max(1, totalSteps));

            IntPtr lastLp = startLp;
            for (int seg = 0; seg < segments; seg++) {
                double x0 = flatWaypoints[seg * 2];
                double y0 = flatWaypoints[seg * 2 + 1];
                double x1 = flatWaypoints[(seg + 1) * 2];
                double y1 = flatWaypoints[(seg + 1) * 2 + 1];

                for (int s = 1; s <= steps; s++) {
                    double t = (double)s / (double)steps;
                    double eased = (segments == 1) ? EaseInOutCubic(t) : t;
                    Point cpt = new Point((int)Math.Round(x0 + (x1 - x0) * eased), (int)Math.Round(y0 + (y1 - y0) * eased));
                    ScreenToClient(target, ref cpt);
                    lastLp = MakeLParam(cpt.X, cpt.Y);
                    PostMessageW(target, WM_MOUSEMOVE, new IntPtr(BuildMouseWParam(modVks, btnMask)), lastLp);
                    Thread.Sleep(stepSleep);
                }
            }

            Thread.Sleep(Math.Max(10, holdBeforeReleaseMs));
            PostMessageW(target, upMsg, new IntPtr(BuildMouseWParam(modVks, 0)), lastLp);

            if (holdSpace) {
                Thread.Sleep(20);
                PostMessageW(target, WM_KEYUP, new IntPtr(0x20), IntPtr.Zero);
            }
        }

        public static void ScrollAtBackground(long rootHwnd, double screenX, double screenY, int deltaX, int deltaY, int steps, ushort[] modVks) {
            int cx;
            int cy;
            IntPtr target = ResolveTargetChildHwnd(rootHwnd, (int)Math.Round(screenX), (int)Math.Round(screenY), out cx, out cy);
            // WM_MOUSEWHEEL lParam uses screen coordinates!
            IntPtr screenLp = MakeLParam((int)Math.Round(screenX), (int)Math.Round(screenY));
            int keyMask = BuildMouseWParam(modVks, 0) & 0xFFFF;

            int n = Math.Max(1, steps);
            int stepX = deltaX / n;
            int stepY = deltaY / n;
            int remX = deltaX - stepX * (n - 1);
            int remY = deltaY - stepY * (n - 1);

            for (int i = 0; i < n; i++) {
                int sx = (i == n - 1) ? remX : stepX;
                int sy = (i == n - 1) ? remY : stepY;
                if (sy != 0) {
                    int wp = ((sy & 0xFFFF) << 16) | keyMask;
                    PostMessageW(target, WM_MOUSEWHEEL, new IntPtr(wp), screenLp);
                }
                if (sx != 0) {
                    int wp = ((sx & 0xFFFF) << 16) | keyMask;
                    PostMessageW(target, WM_MOUSEHWHEEL, new IntPtr(wp), screenLp);
                }
                Thread.Sleep(12);
            }
        }

        public static void TypeUnicodeBackground(long rootHwnd, double screenX, double screenY, bool hasPoint, string text, bool clearFirst) {
            IntPtr target = new IntPtr(rootHwnd);
            if (hasPoint) {
                int cx;
                int cy;
                target = ResolveTargetChildHwnd(rootHwnd, (int)Math.Round(screenX), (int)Math.Round(screenY), out cx, out cy);
                ClickAtBackground(rootHwnd, screenX, screenY, "left", 1, new ushort[0]);
                Thread.Sleep(50);
            }
            if (clearFirst) {
                PostMessageW(target, WM_KEYDOWN, new IntPtr(0x11), IntPtr.Zero);
                PostMessageW(target, WM_KEYDOWN, new IntPtr(0x41), IntPtr.Zero);
                PostMessageW(target, WM_KEYUP, new IntPtr(0x41), IntPtr.Zero);
                PostMessageW(target, WM_KEYUP, new IntPtr(0x11), IntPtr.Zero);
                Thread.Sleep(25);
                PostMessageW(target, WM_KEYDOWN, new IntPtr(0x08), IntPtr.Zero);
                PostMessageW(target, WM_KEYUP, new IntPtr(0x08), IntPtr.Zero);
                Thread.Sleep(25);
            }
            if (string.IsNullOrEmpty(text)) return;
            foreach (char ch in text) {
                PostMessageW(target, WM_CHAR, new IntPtr((int)ch), IntPtr.Zero);
                Thread.Sleep(4);
            }
        }

        public static void PressKeyBackground(long rootHwnd, ushort vk, ushort[] modVks) {
            IntPtr target = new IntPtr(rootHwnd);
            for (int m = 0; m < modVks.Length; m++) PostMessageW(target, WM_KEYDOWN, new IntPtr(modVks[m]), IntPtr.Zero);
            PostMessageW(target, WM_KEYDOWN, new IntPtr(vk), IntPtr.Zero);
            Thread.Sleep(15);
            PostMessageW(target, WM_KEYUP, new IntPtr(vk), IntPtr.Zero);
            for (int m = modVks.Length - 1; m >= 0; m--) PostMessageW(target, WM_KEYUP, new IntPtr(modVks[m]), IntPtr.Zero);
        }

        private const uint INPUT_MOUSE = 0;
        private const uint INPUT_KEYBOARD = 1;

        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_HWHEEL = 0x01000;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;

        public static void EnableDpiAwareness() {
            try {
                SetProcessDpiAwarenessContext(new IntPtr(-4)); // PER_MONITOR_AWARE_V2
            } catch {
                try { SetProcessDPIAware(); } catch {}
            }
        }

        public static RECT GetVisibleBounds(IntPtr hwnd) {
            RECT extRect;
            int hr = DwmGetWindowAttribute(hwnd, 9, out extRect, Marshal.SizeOf(typeof(RECT)));
            if (hr == 0 && (extRect.Right - extRect.Left) > 0 && (extRect.Bottom - extRect.Top) > 0) {
                return extRect;
            }
            RECT rawRect;
            GetWindowRect(hwnd, out rawRect);
            return rawRect;
        }

        public static List<WinInfo> GetWindowsForPids(int[] pids) {
            HashSet<int> pidSet = new HashSet<int>(pids);
            List<WinInfo> list = new List<WinInfo>();

            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
                if (!IsWindowVisible(hWnd)) return true;
                uint wPid;
                GetWindowThreadProcessId(hWnd, out wPid);
                if (!pidSet.Contains((int)wPid)) return true;

                RECT r = GetVisibleBounds(hWnd);
                int w = r.Right - r.Left;
                int h = r.Bottom - r.Top;
                bool iconic = IsIconic(hWnd);
                if (!iconic && (w < 120 || h < 120)) return true;

                int len = GetWindowTextLength(hWnd);
                StringBuilder sb = new StringBuilder(len + 1);
                if (len > 0) GetWindowText(hWnd, sb, sb.Capacity);

                WinInfo info = new WinInfo();
                info.WindowId = hWnd.ToInt64();
                info.Pid = (int)wPid;
                info.Title = sb.ToString();
                info.X = r.Left;
                info.Y = r.Top;
                info.Width = iconic ? 1280 : w;
                info.Height = iconic ? 800 : h;
                info.OnScreen = !iconic;
                list.Add(info);
                return true;
            }, IntPtr.Zero);

            list.Sort(delegate(WinInfo a, WinInfo b) {
                if (a.OnScreen != b.OnScreen) return a.OnScreen ? -1 : 1;
                return (b.Width * b.Height).CompareTo(a.Width * a.Height);
            });
            return list;
        }

        public static void ActivateWindow(long hwndVal) {
            IntPtr hwnd = new IntPtr(hwndVal);
            if (IsIconic(hwnd)) {
                ShowWindow(hwnd, 9); // SW_RESTORE
                Thread.Sleep(120);
            }
            IntPtr fg = GetForegroundWindow();
            if (fg == hwnd) return;

            uint fgPid;
            uint fgThread = GetWindowThreadProcessId(fg, out fgPid);
            uint curThread = GetCurrentThreadId();
            bool attached = false;
            if (fgThread != 0 && fgThread != curThread) {
                attached = AttachThreadInput(curThread, fgThread, true);
            }
            BringWindowToTop(hwnd);
            SetForegroundWindow(hwnd);
            if (attached) {
                AttachThreadInput(curThread, fgThread, false);
            }
            Thread.Sleep(80);
        }

        public static bool ResizeWindow(long hwndVal, int x, int y, int width, int height) {
            return MoveWindow(new IntPtr(hwndVal), x, y, width, height, true);
        }

        public static int[] CaptureWindowPng(long hwndVal, string outputPath, bool allowActivate) {
            IntPtr hwnd = new IntPtr(hwndVal);
            if (IsIconic(hwnd) && allowActivate) {
                ShowWindow(hwnd, 9);
                Thread.Sleep(150);
            }
            RECT vis = GetVisibleBounds(hwnd);
            RECT raw;
            GetWindowRect(hwnd, out raw);

            int visW = Math.Max(1, vis.Right - vis.Left);
            int visH = Math.Max(1, vis.Bottom - vis.Top);
            int rawW = Math.Max(visW, raw.Right - raw.Left);
            int rawH = Math.Max(visH, raw.Bottom - raw.Top);

            bool printed = false;
            using (Bitmap rawBmp = new Bitmap(rawW, rawH, PixelFormat.Format32bppArgb)) {
                using (Graphics g = Graphics.FromImage(rawBmp)) {
                    IntPtr hdc = g.GetHdc();
                    try {
                        printed = PrintWindow(hwnd, hdc, 2); // PW_RENDERFULLCONTENT
                    } finally {
                        g.ReleaseHdc(hdc);
                    }
                }

                if (printed) {
                    int cropX = Math.Max(0, Math.Min(rawW - visW, vis.Left - raw.Left));
                    int cropY = Math.Max(0, Math.Min(rawH - visH, vis.Top - raw.Top));
                    using (Bitmap cropped = rawBmp.Clone(new Rectangle(cropX, cropY, visW, visH), PixelFormat.Format32bppArgb)) {
                        cropped.Save(outputPath, ImageFormat.Png);
                        return new int[] { visW, visH };
                    }
                }
            }

            if (allowActivate) {
                ActivateWindow(hwndVal);
            }
            using (Bitmap screenBmp = new Bitmap(visW, visH, PixelFormat.Format32bppArgb)) {
                using (Graphics g = Graphics.FromImage(screenBmp)) {
                    g.CopyFromScreen(vis.Left, vis.Top, 0, 0, new Size(visW, visH), CopyPixelOperation.SourceCopy);
                }
                screenBmp.Save(outputPath, ImageFormat.Png);
            }
            return new int[] { visW, visH };
        }

        private static void NormalizeVirtualScreen(double screenX, double screenY, out int normX, out int normY) {
            int vx = GetSystemMetrics(76); // SM_XVIRTUALSCREEN
            int vy = GetSystemMetrics(77); // SM_YVIRTUALSCREEN
            int vw = Math.Max(2, GetSystemMetrics(78)); // SM_CXVIRTUALSCREEN
            int vh = Math.Max(2, GetSystemMetrics(79)); // SM_CYVIRTUALSCREEN

            normX = (int)Math.Round(((screenX - vx) * 65535.0) / (vw - 1));
            normY = (int)Math.Round(((screenY - vy) * 65535.0) / (vh - 1));
        }

        public static void PostMouseMove(double screenX, double screenY) {
            int nx;
            int ny;
            NormalizeVirtualScreen(screenX, screenY, out nx, out ny);
            INPUT inp = new INPUT();
            inp.type = INPUT_MOUSE;
            inp.U.mi.dx = nx;
            inp.U.mi.dy = ny;
            inp.U.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
            SendInput(1, new INPUT[] { inp }, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void PostMouseButton(string button, bool down) {
            uint flag = MOUSEEVENTF_LEFTDOWN;
            string b = (button ?? "left").ToLowerInvariant();
            if (b == "right") flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
            else if (b == "middle" || b == "center") flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
            else flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;

            INPUT inp = new INPUT();
            inp.type = INPUT_MOUSE;
            inp.U.mi.dwFlags = flag;
            SendInput(1, new INPUT[] { inp }, Marshal.SizeOf(typeof(INPUT)));
        }

        public static void PostVirtualKey(ushort vk, bool down) {
            INPUT inp = new INPUT();
            inp.type = INPUT_KEYBOARD;
            inp.U.ki.wVk = vk;
            inp.U.ki.dwFlags = down ? 0u : KEYEVENTF_KEYUP;
            SendInput(1, new INPUT[] { inp }, Marshal.SizeOf(typeof(INPUT)));
        }

        public static void ClickAt(double screenX, double screenY, string button, int clickCount, ushort[] modVks) {
            PostMouseMove(screenX, screenY);
            Thread.Sleep(20);
            for (int m = 0; m < modVks.Length; m++) PostVirtualKey(modVks[m], true);
            if (modVks.Length > 0) Thread.Sleep(15);

            int count = Math.Max(1, clickCount);
            for (int c = 0; c < count; c++) {
                PostMouseButton(button, true);
                Thread.Sleep(25);
                PostMouseButton(button, false);
                if (c < count - 1) Thread.Sleep(45);
            }

            if (modVks.Length > 0) Thread.Sleep(15);
            for (int m = modVks.Length - 1; m >= 0; m--) PostVirtualKey(modVks[m], false);
        }

        private static double EaseInOutCubic(double t) {
            return t < 0.5 ? 4.0 * t * t * t : 1.0 - Math.Pow(-2.0 * t + 2.0, 3.0) / 2.0;
        }

        public static void SmoothDrag(
            double[] flatWaypoints,
            string button,
            int stepsPerSegment,
            int durationMs,
            int holdBeforeMoveMs,
            int holdBeforeReleaseMs,
            ushort[] modVks,
            bool holdSpace
        ) {
            int ptCount = flatWaypoints.Length / 2;
            if (ptCount < 2) return;

            PostMouseMove(flatWaypoints[0], flatWaypoints[1]);
            Thread.Sleep(25);

            for (int m = 0; m < modVks.Length; m++) PostVirtualKey(modVks[m], true);
            if (holdSpace) {
                PostVirtualKey(0x20, true); // VK_SPACE
                Thread.Sleep(40);
            }

            PostMouseButton(button, true);
            Thread.Sleep(Math.Max(10, holdBeforeMoveMs));

            int segments = ptCount - 1;
            int steps = Math.Max(4, stepsPerSegment);
            int totalSteps = segments * steps;
            int stepSleep = Math.Max(3, durationMs / Math.Max(1, totalSteps));

            for (int seg = 0; seg < segments; seg++) {
                double x0 = flatWaypoints[seg * 2];
                double y0 = flatWaypoints[seg * 2 + 1];
                double x1 = flatWaypoints[(seg + 1) * 2];
                double y1 = flatWaypoints[(seg + 1) * 2 + 1];

                for (int s = 1; s <= steps; s++) {
                    double t = (double)s / (double)steps;
                    double eased = (segments == 1) ? EaseInOutCubic(t) : t;
                    PostMouseMove(x0 + (x1 - x0) * eased, y0 + (y1 - y0) * eased);
                    Thread.Sleep(stepSleep);
                }
            }

            Thread.Sleep(Math.Max(10, holdBeforeReleaseMs));
            PostMouseButton(button, false);

            if (holdSpace) {
                Thread.Sleep(25);
                PostVirtualKey(0x20, false);
            }
            for (int m = modVks.Length - 1; m >= 0; m--) PostVirtualKey(modVks[m], false);
        }

        public static void ScrollAt(double screenX, double screenY, int deltaX, int deltaY, int steps, ushort[] modVks) {
            PostMouseMove(screenX, screenY);
            Thread.Sleep(20);

            for (int m = 0; m < modVks.Length; m++) PostVirtualKey(modVks[m], true);
            if (modVks.Length > 0) Thread.Sleep(15);

            int n = Math.Max(1, steps);
            int stepX = deltaX / n;
            int stepY = deltaY / n;
            int remX = deltaX - stepX * (n - 1);
            int remY = deltaY - stepY * (n - 1);

            for (int i = 0; i < n; i++) {
                int sx = (i == n - 1) ? remX : stepX;
                int sy = (i == n - 1) ? remY : stepY;
                if (sy != 0) {
                    INPUT wy = new INPUT();
                    wy.type = INPUT_MOUSE;
                    wy.U.mi.dwFlags = MOUSEEVENTF_WHEEL;
                    wy.U.mi.mouseData = unchecked((uint)sy);
                    SendInput(1, new INPUT[] { wy }, Marshal.SizeOf(typeof(INPUT)));
                }
                if (sx != 0) {
                    INPUT wx = new INPUT();
                    wx.type = INPUT_MOUSE;
                    wx.U.mi.dwFlags = MOUSEEVENTF_HWHEEL;
                    wx.U.mi.mouseData = unchecked((uint)sx);
                    SendInput(1, new INPUT[] { wx }, Marshal.SizeOf(typeof(INPUT)));
                }
                Thread.Sleep(12);
            }

            if (modVks.Length > 0) Thread.Sleep(15);
            for (int m = modVks.Length - 1; m >= 0; m--) PostVirtualKey(modVks[m], false);
        }

        public static void TypeUnicode(string text, bool clearFirst) {
            if (clearFirst) {
                PostVirtualKey(0x11, true); // VK_CONTROL
                PostVirtualKey(0x41, true); // 'A'
                Thread.Sleep(15);
                PostVirtualKey(0x41, false);
                PostVirtualKey(0x11, false);
                Thread.Sleep(35);
                PostVirtualKey(0x08, true); // VK_BACK
                Thread.Sleep(15);
                PostVirtualKey(0x08, false);
                Thread.Sleep(35);
            }

            if (string.IsNullOrEmpty(text)) return;
            foreach (char ch in text) {
                INPUT down = new INPUT();
                down.type = INPUT_KEYBOARD;
                down.U.ki.wVk = 0;
                down.U.ki.wScan = (ushort)ch;
                down.U.ki.dwFlags = KEYEVENTF_UNICODE;

                INPUT up = new INPUT();
                up.type = INPUT_KEYBOARD;
                up.U.ki.wVk = 0;
                up.U.ki.wScan = (ushort)ch;
                up.U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;

                SendInput(2, new INPUT[] { down, up }, Marshal.SizeOf(typeof(INPUT)));
                Thread.Sleep(4);
            }
        }
    }
}
'@

if (-not ('JimengMcpWin32.NativeGui' -as [type])) {
    Add-Type -TypeDefinition $csharpSource -ReferencedAssemblies System.Drawing
}
[JimengMcpWin32.NativeGui]::EnableDpiAwareness()

function Resolve-InstalledWindowsApp([string]$ExplicitPath) {
    if ($ExplicitPath -and (Test-Path -LiteralPath $ExplicitPath)) {
        return (Resolve-Path -LiteralPath $ExplicitPath).Path
    }

    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\即梦 AI\即梦 AI.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Dreamina\Dreamina.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\jimeng\即梦 AI.exe'),
        (Join-Path $env:LOCALAPPDATA '即梦 AI\即梦 AI.exe'),
        (Join-Path $env:LOCALAPPDATA 'Dreamina\Dreamina.exe'),
        (Join-Path $env:ProgramFiles '即梦 AI\即梦 AI.exe'),
        (Join-Path $env:ProgramFiles 'Dreamina\Dreamina.exe')
    )
    if (${env:ProgramFiles(x86)}) {
        $candidates += (Join-Path ${env:ProgramFiles(x86)} '即梦 AI\即梦 AI.exe')
    }
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c)) { return $c }
    }

    # Check Start Menu & Desktop .lnk shortcuts (handles custom D:\ / E:\ installs)
    $shortcutRoots = @(
        (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
        (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'),
        [Environment]::GetFolderPath('Desktop'),
        $env:PUBLIC + '\Desktop'
    )
    try {
        $wsh = New-Object -ComObject WScript.Shell
        foreach ($root in $shortcutRoots) {
            if (-not $root -or -not (Test-Path -LiteralPath $root)) { continue }
            $lnks = Get-ChildItem -LiteralPath $root -Filter '*.lnk' -Recurse -ErrorAction SilentlyContinue |
                Where-Object { $_.BaseName -match '即梦|Dreamina|Jimeng' }
            foreach ($lnk in $lnks) {
                $target = $wsh.CreateShortcut($lnk.FullName).TargetPath
                if ($target -and $target.EndsWith('.exe', [System.StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $target)) {
                    return $target
                }
            }
        }
    } catch {}

    # Check Windows Uninstall Registry
    $regPaths = @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    foreach ($rp in $regPaths) {
        $entries = Get-ItemProperty -Path $rp -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -match '即梦|Dreamina' }
        foreach ($entry in $entries) {
            if ($entry.DisplayIcon) {
                $iconExe = ($entry.DisplayIcon -split ',')[0].Trim('"')
                if ($iconExe.EndsWith('.exe', [System.StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $iconExe)) {
                    return $iconExe
                }
            }
            if ($entry.InstallLocation -and (Test-Path -LiteralPath $entry.InstallLocation)) {
                $foundExe = Get-ChildItem -LiteralPath $entry.InstallLocation -Filter '*.exe' -ErrorAction SilentlyContinue |
                    Where-Object { $_.Name -match '即梦|Dreamina|Jimeng' } | Select-Object -First 1
                if ($foundExe) { return $foundExe.FullName }
            }
        }
    }
    return $null
}

function Get-RunningJimengState([string]$AppExePath) {
    $procs = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $_.ProcessName -match '^(即梦\s*AI|即梦|Dreamina|Jimeng)$' -or
        $_.MainWindowTitle -match '即梦\s*AI|Dreamina' -or
        ($AppExePath -and $_.Path -and ([string]::Equals($_.Path, $AppExePath, [System.StringComparison]::OrdinalIgnoreCase)))
    })

    if ($procs.Count -eq 0) {
        return @{ running = $false; pid = 0; windows = @() }
    }

    [int[]]$pids = $procs | ForEach-Object { [int]$_.Id }
    $winList = [JimengMcpWin32.NativeGui]::GetWindowsForPids($pids)
    $winDicts = @()
    foreach ($w in $winList) {
        $winDicts += @{
            windowId  = $w.WindowId
            pid       = $w.Pid
            ownerName = '即梦 AI'
            title     = $w.Title
            x         = [double]$w.X
            y         = [double]$w.Y
            width     = [double]$w.Width
            height    = [double]$w.Height
            onScreen  = $w.OnScreen
        }
    }

    $primaryPid = if ($winDicts.Count -gt 0) { $winDicts[0].pid } else { [int]$procs[0].Id }
    $fgHwnd = [JimengMcpWin32.NativeGui]::GetForegroundWindow().ToInt64()
    $isActive = ($winDicts | Where-Object { $_.windowId -eq $fgHwnd }).Count -gt 0

    return @{
        running  = $true
        pid      = $primaryPid
        isActive = $isActive
        windows  = $winDicts
    }
}

function Select-TargetWindow($State, $RequestedWindowId) {
    if (-not $State.running) {
        Fail-Json 'APP_NOT_RUNNING' 'Windows desktop app `即梦 AI` is not running. Launch it first with `jimeng_desktop_app` (`action: "launch"`).'
    }
    $wins = @($State.windows)
    if ($null -ne $RequestedWindowId) {
        $targetId = [long]$RequestedWindowId
        $match = $wins | Where-Object { [long]$_.windowId -eq $targetId } | Select-Object -First 1
        if ($match) { return $match }
        Fail-Json 'WINDOW_NOT_FOUND' ("Window ID $targetId was not found among `即梦 AI` windows.") @{ availableWindows = $wins }
    }
    if ($wins.Count -eq 0) {
        Fail-Json 'NO_ACTIVE_WINDOW' '`即梦 AI` process is running on Windows, but no visible main window was found.'
    }
    return $wins[0]
}

function Invoke-WinRtOcr([string]$ImagePath, [string]$Query) {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
    $null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
    $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
    $null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime]
    $null = [Windows.Media.Ocr.OcrResult, Windows.Media.Ocr, ContentType = WindowsRuntime]
    $null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]

    $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]

    function Await-WinRt($WinRtTask, [Type]$ResultType) {
        $netTask = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
        $netTask.Wait(-1) | Out-Null
        return $netTask.Result
    }

    $storageFile = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ImagePath)) ([Windows.Storage.StorageFile])
    $stream = Await-WinRt ($storageFile.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    try {
        $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $softwareBmp = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    } finally {
        $stream.Dispose()
    }

    $engine = $null
    foreach ($tag in @('zh-Hans-CN', 'zh-Hans', 'zh-CN')) {
        try {
            $lang = New-Object Windows.Globalization.Language($tag)
            if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($lang)) {
                $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
                if ($engine) { break }
            }
        } catch {}
    }
    if (-not $engine) {
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    }
    if (-not $engine) {
        Fail-Json 'WINRT_OCR_UNAVAILABLE' 'Windows.Media.Ocr could not initialize an OCR language pack. Ensure Chinese or English OCR language pack is installed in Windows Settings -> Time & Language.'
    }

    $ocrResult = Await-WinRt ($engine.RecognizeAsync($softwareBmp)) ([Windows.Media.Ocr.OcrResult])
    $qLower = if ($Query) { $Query.Trim().ToLowerInvariant() } else { '' }
    $items = @()

    foreach ($line in $ocrResult.Lines) {
        if ($line.Words.Count -eq 0) { continue }
        # Strip artificial spaces inserted by WinRT OCR between adjacent CJK characters
        $cleanText = [regex]::Replace($line.Text, '(?<=[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])\s+(?=[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])', '')
        if ($qLower -and (-not $cleanText.ToLowerInvariant().Contains($qLower))) {
            continue
        }

        $minX = [double]::PositiveInfinity
        $minY = [double]::PositiveInfinity
        $maxR = [double]::NegativeInfinity
        $maxB = [double]::NegativeInfinity
        foreach ($word in $line.Words) {
            $r = $word.BoundingRect
            if ($r.X -lt $minX) { $minX = $r.X }
            if ($r.Y -lt $minY) { $minY = $r.Y }
            if (($r.X + $r.Width) -gt $maxR) { $maxR = $r.X + $r.Width }
            if (($r.Y + $r.Height) -gt $maxB) { $maxB = $r.Y + $r.Height }
        }
        $w = [Math]::Round($maxR - $minX, 1)
        $h = [Math]::Round($maxB - $minY, 1)
        $x = [Math]::Round($minX, 1)
        $y = [Math]::Round($minY, 1)
        $cx = [Math]::Round($x + $w / 2.0, 1)
        $cy = [Math]::Round($y + $h / 2.0, 1)

        $items += @{
            text       = $cleanText
            confidence = 1.0
            x          = $x
            y          = $y
            width      = $w
            height     = $h
            center_x   = $cx
            center_y   = $cy
        }
    }

    $sorted = $items | Sort-Object -Property @{ Expression = { [Math]::Floor($_.center_y / 10.0) } }, @{ Expression = { $_.center_x } }
    return @($sorted)
}

$VK_MAP = @{
    'return' = 0x0D; 'enter' = 0x0D; 'tab' = 0x09; 'space' = 0x20;
    'backspace' = 0x08; 'escape' = 0x1B; 'esc' = 0x1B; 'delete' = 0x2E;
    'home' = 0x24; 'end' = 0x23; 'pageup' = 0x21; 'pagedown' = 0x22;
    'left' = 0x25; 'up' = 0x26; 'right' = 0x27; 'down' = 0x28;
    '0' = 0x30; '1' = 0x31; '2' = 0x32; '3' = 0x33; '4' = 0x34;
    '5' = 0x35; '6' = 0x36; '7' = 0x37; '8' = 0x38; '9' = 0x39;
    'a' = 0x41; 'b' = 0x42; 'c' = 0x43; 'd' = 0x44; 'e' = 0x45;
    'f' = 0x46; 'g' = 0x47; 'h' = 0x48; 'i' = 0x49; 'j' = 0x4A;
    'k' = 0x4B; 'l' = 0x4C; 'm' = 0x4D; 'n' = 0x4E; 'o' = 0x4F;
    'p' = 0x50; 'q' = 0x51; 'r' = 0x52; 's' = 0x53; 't' = 0x54;
    'u' = 0x55; 'v' = 0x56; 'w' = 0x57; 'x' = 0x58; 'y' = 0x59; 'z' = 0x5A;
    '-' = 0xBD; '=' = 0xBB; '[' = 0xDB; ']' = 0xDD; '\' = 0xDC;
    ';' = 0xBA; "'" = 0xDE; ',' = 0xBC; '.' = 0xBE; '/' = 0xBF; '`' = 0xC0;
    'f1' = 0x70; 'f2' = 0x71; 'f3' = 0x72; 'f4' = 0x73; 'f5' = 0x74; 'f6' = 0x75;
    'f7' = 0x76; 'f8' = 0x77; 'f9' = 0x78; 'f10' = 0x79; 'f11' = 0x7A; 'f12' = 0x7B
}

function Resolve-Modifiers($ModList) {
    $vks = New-Object System.Collections.Generic.List[uint16]
    $holdSpace = $false
    if ($ModList) {
        foreach ($m in $ModList) {
            switch ($m.ToString().ToLowerInvariant()) {
                # Map `cmd` to VK_CONTROL on Windows so cross-platform shortcuts (Cmd+Z / Cmd+C / Cmd+0) work seamlessly inside Electron
                'cmd'     { if (-not $vks.Contains(0x11)) { $vks.Add(0x11) } }
                'ctrl'    { if (-not $vks.Contains(0x11)) { $vks.Add(0x11) } }
                'control' { if (-not $vks.Contains(0x11)) { $vks.Add(0x11) } }
                'shift'   { if (-not $vks.Contains(0x10)) { $vks.Add(0x10) } }
                'alt'     { if (-not $vks.Contains(0x12)) { $vks.Add(0x12) } }
                'option'  { if (-not $vks.Contains(0x12)) { $vks.Add(0x12) } }
                'win'     { if (-not $vks.Contains(0x5B)) { $vks.Add(0x5B) } }
                'space'   { $holdSpace = $true }
            }
        }
    }
    return @{ vks = $vks.ToArray(); holdSpace = $holdSpace }
}

$cmd = if ($req.cmd) { [string]$req.cmd } else { 'status' }
$backgroundMode = if ($null -ne $req.background) { [bool]$req.background } else { $true }
$appExe = Resolve-InstalledWindowsApp ([string]$req.appPath)
$state = Get-RunningJimengState $appExe

switch ($cmd) {
    'status' {
        Emit-Json @{
            ok                      = $true
            installed               = [bool]($null -ne $appExe -or $state.running)
            appPath                 = $appExe
            platform                = 'win32'
            running                 = $state.running
            pid                     = $state.pid
            isActive                = [bool]$state.isActive
            zeroInterferenceDefault = $true
            permissions             = @{
                inputInjectionReady = $true
                screenCaptureReady  = $true
                winRtOcrAvailable   = $true
            }
            windows                 = $state.windows
        }
    }

    'activate' {
        $waitSec = if ($null -ne $req.waitSeconds) { [double]$req.waitSeconds } else { 6.0 }
        if (-not $state.running) {
            if (-not $appExe) {
                Fail-Json 'APP_NOT_INSTALLED' 'Windows desktop app `即梦 AI.exe` / `Dreamina.exe` was not found. Install it or set JIMENG_DESKTOP_APP_PATH.'
            }
            Start-Process -FilePath $appExe | Out-Null
        }

        $deadline = (Get-Date).AddSeconds([Math]::Max(0.5, $waitSec))
        while ((Get-Date) -lt $deadline) {
            $state = Get-RunningJimengState $appExe
            if ($state.running -and $state.windows.Count -gt 0) { break }
            Start-Sleep -Milliseconds 200
        }

        $win = Select-TargetWindow $state $req.windowId
        if (-not $backgroundMode) {
            [JimengMcpWin32.NativeGui]::ActivateWindow([long]$win.windowId)
        }

        $resized = $false
        if ($null -ne $req.bounds) {
            $bx = if ($null -ne $req.bounds.x) { [int]$req.bounds.x } else { [int]$win.x }
            $by = if ($null -ne $req.bounds.y) { [int]$req.bounds.y } else { [int]$win.y }
            $bw = if ($null -ne $req.bounds.width) { [int]$req.bounds.width } else { [int]$win.width }
            $bh = if ($null -ne $req.bounds.height) { [int]$req.bounds.height } else { [int]$win.height }
            $resized = [JimengMcpWin32.NativeGui]::ResizeWindow([long]$win.windowId, $bx, $by, $bw, $bh)
            Start-Sleep -Milliseconds 120
        }

        $refreshed = Get-RunningJimengState $appExe
        Emit-Json @{
            ok            = $true
            pid           = $refreshed.pid
            isActive      = $true
            boundsApplied = $resized
            windows       = $refreshed.windows
        }
    }

    'screenshot' {
        $win = Select-TargetWindow $state $req.windowId
        $outPath = if ($req.outputPath) { [string]$req.outputPath } else { Join-Path ([System.IO.Path]::GetTempPath()) ("jimeng-win-" + $win.windowId + ".png") }
        $outDir = [System.IO.Path]::GetDirectoryName($outPath)
        if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
            New-Item -ItemType Directory -Path $outDir -Force | Out-Null
        }
        $dims = [JimengMcpWin32.NativeGui]::CaptureWindowPng([long]$win.windowId, $outPath, (-not $backgroundMode))
        Emit-Json @{
            ok           = $true
            path         = $outPath
            imageWidth   = $dims[0]
            imageHeight  = $dims[1]
            normalized1x = $true
            window       = $win
        }
    }

    'ocr' {
        $win = Select-TargetWindow $state $req.windowId
        $tmpPath = Join-Path ([System.IO.Path]::GetTempPath()) ("jimeng-win-ocr-" + $PID + "-" + $win.windowId + ".png")
        try {
            $null = [JimengMcpWin32.NativeGui]::CaptureWindowPng([long]$win.windowId, $tmpPath, $false)
            $items = Invoke-WinRtOcr -ImagePath $tmpPath -Query ([string]$req.query)
        } finally {
            if (Test-Path -LiteralPath $tmpPath) { Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue }
        }
        Emit-Json @{
            ok     = $true
            window = $win
            count  = $items.Count
            items  = $items
        }
    }

    'action' {
        $win = Select-TargetWindow $state $req.windowId
        if (-not $backgroundMode) {
            [JimengMcpWin32.NativeGui]::ActivateWindow([long]$win.windowId)
            $state = Get-RunningJimengState $appExe
            $win = Select-TargetWindow $state $win.windowId
        }

        $actionType = [string]$req.action
        $mods = Resolve-Modifiers $req.modifiers
        $button = if ($req.button) { [string]$req.button } else { 'left' }
        $waitAfterMs = if ($null -ne $req.waitAfterMs) { [int]$req.waitAfterMs } else { 180 }
        $hwndLong = [long]$win.windowId

        $meta = @{
            action     = $actionType
            background = $backgroundMode
            delivery   = if ($backgroundMode) { 'PostMessageW (zero cursor/focus interference)' } else { 'SendInput (foreground)' }
            window     = $win
        }

        switch ($actionType) {
            { $_ -in @('click', 'double_click', 'right_click', 'hover') } {
                if ($null -eq $req.x -or $null -eq $req.y) {
                    Fail-Json 'MISSING_COORDINATES' "`x` and `y` are required for `$actionType`."
                }
                $lx = [double]$req.x
                $ly = [double]$req.y
                $sx = $win.x + $lx
                $sy = $win.y + $ly
                $btn = if ($actionType -eq 'right_click') { 'right' } else { $button }
                $cnt = if ($actionType -eq 'double_click') { 2 } else { 1 }

                if ($backgroundMode) {
                    if ($actionType -ne 'hover') {
                        [JimengMcpWin32.NativeGui]::ClickAtBackground($hwndLong, $sx, $sy, $btn, $cnt, $mods.vks)
                    }
                } else {
                    if ($actionType -eq 'hover') {
                        [JimengMcpWin32.NativeGui]::PostMouseMove($sx, $sy)
                    } else {
                        [JimengMcpWin32.NativeGui]::ClickAt($sx, $sy, $btn, $cnt, $mods.vks)
                    }
                }
                $meta['x'] = [Math]::Round($lx, 1)
                $meta['y'] = [Math]::Round($ly, 1)
            }

            { $_ -in @('click_text', 'double_click_text', 'right_click_text') } {
                if (-not $req.text) { Fail-Json 'MISSING_TEXT' "`text` is required for `$actionType`." }
                $tmpPath = Join-Path ([System.IO.Path]::GetTempPath()) ("jimeng-win-ct-" + $PID + ".png")
                try {
                    $null = [JimengMcpWin32.NativeGui]::CaptureWindowPng($hwndLong, $tmpPath, (-not $backgroundMode))
                    $matches = Invoke-WinRtOcr -ImagePath $tmpPath -Query ([string]$req.text)
                } finally {
                    if (Test-Path -LiteralPath $tmpPath) { Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue }
                }
                $idx = if ($null -ne $req.matchIndex) { [Math]::Max(0, [int]$req.matchIndex) } else { 0 }
                if ($idx -ge $matches.Count) {
                    Fail-Json 'OCR_TEXT_NOT_FOUND' ("Could not find visible UI text matching `"$($req.text)`" at matchIndex $idx.")
                }
                $matched = $matches[$idx]
                $offX = if ($null -ne $req.offsetX) { [double]$req.offsetX } else { 0.0 }
                $offY = if ($null -ne $req.offsetY) { [double]$req.offsetY } else { 0.0 }
                $lx = [double]$matched.center_x + $offX
                $ly = [double]$matched.center_y + $offY

                $btn = if ($actionType -eq 'right_click_text') { 'right' } else { $button }
                $cnt = if ($actionType -eq 'double_click_text') { 2 } else { 1 }
                if ($backgroundMode) {
                    [JimengMcpWin32.NativeGui]::ClickAtBackground($hwndLong, $win.x + $lx, $win.y + $ly, $btn, $cnt, $mods.vks)
                } else {
                    [JimengMcpWin32.NativeGui]::ClickAt($win.x + $lx, $win.y + $ly, $btn, $cnt, $mods.vks)
                }
                $meta['matchedText'] = $matched
                $meta['clickedAt'] = @{ x = [Math]::Round($lx, 1); y = [Math]::Round($ly, 1) }
            }

            'drag' {
                if ($null -eq $req.fromX -or $null -eq $req.fromY) {
                    Fail-Json 'MISSING_DRAG_START' '`from_x` and `from_y` are required for `drag`.'
                }
                $fx = [double]$req.fromX
                $fy = [double]$req.fromY
                if ($null -ne $req.toX -and $null -ne $req.toY) {
                    $tx = [double]$req.toX
                    $ty = [double]$req.toY
                } elseif ($null -ne $req.dx -and $null -ne $req.dy) {
                    $tx = $fx + [double]$req.dx
                    $ty = $fy + [double]$req.dy
                } else {
                    Fail-Json 'MISSING_DRAG_END' 'Provide either (`to_x`, `to_y`) or (`dx`, `dy`) for `drag`.'
                }

                $steps = if ($null -ne $req.steps) { [int]$req.steps } else { 25 }
                $dur = if ($null -ne $req.durationMs) { [int]$req.durationMs } else { 350 }
                $hStart = if ($null -ne $req.holdBeforeMoveMs) { [int]$req.holdBeforeMoveMs } else { 60 }
                $hEnd = if ($null -ne $req.holdBeforeReleaseMs) { [int]$req.holdBeforeReleaseMs } else { 60 }

                [double[]]$pts = @($win.x + $fx, $win.y + $fy, $win.x + $tx, $win.y + $ty)
                if ($backgroundMode) {
                    [JimengMcpWin32.NativeGui]::SmoothDragBackground($hwndLong, $pts, $button, $steps, $dur, $hStart, $hEnd, $mods.vks, $mods.holdSpace)
                } else {
                    [JimengMcpWin32.NativeGui]::SmoothDrag($pts, $button, $steps, $dur, $hStart, $hEnd, $mods.vks, $mods.holdSpace)
                }
                $meta['from'] = @{ x = [Math]::Round($fx, 1); y = [Math]::Round($fy, 1) }
                $meta['to'] = @{ x = [Math]::Round($tx, 1); y = [Math]::Round($ty, 1) }
            }

            'drag_path' {
                if (-not $req.waypoints -or $req.waypoints.Count -lt 2) {
                    Fail-Json 'INVALID_WAYPOINTS' '`waypoints` must contain at least 2 `{ x, y }` points.'
                }
                $flat = New-Object System.Collections.Generic.List[double]
                foreach ($p in $req.waypoints) {
                    $flat.Add($win.x + [double]$p.x)
                    $flat.Add($win.y + [double]$p.y)
                }
                $steps = if ($null -ne $req.steps) { [int]$req.steps } else { 16 }
                $dur = if ($null -ne $req.durationMs) { [int]$req.durationMs } else { 450 }
                $hStart = if ($null -ne $req.holdBeforeMoveMs) { [int]$req.holdBeforeMoveMs } else { 60 }
                $hEnd = if ($null -ne $req.holdBeforeReleaseMs) { [int]$req.holdBeforeReleaseMs } else { 60 }

                if ($backgroundMode) {
                    [JimengMcpWin32.NativeGui]::SmoothDragBackground($hwndLong, $flat.ToArray(), $button, $steps, $dur, $hStart, $hEnd, $mods.vks, $mods.holdSpace)
                } else {
                    [JimengMcpWin32.NativeGui]::SmoothDrag($flat.ToArray(), $button, $steps, $dur, $hStart, $hEnd, $mods.vks, $mods.holdSpace)
                }
                $meta['waypointCount'] = $req.waypoints.Count
            }

            'drag_from_text' {
                if (-not $req.text) { Fail-Json 'MISSING_TEXT' '`text` is required for `drag_from_text`.' }
                $tmpPath = Join-Path ([System.IO.Path]::GetTempPath()) ("jimeng-win-dt-" + $PID + ".png")
                try {
                    $null = [JimengMcpWin32.NativeGui]::CaptureWindowPng($hwndLong, $tmpPath, (-not $backgroundMode))
                    $matches = Invoke-WinRtOcr -ImagePath $tmpPath -Query ([string]$req.text)
                } finally {
                    if (Test-Path -LiteralPath $tmpPath) { Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue }
                }
                $idx = if ($null -ne $req.matchIndex) { [Math]::Max(0, [int]$req.matchIndex) } else { 0 }
                if ($idx -ge $matches.Count) {
                    Fail-Json 'OCR_TEXT_NOT_FOUND' ("Could not find visible UI text matching `"$($req.text)`" at matchIndex $idx.")
                }
                $matched = $matches[$idx]
                $offX = if ($null -ne $req.offsetX) { [double]$req.offsetX } else { 0.0 }
                $offY = if ($null -ne $req.offsetY) { [double]$req.offsetY } else { 0.0 }
                $fx = [double]$matched.center_x + $offX
                $fy = [double]$matched.center_y + $offY

                if ($null -ne $req.toX -and $null -ne $req.toY) {
                    $tx = [double]$req.toX
                    $ty = [double]$req.toY
                } elseif ($null -ne $req.dx -and $null -ne $req.dy) {
                    $tx = $fx + [double]$req.dx
                    $ty = $fy + [double]$req.dy
                } else {
                    Fail-Json 'MISSING_DRAG_END' 'Provide either (`to_x`, `to_y`) or (`dx`, `dy`) for `drag_from_text`.'
                }

                $steps = if ($null -ne $req.steps) { [int]$req.steps } else { 25 }
                $dur = if ($null -ne $req.durationMs) { [int]$req.durationMs } else { 400 }
                $hStart = if ($null -ne $req.holdBeforeMoveMs) { [int]$req.holdBeforeMoveMs } else { 80 }
                $hEnd = if ($null -ne $req.holdBeforeReleaseMs) { [int]$req.holdBeforeReleaseMs } else { 80 }

                [double[]]$pts = @($win.x + $fx, $win.y + $fy, $win.x + $tx, $win.y + $ty)
                if ($backgroundMode) {
                    [JimengMcpWin32.NativeGui]::SmoothDragBackground($hwndLong, $pts, $button, $steps, $dur, $hStart, $hEnd, $mods.vks, $mods.holdSpace)
                } else {
                    [JimengMcpWin32.NativeGui]::SmoothDrag($pts, $button, $steps, $dur, $hStart, $hEnd, $mods.vks, $mods.holdSpace)
                }
                $meta['matchedText'] = $matched
                $meta['from'] = @{ x = [Math]::Round($fx, 1); y = [Math]::Round($fy, 1) }
                $meta['to'] = @{ x = [Math]::Round($tx, 1); y = [Math]::Round($ty, 1) }
            }

            'pan_canvas' {
                $fx = if ($null -ne $req.fromX) { [double]$req.fromX } else { $win.width / 2.0 }
                $fy = if ($null -ne $req.fromY) { [double]$req.fromY } else { $win.height / 2.0 }
                $dx = if ($null -ne $req.dx) { [double]$req.dx } else { 0.0 }
                $dy = if ($null -ne $req.dy) { [double]$req.dy } else { 0.0 }
                $panMethod = if ($req.panMethod) { [string]$req.panMethod } else { 'trackpad_scroll' }

                if ($panMethod -eq 'trackpad_scroll') {
                    if ($backgroundMode) {
                        [JimengMcpWin32.NativeGui]::ScrollAtBackground($hwndLong, $win.x + $fx, $win.y + $fy, [int][Math]::Round($dx), [int][Math]::Round($dy), 12, $mods.vks)
                    } else {
                        [JimengMcpWin32.NativeGui]::ScrollAt($win.x + $fx, $win.y + $fy, [int][Math]::Round($dx), [int][Math]::Round($dy), 12, $mods.vks)
                    }
                } elseif ($panMethod -eq 'middle_drag') {
                    [double[]]$pts = @($win.x + $fx, $win.y + $fy, $win.x + $fx + $dx, $win.y + $fy + $dy)
                    if ($backgroundMode) {
                        [JimengMcpWin32.NativeGui]::SmoothDragBackground($hwndLong, $pts, 'middle', 22, 320, 40, 40, $mods.vks, $false)
                    } else {
                        [JimengMcpWin32.NativeGui]::SmoothDrag($pts, 'middle', 22, 320, 40, 40, $mods.vks, $false)
                    }
                } else {
                    [double[]]$pts = @($win.x + $fx, $win.y + $fy, $win.x + $fx + $dx, $win.y + $fy + $dy)
                    if ($backgroundMode) {
                        [JimengMcpWin32.NativeGui]::SmoothDragBackground($hwndLong, $pts, 'left', 22, 320, 50, 40, $mods.vks, $true)
                    } else {
                        [JimengMcpWin32.NativeGui]::SmoothDrag($pts, 'left', 22, 320, 50, 40, $mods.vks, $true)
                    }
                }
                $meta['panMethod'] = $panMethod
                $meta['from'] = @{ x = [Math]::Round($fx, 1); y = [Math]::Round($fy, 1) }
                $meta['delta'] = @{ dx = [Math]::Round($dx, 1); dy = [Math]::Round($dy, 1) }
            }

            'zoom_canvas' {
                $zx = if ($null -ne $req.x) { [double]$req.x } else { $win.width / 2.0 }
                $zy = if ($null -ne $req.y) { [double]$req.y } else { $win.height / 2.0 }
                $deltaY = if ($null -ne $req.deltaY) { [int]$req.deltaY } else { 120 }
                [uint16[]]$zoomVks = @(0x11)
                if ($backgroundMode) {
                    [JimengMcpWin32.NativeGui]::ScrollAtBackground($hwndLong, $win.x + $zx, $win.y + $zy, 0, $deltaY, 8, $zoomVks)
                } else {
                    [JimengMcpWin32.NativeGui]::ScrollAt($win.x + $zx, $win.y + $zy, 0, $deltaY, 8, $zoomVks)
                }
                $meta['at'] = @{ x = [Math]::Round($zx, 1); y = [Math]::Round($zy, 1) }
                $meta['deltaY'] = $deltaY
            }

            'scroll' {
                $sx = if ($null -ne $req.x) { [double]$req.x } else { $win.width / 2.0 }
                $sy = if ($null -ne $req.y) { [double]$req.y } else { $win.height / 2.0 }
                $deltaX = if ($null -ne $req.deltaX) { [int]$req.deltaX } else { 0 }
                $deltaY = if ($null -ne $req.deltaY) { [int]$req.deltaY } else { -240 }
                if ($backgroundMode) {
                    [JimengMcpWin32.NativeGui]::ScrollAtBackground($hwndLong, $win.x + $sx, $win.y + $sy, $deltaX, $deltaY, 10, $mods.vks)
                } else {
                    [JimengMcpWin32.NativeGui]::ScrollAt($win.x + $sx, $win.y + $sy, $deltaX, $deltaY, 10, $mods.vks)
                }
                $meta['at'] = @{ x = [Math]::Round($sx, 1); y = [Math]::Round($sy, 1) }
                $meta['delta'] = @{ deltaX = $deltaX; deltaY = $deltaY }
            }

            'type_text' {
                if ($null -eq $req.text) { Fail-Json 'MISSING_TEXT' '`text` is required for `type_text`.' }
                $hasPt = ($null -ne $req.x -and $null -ne $req.y)
                $clearFirst = if ($null -ne $req.clearFirst) { [bool]$req.clearFirst } else { $false }
                if ($backgroundMode) {
                    $px = if ($hasPt) { $win.x + [double]$req.x } else { 0.0 }
                    $py = if ($hasPt) { $win.y + [double]$req.y } else { 0.0 }
                    [JimengMcpWin32.NativeGui]::TypeUnicodeBackground($hwndLong, $px, $py, $hasPt, [string]$req.text, $clearFirst)
                } else {
                    if ($hasPt) {
                        [JimengMcpWin32.NativeGui]::ClickAt($win.x + [double]$req.x, $win.y + [double]$req.y, 'left', 1, [uint16[]]@())
                        Start-Sleep -Milliseconds 60
                    }
                    [JimengMcpWin32.NativeGui]::TypeUnicode([string]$req.text, $clearFirst)
                }
                $meta['length'] = ([string]$req.text).Length
                $meta['clearFirst'] = $clearFirst
            }

            'press_key' {
                $keyName = if ($req.key) { ([string]$req.key).ToLowerInvariant() } else { '' }
                if (-not $VK_MAP.ContainsKey($keyName)) {
                    Fail-Json 'UNKNOWN_KEY' "Unsupported `key` name: $keyName"
                }
                $vk = [uint16]$VK_MAP[$keyName]
                if ($backgroundMode) {
                    [JimengMcpWin32.NativeGui]::PressKeyBackground($hwndLong, $vk, $mods.vks)
                } else {
                    foreach ($mv in $mods.vks) { [JimengMcpWin32.NativeGui]::PostVirtualKey($mv, $true) }
                    if ($mods.vks.Length -gt 0) { Start-Sleep -Milliseconds 15 }
                    [JimengMcpWin32.NativeGui]::PostVirtualKey($vk, $true)
                    Start-Sleep -Milliseconds 20
                    [JimengMcpWin32.NativeGui]::PostVirtualKey($vk, $false)
                    if ($mods.vks.Length -gt 0) { Start-Sleep -Milliseconds 15 }
                    for ($i = $mods.vks.Length - 1; $i -ge 0; $i--) {
                        [JimengMcpWin32.NativeGui]::PostVirtualKey($mods.vks[$i], $false)
                    }
                }
                $meta['key'] = $keyName
                $meta['modifiers'] = $req.modifiers
            }

            default {
                Fail-Json 'UNKNOWN_ACTION' "Unsupported UI action: $actionType"
            }
        }

        if ($waitAfterMs -gt 0) { Start-Sleep -Milliseconds $waitAfterMs }
        $meta['ok'] = $true
        Emit-Json $meta
    }

    default {
        Fail-Json 'UNKNOWN_CMD' "Unsupported command: $cmd"
    }
}
