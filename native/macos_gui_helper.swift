import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

// MARK: - JSON Utilities

func emitJSON(_ dict: [String: Any], exitCode: Int32 = 0) -> Never {
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
       let str = String(data: data, encoding: .utf8) {
        print(str)
    } else {
        print("{\"ok\":false,\"error\":\"JSON_SERIALIZE_ERROR\"}")
    }
    exit(exitCode)
}

func fail(_ code: String, _ message: String, extra: [String: Any] = [:]) -> Never {
    var payload: [String: Any] = [
        "ok": false,
        "error": code,
        "message": message,
    ]
    for (k, v) in extra { payload[k] = v }
    emitJSON(payload, exitCode: 1)
}

func sleepMs(_ ms: Int) {
    if ms > 0 {
        usleep(useconds_t(ms * 1000))
    }
}

func round1(_ v: Double) -> Double {
    return (v * 10.0).rounded() / 10.0
}

// MARK: - Keycode & Modifier Mapping

let KEYCODES: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
    "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
    "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
    ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
    "backspace": 51, "escape": 53, "esc": 53,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    "home": 115, "pageup": 116, "delete": 117, "end": 119, "pagedown": 121,
    "left": 123, "right": 124, "down": 125, "up": 126,
]

func parseModifiers(_ list: [String]) -> (flags: CGEventFlags, holdSpace: Bool) {
    var flags: CGEventFlags = []
    var holdSpace = false
    for raw in list {
        switch raw.lowercased() {
        case "cmd", "command", "meta", "win":
            flags.insert(.maskCommand)
        case "shift":
            flags.insert(.maskShift)
        case "alt", "option", "opt":
            flags.insert(.maskAlternate)
        case "ctrl", "control":
            flags.insert(.maskControl)
        case "space":
            holdSpace = true
        default:
            break
        }
    }
    return (flags, holdSpace)
}

// MARK: - Event Target Routing (Zero-Interference PID vs Foreground HID)

struct EventDispatcher {
    let pid: pid_t
    let windowId: Int
    let background: Bool
    let source: CGEventSource?

    init(pid: pid_t, windowId: Int, background: Bool) {
        self.pid = pid
        self.windowId = windowId
        self.background = background
        // `.privateState` isolates virtual modifier/button state from the user's real keyboard & mouse!
        self.source = CGEventSource(stateID: background ? .privateState : .hidSystemState)
    }

    func post(_ event: CGEvent) {
        if background {
            event.postToPid(pid)
        } else {
            event.post(tap: .cghidEventTap)
        }
    }
}

// MARK: - App, Window & Electron AXManualAccessibility Discovery

struct WindowRecord {
    let windowId: Int
    let pid: Int32
    let ownerName: String
    let title: String
    let x: Double
    let y: Double
    let width: Double
    let height: Double
    let onScreen: Bool

    func toDict() -> [String: Any] {
        return [
            "windowId": windowId,
            "pid": pid,
            "ownerName": ownerName,
            "title": title,
            "x": round1(x),
            "y": round1(y),
            "width": round1(width),
            "height": round1(height),
            "onScreen": onScreen,
        ]
    }
}

func resolveInstalledAppURL(bundleId: String, appPath: String?) -> URL? {
    if let explicit = appPath, !explicit.isEmpty, FileManager.default.fileExists(atPath: explicit) {
        return URL(fileURLWithPath: explicit)
    }
    if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) {
        return url
    }
    let candidates = [
        "/Applications/即梦 AI.app",
        "/Applications/Dreamina.app",
        (NSHomeDirectory() as NSString).appendingPathComponent("Applications/即梦 AI.app"),
        (NSHomeDirectory() as NSString).appendingPathComponent("Applications/Dreamina.app"),
    ]
    for c in candidates {
        if FileManager.default.fileExists(atPath: c) {
            return URL(fileURLWithPath: c)
        }
    }
    return nil
}

func findRunningJimengApp(bundleId: String, appNameHints: [String]) -> NSRunningApplication? {
    let running = NSWorkspace.shared.runningApplications
    if let exact = running.first(where: { $0.bundleIdentifier == bundleId && !$0.isTerminated }) {
        return exact
    }
    for app in running where !app.isTerminated {
        let name = (app.localizedName ?? "").lowercased()
        for hint in appNameHints {
            if !hint.isEmpty && name == hint.lowercased() {
                return app
            }
        }
    }
    return nil
}

func enableElectronAccessibility(pid: pid_t) {
    if AXIsProcessTrusted() {
        let axApp = AXUIElementCreateApplication(pid)
        _ = AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }
}

func findAXElementMatching(pid: pid_t, queryText: String, matchIndex: Int) -> (element: AXUIElement, role: String, label: String, center: CGPoint)? {
    guard AXIsProcessTrusted() else { return nil }
    let axApp = AXUIElementCreateApplication(pid)
    _ = AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)

    var winsRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &winsRef) == .success,
          let axWins = winsRef as? [AXUIElement] else {
        return nil
    }

    let qLower = queryText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    var hits: [(AXUIElement, String, String, CGPoint)] = []

    func walk(_ el: AXUIElement, depth: Int) {
        if depth > 48 || hits.count > matchIndex + 15 { return }
        var rRef: CFTypeRef?
        var tRef: CFTypeRef?
        var dRef: CFTypeRef?
        var vRef: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &rRef)
        AXUIElementCopyAttributeValue(el, kAXTitleAttribute as CFString, &tRef)
        AXUIElementCopyAttributeValue(el, kAXDescriptionAttribute as CFString, &dRef)
        AXUIElementCopyAttributeValue(el, kAXValueAttribute as CFString, &vRef)

        let role = (rRef as? String) ?? ""
        let title = (tRef as? String) ?? ""
        let desc = (dRef as? String) ?? ""
        let val = (vRef as? String) ?? ""
        let bestLabel = !title.isEmpty ? title : (!desc.isEmpty ? desc : val)

        if !bestLabel.isEmpty && bestLabel.lowercased().contains(qLower) && role != "AXWindow" && role != "AXWebArea" && role != "AXGroup" {
            var posRef: CFTypeRef?
            var sizeRef: CFTypeRef?
            var pt = CGPoint.zero
            var sz = CGSize.zero
            if AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
               let p = posRef {
                AXValueGetValue(p as! AXValue, .cgPoint, &pt)
            }
            if AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
               let s = sizeRef {
                AXValueGetValue(s as! AXValue, .cgSize, &sz)
            }
            if sz.width > 1 && sz.height > 1 {
                let center = CGPoint(x: pt.x + sz.width / 2.0, y: pt.y + sz.height / 2.0)
                hits.append((el, role, bestLabel, center))
            }
        }

        var childrenRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
           let children = childrenRef as? [AXUIElement] {
            for c in children { walk(c, depth: depth + 1) }
        }
    }

    for w in axWins { walk(w, depth: 0) }
    guard matchIndex < hits.count else { return nil }
    return hits[matchIndex]
}

