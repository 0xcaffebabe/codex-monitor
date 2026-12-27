import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

struct Options {
    var appQuery = ""
    var pid: pid_t?
    var activate = false
    var raiseWindow = false
    var dump = true
    var includeValues = false
    var requestPermissions = false
    var maxDepth = 6
    var maxNodes = 300
    var pressTitle: String?
    var setFocusedValue: String?
    var probeKey = false
}

enum ScriptError: Error, CustomStringConvertible {
    case usage(String)
    case appNotFound
    case invalidPid(String)
    case operationFailed(String)

    var description: String {
        switch self {
        case .usage(let message), .invalidPid(let message), .operationFailed(let message):
            return message
        case .appNotFound:
            return "没有找到正在运行的 Codex 或 ChatGPT 应用。可以用 --app <名称> 或 --pid <PID> 指定目标。"
        }
    }
}

func printUsage() {
    print("""
    macOS Codex Desktop UI test

    默认行为只读取目标应用的 Accessibility 窗口树，不发送消息。

    用法
      scripts/macos-codex-ui-test.sh [选项]

    选项
      --app <name>                 按应用名称或 bundle id 匹配，默认 Codex/ChatGPT
      --pid <pid>                  直接指定目标进程
      --activate                   激活目标应用
      --raise-window               尝试提升第一个 AXWindow
      --no-dump                    不打印 Accessibility 树
      --include-values             打印 AXValue，可能包含当前会话文本
      --request-permission         请求 Accessibility 和合成事件授权提示
      --max-depth <n>              树遍历深度，默认 6
      --max-nodes <n>              最多打印节点数，默认 300
      --press-title <text>         点击标题包含文本的 AX 元素
      --set-focused <text>         设置当前 AXFocusedUIElement 的值
      --probe-key                  向目标进程发送 Shift 按下/释放测试
      --help                       显示帮助

    示例
      scripts/macos-codex-ui-test.sh
      scripts/macos-codex-ui-test.sh --activate --raise-window
      scripts/macos-codex-ui-test.sh --set-focused '[UI test]' --probe-key
    """)
}

func parseOptions() throws -> Options {
    var options = Options()
    var index = 1
    let arguments = CommandLine.arguments

    func nextValue(for flag: String) throws -> String {
        let next = index + 1
        guard next < arguments.count else {
            throw ScriptError.usage("缺少 \(flag) 的参数。")
        }
        index = next
        return arguments[next]
    }

    while index < arguments.count {
        switch arguments[index] {
        case "--help", "-h":
            printUsage()
            exit(0)
        case "--app":
            options.appQuery = try nextValue(for: "--app")
        case "--pid":
            let value = try nextValue(for: "--pid")
            guard let parsed = Int32(value), parsed > 1 else {
                throw ScriptError.invalidPid("无效的 PID: \(value)")
            }
            options.pid = pid_t(parsed)
        case "--activate":
            options.activate = true
        case "--raise-window":
            options.raiseWindow = true
        case "--no-dump":
            options.dump = false
        case "--include-values":
            options.includeValues = true
        case "--request-permission":
            options.requestPermissions = true
        case "--max-depth":
            let value = try nextValue(for: "--max-depth")
            guard let parsed = Int(value), parsed >= 0 else {
                throw ScriptError.usage("--max-depth 必须是非负整数。")
            }
            options.maxDepth = parsed
        case "--max-nodes":
            let value = try nextValue(for: "--max-nodes")
            guard let parsed = Int(value), parsed > 0 else {
                throw ScriptError.usage("--max-nodes 必须是正整数。")
            }
            options.maxNodes = parsed
        case "--press-title":
            options.pressTitle = try nextValue(for: "--press-title")
        case "--set-focused":
            options.setFocusedValue = try nextValue(for: "--set-focused")
        case "--probe-key":
            options.probeKey = true
        default:
            throw ScriptError.usage("未知参数: \(arguments[index])。使用 --help 查看用法。")
        }
        index += 1
    }
    return options
}

func copyAttribute(_ element: AXUIElement, _ attribute: CFString) -> CFTypeRef? {
    var value: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(element, attribute, &value)
    return result == .success ? value : nil
}

func copyStringAttribute(_ element: AXUIElement, _ attribute: CFString) -> String? {
    guard let value = copyAttribute(element, attribute) else { return nil }
    return value as? String
}

func copyChildren(_ element: AXUIElement) -> [AXUIElement] {
    guard let value = copyAttribute(element, kAXChildrenAttribute as CFString) else { return [] }
    return (value as? [AXUIElement]) ?? []
}

