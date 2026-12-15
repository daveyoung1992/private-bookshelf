// SPDX-License-Identifier: AGPL-3.0-only
import AppKit
import WebKit

private func isLoopbackHTTP(_ url: URL?) -> Bool {
    guard let url, let parts = URLComponents(url: url, resolvingAgainstBaseURL: true),
          parts.scheme?.lowercased() == "http", parts.host == "127.0.0.1",
          parts.user == nil, parts.password == nil else { return false }
    return parts.port.map { (1...65535).contains($0) } ?? true
}

private func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("webkit.swift: \(message)\n".utf8))
    exit(EXIT_FAILURE)
}

@MainActor
private final class AudioLab: NSObject, WKNavigationDelegate {
    private let ruleDirectory = FileManager.default.temporaryDirectory
        .appendingPathComponent("audio-lab-\(UUID().uuidString)", isDirectory: true)
    private var ruleStore: WKContentRuleListStore?
    private var window: NSPanel?
    private var webView: WKWebView?
    private var loadedNavigation: WKNavigation?

    func start(_ url: URL) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 60) {
            self.finish(error: "Timed out after 60 seconds waiting for window.labResult")
        }

        do {
            try FileManager.default.createDirectory(at: ruleDirectory, withIntermediateDirectories: false)
        } catch {
            finish(error: "Could not create temporary rule directory: \(error.localizedDescription)")
        }

        guard let store = WKContentRuleListStore(url: ruleDirectory) else {
            finish(error: "Could not open temporary rule store")
        }
        ruleStore = store
        // Inline data and blob media do not need network access.
        let rules = #"""
        [
          {"trigger":{"url-filter":"^[a-z]+://"},"action":{"type":"block"}},
          {"trigger":{"url-filter":"^http://127[.]0[.]0[.]1(:[0-9]+)?/"},
           "action":{"type":"ignore-previous-rules"}}
        ]
        """#
        store.compileContentRuleList(forIdentifier: "loopback-only", encodedContentRuleList: rules) { list, error in
            guard let list else {
                self.finish(error: "Could not compile loopback rules: \(error?.localizedDescription ?? "unknown error")")
            }

            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = .nonPersistent()
            configuration.mediaTypesRequiringUserActionForPlayback = []
            configuration.userContentController.add(list)
            if #available(macOS 14, *) {
                configuration.preferences.inactiveSchedulingPolicy = .none
            }

            let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 800, height: 600), configuration: configuration)
            // An unattached WKWebView can defer media loading indefinitely.
            let panel = NSPanel(contentRect: NSRect(x: -2000, y: -2000, width: 800, height: 600),
                                styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            panel.hidesOnDeactivate = false
            panel.contentView = view
            panel.orderBack(nil)
            self.window = panel
            view.navigationDelegate = self
            self.webView = view
            view.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let allowed = isLoopbackHTTP(action.request.url)
        decisionHandler(allowed && action.targetFrame != nil ? .allow : .cancel)
        if !allowed && action.targetFrame?.isMainFrame == true {
            finish(error: "Main-frame navigation must use HTTP on 127.0.0.1")
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard let http = response.response as? HTTPURLResponse, isLoopbackHTTP(http.url),
              (200..<300).contains(http.statusCode), response.canShowMIMEType else {
            decisionHandler(.cancel)
            if response.isForMainFrame {
                let status = (response.response as? HTTPURLResponse)?.statusCode
                finish(error: "Cannot load the main page (HTTP status \(status.map(String.init) ?? "unavailable"))")
            }
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loadedNavigation = navigation
        poll(webView, navigation: navigation)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        loadedNavigation = nil
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finish(error: "Page load failed: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finish(error: "Navigation failed: \(error.localizedDescription)")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        finish(error: "Web content process terminated")
    }

    private func poll(_ view: WKWebView, navigation: WKNavigation) {
        guard loadedNavigation === navigation else { return }
        view.evaluateJavaScript("""
            (() => {
                const result = window.labResult;
                if (result === undefined) return '';
                if (result === null || typeof result !== 'object') {
                    throw new TypeError('window.labResult must be an object');
                }
                const json = JSON.stringify(result);
                if (json === undefined) throw new TypeError('window.labResult must be JSON-compatible');
                return json;
            })()
            """) { value, error in
            guard self.loadedNavigation === navigation else { return }
            if let error {
                self.finish(error: "Could not read window.labResult: \(error.localizedDescription)")
            }
            guard let json = value as? String else {
                self.finish(error: "Expected JSON from window.labResult")
            }
            if !json.isEmpty {
                self.finish(json: json)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(100)) {
                self.poll(view, navigation: navigation)
            }
        }
    }

    private func finish(json: String? = nil, error: String? = nil) -> Never {
        try? FileManager.default.removeItem(at: ruleDirectory)
        if let error { fail(error) }
        if let json { print(json) }
        exit(EXIT_SUCCESS)
    }
}

guard CommandLine.arguments.count == 2, let url = URL(string: CommandLine.arguments[1]), isLoopbackHTTP(url) else {
    fail("Usage: swift client/tests/audio-lab/webkit.swift http://127.0.0.1:PORT/test.html")
}

MainActor.assumeIsolated {
    let application = NSApplication.shared
    application.setActivationPolicy(.prohibited)
    let lab = AudioLab()
    lab.start(url)
    application.run()
}