func listWindowsForPid(_ pid: Int32?) -> [WindowRecord] {
    guard let infoList = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    var out: [WindowRecord] = []
    for item in infoList {
        let ownerPid = (item[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? -1
        if let targetPid = pid, ownerPid != targetPid {
            continue
        }
        let layer = (item[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
        if layer != 0 { continue }

        guard let boundsDict = item[kCGWindowBounds as String] as? [String: Any] else { continue }
        let x = (boundsDict["X"] as? NSNumber)?.doubleValue ?? 0
        let y = (boundsDict["Y"] as? NSNumber)?.doubleValue ?? 0
        let w = (boundsDict["Width"] as? NSNumber)?.doubleValue ?? 0
        let h = (boundsDict["Height"] as? NSNumber)?.doubleValue ?? 0
        if w < 120 || h < 120 { continue }

        let wid = (item[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
        let ownerName = (item[kCGWindowOwnerName as String] as? String) ?? ""
        let title = (item[kCGWindowName as String] as? String) ?? ""
        let onScreen = (item[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false

        out.append(
            WindowRecord(
                windowId: wid,
                pid: ownerPid,
                ownerName: ownerName,
                title: title,
                x: x,
                y: y,
                width: w,
                height: h,
                onScreen: onScreen
            )
        )
    }
    out.sort {
        if $0.onScreen != $1.onScreen { return $0.onScreen && !$1.onScreen }
        return ($0.width * $0.height) > ($1.width * $1.height)
    }
    return out
}

func launchApp(bundleId: String, appPath: String?, appNameHints: [String], waitSeconds: Double, background: Bool) -> (NSRunningApplication, [WindowRecord]) {
    var running = findRunningJimengApp(bundleId: bundleId, appNameHints: appNameHints)

    if running == nil {
        guard let appURL = resolveInstalledAppURL(bundleId: bundleId, appPath: appPath) else {
            fail("APP_NOT_INSTALLED", "macOS desktop app `即梦 AI.app` was not found in /Applications. Install it or set JIMENG_DESKTOP_APP_PATH.")
        }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        // `-g` launches without bringing the app to foreground or stealing keyboard focus!
        proc.arguments = background ? ["-g", "-a", appURL.path] : ["-a", appURL.path]
        do {
            try proc.run()
            proc.waitUntilExit()
        } catch {
            fail("APP_LAUNCH_FAILED", "Failed to launch \(appURL.path): \(error.localizedDescription)")
        }
    }

    let deadline = Date().addingTimeInterval(max(0.5, waitSeconds))
    var wins: [WindowRecord] = []

    while Date() < deadline {
        if running == nil {
            running = findRunningJimengApp(bundleId: bundleId, appNameHints: appNameHints)
        }
        if let app = running {
            if !background {
                _ = app.activate(options: [.activateAllWindows])
            }
            enableElectronAccessibility(pid: app.processIdentifier)
            wins = listWindowsForPid(app.processIdentifier)
            if !wins.isEmpty {
                return (app, wins)
            }
        }
        sleepMs(150)
    }

    guard let finalApp = running else {
        fail("APP_NOT_RUNNING", "`即梦 AI.app` process did not start within \(waitSeconds)s.")
    }
    enableElectronAccessibility(pid: finalApp.processIdentifier)
    wins = listWindowsForPid(finalApp.processIdentifier)
    return (finalApp, wins)
}

func selectTargetWindow(requestedWindowId: Int?, pid: Int32) -> WindowRecord {
    let wins = listWindowsForPid(pid)
    if let reqId = requestedWindowId {
        if let matched = wins.first(where: { $0.windowId == reqId }) {
            return matched
        }
        fail("WINDOW_NOT_FOUND", "Window ID \(reqId) was not found among `即梦 AI.app` windows.", extra: [
            "availableWindows": wins.map { $0.toDict() }
        ])
    }
    guard let primary = wins.first else {
        fail("NO_ACTIVE_WINDOW", "`即梦 AI.app` is running (pid \(pid)) but currently has no open main window.")
    }
    return primary
}

func setWindowBoundsAX(pid: Int32, x: Double?, y: Double?, width: Double?, height: Double?) -> Bool {
    guard AXIsProcessTrusted() else { return false }
    let appElem = AXUIElementCreateApplication(pid)
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &value)
    guard err == .success, let axWins = value as? [AXUIElement], let winElem = axWins.first else {
        return false
    }

    if let nx = x, let ny = y {
        var pt = CGPoint(x: nx, y: ny)
        if let posVal = AXValueCreate(.cgPoint, &pt) {
            AXUIElementSetAttributeValue(winElem, kAXPositionAttribute as CFString, posVal)
        }
    }
    if let nw = width, let nh = height {
        var sz = CGSize(width: nw, height: nh)
        if let sizeVal = AXValueCreate(.cgSize, &sz) {
            AXUIElementSetAttributeValue(winElem, kAXSizeAttribute as CFString, sizeVal)
        }
    }
    return true
}

// MARK: - Screenshot & Vision OCR (Always Zero-Interference)

func captureWindowImage(window: WindowRecord, outputPath: String, normalize1x: Bool) -> (width: Int, height: Int) {
    let outURL = URL(fileURLWithPath: outputPath)
    try? FileManager.default.createDirectory(
        at: outURL.deletingLastPathComponent(),
        withIntermediateDirectories: true
    )

    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = ["-x", "-o", "-l", String(window.windowId), outputPath]
    do {
        try proc.run()
        proc.waitUntilExit()
    } catch {
        fail("SCREENCAPTURE_EXEC_FAILED", "Failed to execute /usr/sbin/screencapture: \(error.localizedDescription)")
    }

    if proc.terminationStatus != 0 || !FileManager.default.fileExists(atPath: outputPath) {
        fail(
            "SCREEN_CAPTURE_DENIED_OR_FAILED",
            "Failed to capture window \(window.windowId). Grant Screen Recording permission in macOS System Settings -> Privacy & Security -> Screen Recording.",
            extra: ["screenCaptureGranted": CGPreflightScreenCaptureAccess()]
        )
    }

    guard let src = CGImageSourceCreateWithURL(outURL as CFURL, nil),
          let cgImg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        fail("IMAGE_DECODE_FAILED", "Captured screenshot file could not be decoded.")
    }

    let targetW = max(1, Int(window.width.rounded()))
    let targetH = max(1, Int(window.height.rounded()))

    if !normalize1x || (cgImg.width == targetW && cgImg.height == targetH) {
        return (cgImg.width, cgImg.height)
    }

    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: nil,
        width: targetW,
        height: targetH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        return (cgImg.width, cgImg.height)
    }

    ctx.interpolationQuality = .high
    ctx.draw(cgImg, in: CGRect(x: 0, y: 0, width: targetW, height: targetH))

    if let scaled = ctx.makeImage(),
       let dest = CGImageDestinationCreateWithURL(outURL as CFURL, UTType.png.identifier as CFString, 1, nil) {
        CGImageDestinationAddImage(dest, scaled, nil)
        CGImageDestinationFinalize(dest)
        return (targetW, targetH)
    }
    return (cgImg.width, cgImg.height)
}

func runVisionOCR(imagePath: String, logicalW: Double, logicalH: Double, query: String?) -> [[String: Any]] {
    let url = URL(fileURLWithPath: imagePath)
    var items: [[String: Any]] = []
    let qLower = query?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    let req = VNRecognizeTextRequest { request, _ in
        guard let observations = request.results as? [VNRecognizedTextObservation] else { return }
        for obs in observations {
            guard let top = obs.topCandidates(1).first else { continue }
            if let ql = qLower, !ql.isEmpty, !top.string.lowercased().contains(ql) {
                continue
            }
            let b = obs.boundingBox
            let x = round1(b.minX * logicalW)
            let y = round1((1.0 - b.maxY) * logicalH)
            let w = round1(b.width * logicalW)
            let h = round1(b.height * logicalH)
            let cx = round1(b.midX * logicalW)
            let cy = round1((1.0 - b.midY) * logicalH)

            items.append([
                "text": top.string,
                "confidence": (Double(top.confidence) * 1000.0).rounded() / 1000.0,
                "x": x,
                "y": y,
                "width": w,
                "height": h,
                "center_x": cx,
                "center_y": cy,
            ])
        }
    }
    req.recognitionLevel = .accurate
    req.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    req.usesLanguageCorrection = false

    do {
        try VNImageRequestHandler(url: url, options: [:]).perform([req])
    } catch {
        fail("VISION_OCR_FAILED", "Apple Vision OCR failed: \(error.localizedDescription)")
    }

    items.sort {
        let y0 = $0["center_y"] as? Double ?? 0
        let y1 = $1["center_y"] as? Double ?? 0
        if abs(y0 - y1) > 8.0 { return y0 < y1 }
        return ($0["center_x"] as? Double ?? 0) < ($1["center_x"] as? Double ?? 0)
    }
    return items
}

// MARK: - CoreGraphics Synthetic Mouse & Keyboard Primitives

func ensureAccessibilityTrusted(promptIfNeeded: Bool) {
    if AXIsProcessTrusted() { return }
    if promptIfNeeded {
        let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(opts)
    }
    fail(
        "ACCESSIBILITY_PERMISSION_REQUIRED",
        "macOS Accessibility permission is required. Enable your terminal / IDE in System Settings -> Privacy & Security -> Accessibility."
    )
}

func easeInOutCubic(_ t: Double) -> Double {
    return t < 0.5 ? 4.0 * t * t * t : 1.0 - pow(-2.0 * t + 2.0, 3.0) / 2.0
}

func postKey(_ disp: EventDispatcher, keyCode: CGKeyCode, keyDown: Bool, flags: CGEventFlags = []) {
    guard let src = disp.source,
          let ev = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: keyDown) else { return }
    ev.flags = flags
    disp.post(ev)
}

func postMouseMove(_ disp: EventDispatcher, to pt: CGPoint, flags: CGEventFlags = []) {
    guard let src = disp.source,
          let ev = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) else { return }
    ev.flags = flags
    disp.post(ev)
}

func mouseTypesForButton(_ button: String) -> (down: CGEventType, dragged: CGEventType, up: CGEventType, cgButton: CGMouseButton) {
    switch button.lowercased() {
    case "right":
        return (.rightMouseDown, .rightMouseDragged, .rightMouseUp, .right)
    case "middle", "center":
        return (.otherMouseDown, .otherMouseDragged, .otherMouseUp, .center)
    default:
        return (.leftMouseDown, .leftMouseDragged, .leftMouseUp, .left)
    }
}

func performClick(_ disp: EventDispatcher, at pt: CGPoint, button: String, clickCount: Int, flags: CGEventFlags) {
    guard let src = disp.source else { return }
    let spec = mouseTypesForButton(button)

    postMouseMove(disp, to: pt, flags: flags)
    sleepMs(15)

    for c in 1...max(1, clickCount) {
        if let down = CGEvent(mouseEventSource: src, mouseType: spec.down, mouseCursorPosition: pt, mouseButton: spec.cgButton),
           let up = CGEvent(mouseEventSource: src, mouseType: spec.up, mouseCursorPosition: pt, mouseButton: spec.cgButton) {
            down.flags = flags
            down.setIntegerValueField(.mouseEventClickState, value: Int64(c))
            disp.post(down)
            sleepMs(25)

            up.flags = flags
            up.setIntegerValueField(.mouseEventClickState, value: Int64(c))
            disp.post(up)
            if c < clickCount { sleepMs(45) }
        }
    }
}

func performSmoothDrag(
    _ disp: EventDispatcher,
    waypoints: [CGPoint],
    button: String,
    stepsPerSegment: Int,
    durationMs: Int,
    holdBeforeMoveMs: Int,
    holdBeforeReleaseMs: Int,
    flags: CGEventFlags,
    holdSpace: Bool
) {
    guard waypoints.count >= 2, let src = disp.source else { return }
    let spec = mouseTypesForButton(button)
    let startPt = waypoints[0]

    postMouseMove(disp, to: startPt, flags: flags)
    sleepMs(20)

    if holdSpace {
        postKey(disp, keyCode: 49, keyDown: true, flags: flags)
        sleepMs(35)
    }

    guard let down = CGEvent(mouseEventSource: src, mouseType: spec.down, mouseCursorPosition: startPt, mouseButton: spec.cgButton) else {
        if holdSpace { postKey(disp, keyCode: 49, keyDown: false) }
        return
    }
    down.flags = flags
    disp.post(down)

    sleepMs(max(10, holdBeforeMoveMs))

    let segmentCount = waypoints.count - 1
    let steps = max(4, stepsPerSegment)
    let totalSteps = segmentCount * steps
    let stepSleepMs = max(3, durationMs / max(1, totalSteps))

    for seg in 0..<segmentCount {
        let p0 = waypoints[seg]
        let p1 = waypoints[seg + 1]
        for s in 1...steps {
            let t = Double(s) / Double(steps)
            let eased = segmentCount == 1 ? easeInOutCubic(t) : t
            let cur = CGPoint(
                x: p0.x + (p1.x - p0.x) * eased,
                y: p0.y + (p1.y - p0.y) * eased
            )
            if let dragEv = CGEvent(mouseEventSource: src, mouseType: spec.dragged, mouseCursorPosition: cur, mouseButton: spec.cgButton) {
                dragEv.flags = flags
                disp.post(dragEv)
            }
            sleepMs(stepSleepMs)
        }
    }

    let endPt = waypoints.last!
    sleepMs(max(10, holdBeforeReleaseMs))

    if let up = CGEvent(mouseEventSource: src, mouseType: spec.up, mouseCursorPosition: endPt, mouseButton: spec.cgButton) {
        up.flags = flags
        disp.post(up)
    }

    if holdSpace {
        sleepMs(25)
        postKey(disp, keyCode: 49, keyDown: false)
    }
}

func performScroll(_ disp: EventDispatcher, at pt: CGPoint, deltaX: Int32, deltaY: Int32, steps: Int, flags: CGEventFlags) {
    postMouseMove(disp, to: pt, flags: flags)
    sleepMs(15)
    guard let src = disp.source else { return }

    let n = max(1, steps)
    let stepX = deltaX / Int32(n)
    let stepY = deltaY / Int32(n)
    let remX = deltaX - stepX * Int32(n - 1)
    let remY = deltaY - stepY * Int32(n - 1)

    for i in 0..<n {
        let sx = (i == n - 1) ? remX : stepX
        let sy = (i == n - 1) ? remY : stepY
        if let ev = CGEvent(
            scrollWheelEvent2Source: src,
            units: .pixel,
            wheelCount: 2,
            wheel1: sy,
            wheel2: sx,
            wheel3: 0
        ) {
            ev.flags = flags
            disp.post(ev)
        }
        sleepMs(12)
    }
}

func findAXElementAtScreenPoint(pid: pid_t, pt: CGPoint) -> AXUIElement? {
    guard AXIsProcessTrusted() else { return nil }
    let axApp = AXUIElementCreateApplication(pid)
    _ = AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    var hit: AXUIElement?
    if AXUIElementCopyElementAtPosition(axApp, Float(pt.x), Float(pt.y), &hit) == .success {
        return hit
    }
    return nil
}

func pressOrFocusAXAtScreenPoint(pid: pid_t, pt: CGPoint, preferEditable: Bool) -> Bool {
    guard let start = findAXElementAtScreenPoint(pid: pid, pt: pt) else { return false }
    var cur: AXUIElement? = start
    for _ in 0..<6 {
        guard let el = cur else { break }
        var rRef: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &rRef)
        let role = (rRef as? String) ?? ""

        if preferEditable && (role == "AXTextArea" || role == "AXTextField" || role == "AXComboBox") {
            _ = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            return true
        }
        if !preferEditable && ["AXButton", "AXRadioButton", "AXCheckBox", "AXPopUpButton", "AXLink", "AXMenuItem", "AXTab"].contains(role) {
            if AXUIElementPerformAction(el, kAXPressAction as CFString) == .success {
                return true
            }
        }
        var pRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXParentAttribute as CFString, &pRef) == .success, let p = pRef {
            cur = (p as! AXUIElement)
        } else {
            break
        }
    }
    _ = AXUIElementSetAttributeValue(start, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    return false
}

func selectAllInFocusedAXElement(pid: pid_t, hintPt: CGPoint?) -> Bool {
    guard AXIsProcessTrusted() else { return false }
    let axApp = AXUIElementCreateApplication(pid)
    var target: AXUIElement?

    var focusedRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
       let f = focusedRef {
        target = (f as! AXUIElement)
    } else if let pt = hintPt {
        target = findAXElementAtScreenPoint(pid: pid, pt: pt)
    }

    var cur = target
    for _ in 0..<5 {
        guard let el = cur else { break }
        var rRef: CFTypeRef?
        AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &rRef)
        let role = (rRef as? String) ?? ""
        if role == "AXTextArea" || role == "AXTextField" {
            var countRef: CFTypeRef?
            var charLen = 0
            if AXUIElementCopyAttributeValue(el, kAXNumberOfCharactersAttribute as CFString, &countRef) == .success,
               let n = countRef as? NSNumber {
                charLen = n.intValue
            } else {
                var valRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(el, kAXValueAttribute as CFString, &valRef) == .success,
                   let s = valRef as? String {
                    charLen = s.count
                }
            }
            if charLen > 0 {
                var rng = CFRange(location: 0, length: charLen)
                if let axRng = AXValueCreate(.cfRange, &rng) {
                    if AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute as CFString, axRng) == .success {
                        return true
                    }
                }
            }
            return false
        }
        var pRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXParentAttribute as CFString, &pRef) == .success, let p = pRef {
            cur = (p as! AXUIElement)
        } else {
            break
        }
    }
    return false
}