func shortValue(_ value: String, limit: Int = 120) -> String {
    let flattened = value.replacingOccurrences(of: "\n", with: "\\n")
    if flattened.count <= limit { return flattened }
    return String(flattened.prefix(limit)) + "…"
}

func elementSummary(_ element: AXUIElement, includeValues: Bool) -> String {
    let role = copyStringAttribute(element, kAXRoleAttribute as CFString) ?? "?"
    let subrole = copyStringAttribute(element, kAXSubroleAttribute as CFString)
    let title = copyStringAttribute(element, kAXTitleAttribute as CFString)
    let description = copyStringAttribute(element, kAXDescriptionAttribute as CFString)
    let identifier = copyStringAttribute(element, kAXIdentifierAttribute as CFString)
    let value = includeValues ? copyStringAttribute(element, kAXValueAttribute as CFString) : nil
    let childCount = copyChildren(element).count

    var parts = ["role=\(role)"]
    if let subrole, !subrole.isEmpty { parts.append("subrole=\(subrole)") }
    if let title, !title.isEmpty { parts.append("title=\"\(shortValue(title))\"") }
    if let description, !description.isEmpty { parts.append("description=\"\(shortValue(description))\"") }
    if let identifier, !identifier.isEmpty { parts.append("id=\"\(shortValue(identifier))\"") }
    if let value, !value.isEmpty { parts.append("value=\"\(shortValue(value))\"") }
    parts.append("children=\(childCount)")
    return parts.joined(separator: " ")
}

func matchingText(_ element: AXUIElement) -> String {
    [
        copyStringAttribute(element, kAXTitleAttribute as CFString),
        copyStringAttribute(element, kAXDescriptionAttribute as CFString),
        copyStringAttribute(element, kAXIdentifierAttribute as CFString),
    ]
    .compactMap { $0 }
    .joined(separator: " ")
}

func walk(
    _ element: AXUIElement,
    depth: Int,
    options: Options,
    nodeCount: inout Int,
    matches: inout [AXUIElement]
) {
    guard depth <= options.maxDepth, nodeCount < options.maxNodes else { return }
    let indent = String(repeating: "  ", count: depth)
    print("\(indent)- \(elementSummary(element, includeValues: options.includeValues))")
    nodeCount += 1

    if let needle = options.pressTitle, !needle.isEmpty,
       matchingText(element).localizedCaseInsensitiveContains(needle) {
        matches.append(element)
    }

    for child in copyChildren(element) {
        walk(child, depth: depth + 1, options: options, nodeCount: &nodeCount, matches: &matches)
        if nodeCount >= options.maxNodes { break }
    }
}

func findApplication(query: String, pid: pid_t?) -> NSRunningApplication? {
    if let pid {
        return NSRunningApplication(processIdentifier: pid)
    }

    let normalized = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let fallbackNames = ["codex", "chatgpt"]
    let applications = NSWorkspace.shared.runningApplications.filter { app in
        let isVisibleApp = app.activationPolicy == .regular || app.bundleURL?.pathExtension == "app"
        guard isVisibleApp else { return false }
        guard let name = app.localizedName?.lowercased() else { return false }
        let bundle = app.bundleIdentifier?.lowercased() ?? ""
        if !normalized.isEmpty {
            return name.contains(normalized) || bundle.contains(normalized)
        }
        return fallbackNames.contains { name.contains($0) || bundle.contains($0) }
    }

    return applications.first { $0.localizedName?.localizedCaseInsensitiveContains("Codex") == true }
        ?? applications.first { $0.localizedName?.localizedCaseInsensitiveContains("ChatGPT") == true }
        ?? applications.first
}

func postShiftProbe(to pid: pid_t) throws {
    guard let source = CGEventSource(stateID: .hidSystemState) else {
        throw ScriptError.operationFailed("无法创建 CGEventSource。")
    }
    guard let down = CGEvent(keyboardEventSource: source, virtualKey: 56, keyDown: true),
          let up = CGEvent(keyboardEventSource: source, virtualKey: 56, keyDown: false) else {
        throw ScriptError.operationFailed("无法创建 Shift CGEvent。")
    }
    down.postToPid(pid)
    up.postToPid(pid)
    print("[probe-key] 已向 PID \(pid) 发送 Shift 按下/释放。")
}