func performTypeUnicodeText(_ disp: EventDispatcher, _ text: String, clearFirst: Bool, focusPt: CGPoint? = nil) {
    guard let src = disp.source else { return }

    if let pt = focusPt, disp.background {
        _ = pressOrFocusAXAtScreenPoint(pid: disp.pid, pt: pt, preferEditable: true)
        sleepMs(40)
    }

    if clearFirst {
        let selectedViaAX = disp.background ? selectAllInFocusedAXElement(pid: disp.pid, hintPt: focusPt) : false
        if !selectedViaAX {
            postKey(disp, keyCode: 0, keyDown: true, flags: .maskCommand) // Cmd+A
            sleepMs(15)
            postKey(disp, keyCode: 0, keyDown: false, flags: .maskCommand)
        }
        sleepMs(30)
        postKey(disp, keyCode: 51, keyDown: true) // Backspace
        sleepMs(15)
        postKey(disp, keyCode: 51, keyDown: false)
        sleepMs(50)
        if !text.isEmpty, let pt = focusPt, disp.background {
            _ = pressOrFocusAXAtScreenPoint(pid: disp.pid, pt: pt, preferEditable: true)
            sleepMs(30)
        }
    }

    let utf16 = Array(text.utf16)
    let chunkSize = 16
    var idx = 0
    while idx < utf16.count {
        let end = min(idx + chunkSize, utf16.count)
        var slice = Array(utf16[idx..<end])
        if let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
           let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
            down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            disp.post(down)
            up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            disp.post(up)
        }
        sleepMs(12)
        idx = end
    }
}