func printWindowServerInfo(for pid: pid_t, includeNames: Bool) {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let raw = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        print("[window-server] 无法读取窗口列表。")
        return
    }

    let matching = raw.filter { info in
        guard let ownerPid = info[kCGWindowOwnerPID as String] as? Int32 else { return false }
        return ownerPid == pid
    }
    print("[window-server] onScreenWindows=\(matching.count)")
    for info in matching {
        let windowId = info[kCGWindowNumber as String] as? UInt32 ?? 0
        let layer = info[kCGWindowLayer as String] as? Int ?? 0
        let name = info[kCGWindowName as String] as? String ?? ""
        let bounds = info[kCGWindowBounds as String] as? [String: Any] ?? [:]
        let x = bounds["X"] ?? "?"
        let y = bounds["Y"] ?? "?"
        let width = bounds["Width"] ?? "?"
        let height = bounds["Height"] ?? "?"
        let namePart = includeNames ? " name=\"\(shortValue(name))\"" : ""
        print("[window-server] id=\(windowId) layer=\(layer)\(namePart) bounds=\(x),\(y) \(width)x\(height)")
    }
}

do {
    let options = try parseOptions()
    let trusted: Bool
    if options.requestPermissions {
        let trustedOptions = [
            kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true,
        ] as CFDictionary
        trusted = AXIsProcessTrustedWithOptions(trustedOptions)
    } else {
        trusted = AXIsProcessTrusted()
    }
    let postAccess = options.requestPermissions ? CGRequestPostEventAccess() : CGPreflightPostEventAccess()
    print("[permission] accessibility=\(trusted) post-event=\(postAccess)")
    if !trusted {
        print("[permission] 请在系统设置 > 隐私与安全性 > 辅助功能中授权本脚本或其启动终端。")
    }
    if !postAccess {
        print("[permission] 合成事件未授权。需要时请在系统设置中允许本脚本发送输入事件。")
    }

    guard let application = findApplication(query: options.appQuery, pid: options.pid) else {
        let candidates = NSWorkspace.shared.runningApplications
            .compactMap { app -> String? in
                guard let name = app.localizedName,
                      name.localizedCaseInsensitiveContains("codex") || name.localizedCaseInsensitiveContains("chatgpt") else {
                    return nil
                }
                return "\(name) pid=\(app.processIdentifier) bundle=\(app.bundleIdentifier ?? "-")"
            }
        if !candidates.isEmpty { print("候选应用:\n" + candidates.joined(separator: "\n")) }
        throw ScriptError.appNotFound
    }

    let pid = application.processIdentifier
    let appName = application.localizedName ?? "(unknown)"
    print("[target] name=\(appName) pid=\(pid) bundle=\(application.bundleIdentifier ?? "-")")
    print("[target] bundleURL=\(application.bundleURL?.path ?? "-")")
    printWindowServerInfo(for: pid, includeNames: options.includeValues)

    let axApp = AXUIElementCreateApplication(pid)
    let windows = copyAttribute(axApp, kAXWindowsAttribute as CFString) as? [AXUIElement] ?? []
    print("[ax] windows=\(windows.count)")

    if options.activate {
        _ = application.activate(options: [.activateAllWindows])
        print("[action] 已请求激活目标应用。")
    }
    if options.raiseWindow, let firstWindow = windows.first {
        let result = AXUIElementPerformAction(firstWindow, kAXRaiseAction as CFString)
        print("[action] raise-window result=\(result.rawValue)")
    }

    var matches: [AXUIElement] = []
    if options.dump {
        var count = 0
        for window in windows {
            walk(window, depth: 0, options: options, nodeCount: &count, matches: &matches)
            if count >= options.maxNodes { break }
        }
        print("[ax] dumpedNodes=\(count)")
    } else if let needle = options.pressTitle, !needle.isEmpty {
        var count = 0
        for window in windows {
            walk(window, depth: 0, options: options, nodeCount: &count, matches: &matches)
            if count >= options.maxNodes { break }
        }
    }

    if let needle = options.pressTitle {
        guard !matches.isEmpty else {
            throw ScriptError.operationFailed("没有找到标题、描述或 identifier 包含 \"\(needle)\" 的 AX 元素。")
        }
        for (index, element) in matches.enumerated() {
            let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
            print("[action] press match=\(index + 1) result=\(result.rawValue) \(elementSummary(element, includeValues: false))")
        }
    }

    if let value = options.setFocusedValue {
        guard let focusedValue = copyAttribute(axApp, kAXFocusedUIElementAttribute as CFString),
              CFGetTypeID(focusedValue) == AXUIElementGetTypeID() else {
            throw ScriptError.operationFailed("当前应用没有可访问的 AXFocusedUIElement。")
        }
        let focused = focusedValue as! AXUIElement
        let result = AXUIElementSetAttributeValue(focused, kAXValueAttribute as CFString, value as CFTypeRef)
        print("[action] set-focused result=\(result.rawValue) value=\"\(shortValue(value))\"")
    }

    if options.probeKey {
        try postShiftProbe(to: pid)
    }
} catch {
    fputs("[error] \(error)\n", stderr)
    exit(1)
}