// MARK: - Main Entrypoint

guard CommandLine.arguments.count >= 2,
      let reqData = CommandLine.arguments[1].data(using: .utf8),
      let req = try? JSONSerialization.jsonObject(with: reqData) as? [String: Any] else {
    fail("INVALID_JSON_ARG", "Expected a single JSON request argument.")
}

let cmd = (req["cmd"] as? String) ?? "status"
let bundleId = (req["bundleId"] as? String) ?? "com.dreamina.desktop"
let appPath = req["appPath"] as? String
let appHints = (req["appNames"] as? [String]) ?? ["即梦 AI", "Dreamina"]
let reqWindowId = (req["windowId"] as? NSNumber)?.intValue
// Zero-interference background mode is TRUE by default!
let backgroundMode = (req["background"] as? Bool) ?? true

switch cmd {
case "status":
    let appURL = resolveInstalledAppURL(bundleId: bundleId, appPath: appPath)
    let running = findRunningJimengApp(bundleId: bundleId, appNameHints: appHints)
    if let r = running { enableElectronAccessibility(pid: r.processIdentifier) }
    let wins = running != nil ? listWindowsForPid(running!.processIdentifier) : []
    emitJSON([
        "ok": true,
        "installed": appURL != nil,
        "appPath": appURL?.path as Any,
        "bundleId": bundleId,
        "running": running != nil,
        "pid": (running?.processIdentifier ?? 0) as Any,
        "isActive": running?.isActive ?? false,
        "zeroInterferenceDefault": true,
        "permissions": [
            "accessibilityTrusted": AXIsProcessTrusted(),
            "screenCaptureGranted": CGPreflightScreenCaptureAccess(),
        ],
        "windows": wins.map { $0.toDict() },
    ])

case "activate":
    let waitSec = (req["waitSeconds"] as? NSNumber)?.doubleValue ?? 6.0
    let (app, wins) = launchApp(
        bundleId: bundleId,
        appPath: appPath,
        appNameHints: appHints,
        waitSeconds: waitSec,
        background: backgroundMode
    )
    var resized = false
    if let bounds = req["bounds"] as? [String: Any] {
        let bx = (bounds["x"] as? NSNumber)?.doubleValue
        let by = (bounds["y"] as? NSNumber)?.doubleValue
        let bw = (bounds["width"] as? NSNumber)?.doubleValue
        let bh = (bounds["height"] as? NSNumber)?.doubleValue
        resized = setWindowBoundsAX(pid: app.processIdentifier, x: bx, y: by, width: bw, height: bh)
        if resized { sleepMs(120) }
    }
    let refreshedWins = listWindowsForPid(app.processIdentifier)
    emitJSON([
        "ok": true,
        "pid": app.processIdentifier,
        "isActive": app.isActive,
        "background": backgroundMode,
        "boundsApplied": resized,
        "windows": (refreshedWins.isEmpty ? wins : refreshedWins).map { $0.toDict() },
    ])

case "screenshot":
    guard let running = findRunningJimengApp(bundleId: bundleId, appNameHints: appHints) else {
        fail("APP_NOT_RUNNING", "`即梦 AI.app` is not currently running. Launch it first with `jimeng_desktop_app` (`action: \"launch\"`).")
    }
    let win = selectTargetWindow(requestedWindowId: reqWindowId, pid: running.processIdentifier)
    let outPath = (req["outputPath"] as? String) ?? (NSTemporaryDirectory() as NSString).appendingPathComponent("jimeng-window-\(win.windowId).png")
    let normalize1x = (req["normalize1x"] as? Bool) ?? true
    let dims = captureWindowImage(window: win, outputPath: outPath, normalize1x: normalize1x)
    emitJSON([
        "ok": true,
        "path": outPath,
        "imageWidth": dims.width,
        "imageHeight": dims.height,
        "normalized1x": normalize1x,
        "zeroInterference": true,
        "window": win.toDict(),
    ])

case "ocr":
    guard let running = findRunningJimengApp(bundleId: bundleId, appNameHints: appHints) else {
        fail("APP_NOT_RUNNING", "`即梦 AI.app` is not currently running. Launch it first with `jimeng_desktop_app` (`action: \"launch\"`).")
    }
    let win = selectTargetWindow(requestedWindowId: reqWindowId, pid: running.processIdentifier)
    let tmpPath = (NSTemporaryDirectory() as NSString).appendingPathComponent("jimeng-ocr-\(win.windowId)-\(ProcessInfo.processInfo.processIdentifier).png")
    defer { try? FileManager.default.removeItem(atPath: tmpPath) }
    _ = captureWindowImage(window: win, outputPath: tmpPath, normalize1x: false)
    let query = req["query"] as? String
    let items = runVisionOCR(imagePath: tmpPath, logicalW: win.width, logicalH: win.height, query: query)
    emitJSON([
        "ok": true,
        "zeroInterference": true,
        "window": win.toDict(),
        "count": items.count,
        "items": items,
    ])

case "action":
    let promptPerm = (req["promptPermission"] as? Bool) ?? true
    ensureAccessibilityTrusted(promptIfNeeded: promptPerm)

    guard let running = findRunningJimengApp(bundleId: bundleId, appNameHints: appHints) else {
        fail("APP_NOT_RUNNING", "`即梦 AI.app` is not currently running. Launch it first with `jimeng_desktop_app` (`action: \"launch\"`).")
    }

    let pid = running.processIdentifier
    enableElectronAccessibility(pid: pid)

    // Only steal foreground focus when caller explicitly disables background mode (`background: false`)
    if !backgroundMode && !running.isActive {
        _ = running.activate(options: [.activateAllWindows])
        sleepMs(100)
    }

    let win = selectTargetWindow(requestedWindowId: reqWindowId, pid: pid)
    let disp = EventDispatcher(pid: pid, windowId: win.windowId, background: backgroundMode)

    let actionType = (req["action"] as? String) ?? ""
    let modList = (req["modifiers"] as? [String]) ?? []
    let (flags, holdSpace) = parseModifiers(modList)
    let button = (req["button"] as? String) ?? "left"
    let waitAfterMs = (req["waitAfterMs"] as? NSNumber)?.intValue ?? 180

    let toScreen = { (lx: Double, ly: Double) -> CGPoint in
        return CGPoint(x: win.x + lx, y: win.y + ly)
    }

    var actionMeta: [String: Any] = [
        "action": actionType,
        "background": backgroundMode,
        "delivery": backgroundMode ? "postToPid+AXManualAccessibility (zero cursor/focus interference)" : "cghidEventTap (foreground)",
        "window": win.toDict(),
    ]

    switch actionType {
    case "click", "double_click", "right_click", "hover":
        guard let lx = (req["x"] as? NSNumber)?.doubleValue,
              let ly = (req["y"] as? NSNumber)?.doubleValue else {
            fail("MISSING_COORDINATES", "`x` and `y` (window-relative logical coordinates) are required for `\(actionType)`.")
        }
        let pt = toScreen(lx, ly)
        if actionType == "hover" {
            postMouseMove(disp, to: pt, flags: flags)
        } else if actionType == "right_click" {
            performClick(disp, at: pt, button: "right", clickCount: 1, flags: flags)
        } else if actionType == "double_click" {
            performClick(disp, at: pt, button: button, clickCount: 2, flags: flags)
        } else {
            if backgroundMode && button == "left" && modList.isEmpty {
                if pressOrFocusAXAtScreenPoint(pid: pid, pt: pt, preferEditable: false) {
                    actionMeta["dispatchedVia"] = "AXPress"
                } else {
                    performClick(disp, at: pt, button: button, clickCount: 1, flags: flags)
                }
            } else {
                performClick(disp, at: pt, button: button, clickCount: 1, flags: flags)
            }
        }
        actionMeta["x"] = round1(lx)
        actionMeta["y"] = round1(ly)

    case "click_text", "double_click_text", "right_click_text":
        guard let targetText = req["text"] as? String, !targetText.isEmpty else {
            fail("MISSING_TEXT", "`text` is required for `\(actionType)`.")
        }
        let matchIdx = max(0, (req["matchIndex"] as? NSNumber)?.intValue ?? 0)
        let offX = (req["offsetX"] as? NSNumber)?.doubleValue ?? 0
        let offY = (req["offsetY"] as? NSNumber)?.doubleValue ?? 0

        // In background single-click with zero offset & no modifiers, prefer in-process AXPress first when element exists in Electron DOM!
        if backgroundMode && actionType == "click_text" && offX == 0 && offY == 0 && modList.isEmpty,
           let axHit = findAXElementMatching(pid: pid, queryText: targetText, matchIndex: matchIdx),
           AXUIElementPerformAction(axHit.element, kAXPressAction as CFString) == .success {
            let lx = axHit.center.x - win.x
            let ly = axHit.center.y - win.y
            actionMeta["matchedVia"] = "AXManualAccessibility"
            actionMeta["matchedRole"] = axHit.role
            actionMeta["matchedLabel"] = axHit.label
            actionMeta["clickedAt"] = ["x": round1(lx), "y": round1(ly)]
            break
        }

        let tmpPath = (NSTemporaryDirectory() as NSString).appendingPathComponent("jimeng-clicktext-\(win.windowId).png")
        defer { try? FileManager.default.removeItem(atPath: tmpPath) }
        _ = captureWindowImage(window: win, outputPath: tmpPath, normalize1x: false)
        let matches = runVisionOCR(imagePath: tmpPath, logicalW: win.width, logicalH: win.height, query: targetText)
        guard matchIdx < matches.count else {
            fail("OCR_TEXT_NOT_FOUND", "Could not find visible UI text matching \"\(targetText)\" at matchIndex \(matchIdx) (found \(matches.count) matches).")
        }
        let matched = matches[matchIdx]
        let lx = ((matched["center_x"] as? Double) ?? 0) + offX
        let ly = ((matched["center_y"] as? Double) ?? 0) + offY
        let pt = toScreen(lx, ly)

        if actionType == "right_click_text" {
            performClick(disp, at: pt, button: "right", clickCount: 1, flags: flags)
        } else if actionType == "double_click_text" {
            performClick(disp, at: pt, button: button, clickCount: 2, flags: flags)
        } else {
            if backgroundMode && button == "left" && modList.isEmpty {
                if pressOrFocusAXAtScreenPoint(pid: pid, pt: pt, preferEditable: false) {
                    actionMeta["dispatchedVia"] = "AXPress"
                } else {
                    performClick(disp, at: pt, button: button, clickCount: 1, flags: flags)
                }
            } else {
                performClick(disp, at: pt, button: button, clickCount: 1, flags: flags)
            }
        }
        actionMeta["matchedVia"] = "VisionOCR"
        actionMeta["matchedText"] = matched
        actionMeta["clickedAt"] = ["x": round1(lx), "y": round1(ly)]

    case "drag":
        guard let fx = (req["fromX"] as? NSNumber)?.doubleValue,
              let fy = (req["fromY"] as? NSNumber)?.doubleValue else {
            fail("MISSING_DRAG_START", "`from_x` and `from_y` are required for `drag`.")
        }
        let tx: Double
        let ty: Double
        if let explicitTx = (req["toX"] as? NSNumber)?.doubleValue,
           let explicitTy = (req["toY"] as? NSNumber)?.doubleValue {
            tx = explicitTx
            ty = explicitTy
        } else if let dx = (req["dx"] as? NSNumber)?.doubleValue,
                  let dy = (req["dy"] as? NSNumber)?.doubleValue {
            tx = fx + dx
            ty = fy + dy
        } else {
            fail("MISSING_DRAG_END", "Provide either (`to_x`, `to_y`) or (`dx`, `dy`) for `drag`.")
        }

        let steps = (req["steps"] as? NSNumber)?.intValue ?? 25
        let durationMs = (req["durationMs"] as? NSNumber)?.intValue ?? 350
        let holdStart = (req["holdBeforeMoveMs"] as? NSNumber)?.intValue ?? 60
        let holdEnd = (req["holdBeforeReleaseMs"] as? NSNumber)?.intValue ?? 60

        performSmoothDrag(
            disp,
            waypoints: [toScreen(fx, fy), toScreen(tx, ty)],
            button: button,
            stepsPerSegment: steps,
            durationMs: durationMs,
            holdBeforeMoveMs: holdStart,
            holdBeforeReleaseMs: holdEnd,
            flags: flags,
            holdSpace: holdSpace
        )
        actionMeta["from"] = ["x": round1(fx), "y": round1(fy)]
        actionMeta["to"] = ["x": round1(tx), "y": round1(ty)]

    case "drag_path":
        guard let rawPts = req["waypoints"] as? [[String: Any]], rawPts.count >= 2 else {
            fail("INVALID_WAYPOINTS", "`waypoints` must contain at least 2 `{ x, y }` points for `drag_path`.")
        }
        var screenPts: [CGPoint] = []
        for p in rawPts {
            guard let px = (p["x"] as? NSNumber)?.doubleValue,
                  let py = (p["y"] as? NSNumber)?.doubleValue else {
                fail("INVALID_WAYPOINT_COORD", "Every entry in `waypoints` must have numeric `x` and `y`.")
            }
            screenPts.append(toScreen(px, py))
        }
        let steps = (req["steps"] as? NSNumber)?.intValue ?? 16
        let durationMs = (req["durationMs"] as? NSNumber)?.intValue ?? 450
        let holdStart = (req["holdBeforeMoveMs"] as? NSNumber)?.intValue ?? 60
        let holdEnd = (req["holdBeforeReleaseMs"] as? NSNumber)?.intValue ?? 60

        performSmoothDrag(
            disp,
            waypoints: screenPts,
            button: button,
            stepsPerSegment: steps,
            durationMs: durationMs,
            holdBeforeMoveMs: holdStart,
            holdBeforeReleaseMs: holdEnd,
            flags: flags,
            holdSpace: holdSpace
        )
        actionMeta["waypointCount"] = screenPts.count

    case "drag_from_text":
        guard let targetText = req["text"] as? String, !targetText.isEmpty else {
            fail("MISSING_TEXT", "`text` is required for `drag_from_text`.")
        }
        let tmpPath = (NSTemporaryDirectory() as NSString).appendingPathComponent("jimeng-dragtext-\(win.windowId).png")
        defer { try? FileManager.default.removeItem(atPath: tmpPath) }
        _ = captureWindowImage(window: win, outputPath: tmpPath, normalize1x: false)
        let matches = runVisionOCR(imagePath: tmpPath, logicalW: win.width, logicalH: win.height, query: targetText)
        let matchIdx = max(0, (req["matchIndex"] as? NSNumber)?.intValue ?? 0)
        guard matchIdx < matches.count else {
            fail("OCR_TEXT_NOT_FOUND", "Could not find visible UI text matching \"\(targetText)\" at matchIndex \(matchIdx).")
        }
        let matched = matches[matchIdx]
        let offX = (req["offsetX"] as? NSNumber)?.doubleValue ?? 0
        let offY = (req["offsetY"] as? NSNumber)?.doubleValue ?? 0
        let fx = ((matched["center_x"] as? Double) ?? 0) + offX
        let fy = ((matched["center_y"] as? Double) ?? 0) + offY

        let tx: Double
        let ty: Double
        if let explicitTx = (req["toX"] as? NSNumber)?.doubleValue,
           let explicitTy = (req["toY"] as? NSNumber)?.doubleValue {
            tx = explicitTx
            ty = explicitTy
        } else if let dx = (req["dx"] as? NSNumber)?.doubleValue,
                  let dy = (req["dy"] as? NSNumber)?.doubleValue {
            tx = fx + dx
            ty = fy + dy
        } else {
            fail("MISSING_DRAG_END", "Provide either (`to_x`, `to_y`) or (`dx`, `dy`) for `drag_from_text`.")
        }

        let steps = (req["steps"] as? NSNumber)?.intValue ?? 25
        let durationMs = (req["durationMs"] as? NSNumber)?.intValue ?? 400
        let holdStart = (req["holdBeforeMoveMs"] as? NSNumber)?.intValue ?? 80
        let holdEnd = (req["holdBeforeReleaseMs"] as? NSNumber)?.intValue ?? 80

        performSmoothDrag(
            disp,
            waypoints: [toScreen(fx, fy), toScreen(tx, ty)],
            button: button,
            stepsPerSegment: steps,
            durationMs: durationMs,
            holdBeforeMoveMs: holdStart,
            holdBeforeReleaseMs: holdEnd,
            flags: flags,
            holdSpace: holdSpace
        )
        actionMeta["matchedText"] = matched
        actionMeta["from"] = ["x": round1(fx), "y": round1(fy)]
        actionMeta["to"] = ["x": round1(tx), "y": round1(ty)]

    case "pan_canvas":
        let fx = (req["fromX"] as? NSNumber)?.doubleValue ?? (win.width / 2.0)
        let fy = (req["fromY"] as? NSNumber)?.doubleValue ?? (win.height / 2.0)
        let dx = (req["dx"] as? NSNumber)?.doubleValue ?? 0
        let dy = (req["dy"] as? NSNumber)?.doubleValue ?? 0
        let panMethod = (req["panMethod"] as? String) ?? "trackpad_scroll"

        if panMethod == "trackpad_scroll" {
            performScroll(disp, at: toScreen(fx, fy), deltaX: Int32(dx.rounded()), deltaY: Int32(dy.rounded()), steps: 12, flags: flags)
        } else if panMethod == "middle_drag" {
            performSmoothDrag(
                disp,
                waypoints: [toScreen(fx, fy), toScreen(fx + dx, fy + dy)],
                button: "middle",
                stepsPerSegment: 22,
                durationMs: 320,
                holdBeforeMoveMs: 40,
                holdBeforeReleaseMs: 40,
                flags: flags,
                holdSpace: false
            )
        } else {
            performSmoothDrag(
                disp,
                waypoints: [toScreen(fx, fy), toScreen(fx + dx, fy + dy)],
                button: "left",
                stepsPerSegment: 22,
                durationMs: 320,
                holdBeforeMoveMs: 50,
                holdBeforeReleaseMs: 40,
                flags: flags,
                holdSpace: true
            )
        }
        actionMeta["panMethod"] = panMethod
        actionMeta["from"] = ["x": round1(fx), "y": round1(fy)]
        actionMeta["delta"] = ["dx": round1(dx), "dy": round1(dy)]

    case "zoom_canvas":
        let zx = (req["x"] as? NSNumber)?.doubleValue ?? (win.width / 2.0)
        let zy = (req["y"] as? NSNumber)?.doubleValue ?? (win.height / 2.0)
        let deltaY = (req["deltaY"] as? NSNumber)?.int32Value ?? 120
        var zoomFlags = flags
        zoomFlags.insert(.maskCommand)
        performScroll(disp, at: toScreen(zx, zy), deltaX: 0, deltaY: deltaY, steps: 8, flags: zoomFlags)
        actionMeta["at"] = ["x": round1(zx), "y": round1(zy)]
        actionMeta["deltaY"] = deltaY

    case "scroll":
        let sx = (req["x"] as? NSNumber)?.doubleValue ?? (win.width / 2.0)
        let sy = (req["y"] as? NSNumber)?.doubleValue ?? (win.height / 2.0)
        let deltaX = (req["deltaX"] as? NSNumber)?.int32Value ?? 0
        let deltaY = (req["deltaY"] as? NSNumber)?.int32Value ?? -240
        performScroll(disp, at: toScreen(sx, sy), deltaX: deltaX, deltaY: deltaY, steps: 10, flags: flags)
        actionMeta["at"] = ["x": round1(sx), "y": round1(sy)]
        actionMeta["delta"] = ["deltaX": deltaX, "deltaY": deltaY]

    case "type_text":
        guard let txt = req["text"] as? String else {
            fail("MISSING_TEXT", "`text` is required for `type_text`.")
        }
        var focusPt: CGPoint? = nil
        if let lx = (req["x"] as? NSNumber)?.doubleValue,
           let ly = (req["y"] as? NSNumber)?.doubleValue {
            let pt = toScreen(lx, ly)
            focusPt = pt
            if !backgroundMode {
                performClick(disp, at: pt, button: "left", clickCount: 1, flags: [])
                sleepMs(60)
            }
        }
        let clearFirst = (req["clearFirst"] as? Bool) ?? false
        performTypeUnicodeText(disp, txt, clearFirst: clearFirst, focusPt: focusPt)
        actionMeta["length"] = txt.count
        actionMeta["clearFirst"] = clearFirst

    case "press_key":
        guard let keyName = (req["key"] as? String)?.lowercased(),
              let code = KEYCODES[keyName] else {
            fail("UNKNOWN_KEY", "Unsupported `key` name. Use standard keys such as return, escape, space, tab, backspace, delete, up, down, left, right, a-z, 0-9, -, =, [, ].")
        }
        postKey(disp, keyCode: code, keyDown: true, flags: flags)
        sleepMs(20)
        postKey(disp, keyCode: code, keyDown: false, flags: flags)
        actionMeta["key"] = keyName
        actionMeta["modifiers"] = modList

    default:
        fail("UNKNOWN_ACTION", "Unsupported UI action: \(actionType)")
    }

    sleepMs(max(0, waitAfterMs))
    actionMeta["ok"] = true
    emitJSON(actionMeta)

default:
    fail("UNKNOWN_CMD", "Unsupported command: \(cmd)")
}
