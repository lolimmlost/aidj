import SwiftUI
import UIKit
import WebKit

/**
 * Signing in, as a sheet: email and password, then a code when two-factor is on. What it gives goes to
 * AIDJSession, which signs the web view in too; `done` then loads the page again.
 *
 * iOS offers saved passwords and the codes it finds in Messages, Mail and Passwords. It can't suggest the
 * one for this server by itself: that takes an Associated Domain, and so the paid developer program.
 */
@available(iOS 15.0, *)
struct NativeSignIn: View {
    @StateObject private var model: Model
    /// Set by whoever presents it with UIKit.
    var close: () -> Void = {}
    @FocusState private var typing: Field?
    @AccessibilityFocusState private var onProblem: Bool
    private enum Field { case email, password, code }

    /// To present from UIKit. `done`: someone signed in.
    static func sheet(_ session: AIDJSession, web: WebCookieJar?, done: @escaping () -> Void) -> UIViewController {
        let model = Model(session: session, web: web)
        let host = UIHostingController(rootView: NativeSignIn(model: model))
        host.rootView.close = { [weak host] in host?.dismiss(animated: true) }
        model.done = { [weak host] in host?.dismiss(animated: true); done() }
        model.closed = { [weak host] then in host?.dismiss(animated: true, completion: then) }
        return host
    }

    init(model: Model) { _model = StateObject(wrappedValue: model) }

    var body: some View {
        NavigationView {
            Form {
                switch model.page {
                case .password where ServerChoice.inDemo: demoPage
                case .password: passwordPage
                case let .code(challenge, method): codePage(challenge, method)
                }
            }
            .disabled(model.busy)
            .navigationTitle(!model.isPassword ? "Two-step verification" : ServerChoice.inDemo ? "Demo" : "Sign in")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { model.cancel(); close() } }
                ToolbarItem(placement: .confirmationAction) { if model.busy { ProgressView().accessibilityLabel("Checking") } }
            }
        }
        .navigationViewStyle(.stack)
        .interactiveDismissDisabled(model.busy)
        .onAppear { if !ServerChoice.inDemo { typing = model.email.isEmpty ? .email : .password } }
        .onChange(of: model.isPassword) { typing = $0 ? .password : .code } // VoiceOver goes along
        .onChange(of: model.busy) { busy in
            // A field that can't be used loses the cursor, and SwiftUI doesn't notice: let go of it first.
            typing = nil
            // With VoiceOver what went wrong is read first.
            guard !busy, model.problem == nil || !UIAccessibility.isVoiceOverRunning else { return }
            DispatchQueue.main.async { typing = model.isPassword ? .password : .code }
        }
        .onChange(of: model.problem) { onProblem = $0 != nil } // and reads what went wrong
    }

    @ViewBuilder private var passwordPage: some View {
        Section {
            TextField("Email", text: $model.email)
                .textContentType(.username).keyboardType(.emailAddress)
                .textInputAutocapitalization(.never).disableAutocorrection(true)
                .submitLabel(.next).focused($typing, equals: .email)
                .onSubmit { typing = .password }
            PasswordField(title: "Password", text: $model.password)
                .submitLabel(.go).focused($typing, equals: .password)
                .onSubmit { model.signIn() }
        } header: {
            Text(model.server).textCase(nil)
        } footer: {
            VStack(alignment: .leading, spacing: 8) {
                problem
                if let name = model.again { Text("Your sign-in has ended. Sign in again as \(name); the songs on this iPhone are still here.") }
            }
        }
        Section { Button("Sign in") { model.signIn() }.disabled(!model.canSignIn) }
        Section {
            NavigationLink("Forgot your password?") { ForgotPasswordView(model: model) }
            NavigationLink("Create an account") { NewAccountView(model: model) }
        }
        if ServerChoice.demo != nil {
            Section { Button("Try the demo") { model.startDemo() } } header: { Text("No invite?").textCase(nil) } footer: {
                Text("Listen with songs by TOPSHELF BEATZ. You need no account.")
            }
        }
    }

    /// In the demo, when its guest is gone.
    @ViewBuilder private var demoPage: some View {
        Section { Button("Start the demo again") { model.startDemo() } } footer: {
            VStack(alignment: .leading, spacing: 8) { problem; Text("Your guest account has ended. You get a new one.") }
        }
        Section { Button("I have an account") { model.leaveDemo() } }
    }

    @ViewBuilder private func codePage(_ challenge: SignInClient.Challenge, _ method: SignInClient.Method) -> some View {
        Section {
            TextField(method == .backup ? "Backup code" : "Code", text: $model.code)
                .textContentType(method == .backup ? nil : .oneTimeCode)
                .keyboardType(method == .backup ? .asciiCapable : .numberPad)
                .textInputAutocapitalization(.never).disableAutocorrection(true)
                .font(.body.monospacedDigit())
                .submitLabel(.go).focused($typing, equals: .code)
                .onSubmit { model.enterCode() }
            Toggle("Don't ask again on this iPhone for 30 days", isOn: $model.trust)
        } header: {
            switch method {
            case .authenticator: Text("The 6 digits your authenticator app shows for AIDJ").textCase(nil)
            case .email: Text("The 6 digits we emailed you. They work for 3 minutes.").textCase(nil)
            case .backup: Text("One of the backup codes you saved").textCase(nil)
            }
        } footer: { problem }
        Section {
            Button("Continue") { model.enterCode() }.disabled(method.code(from: model.code) == nil)
            if method == .email {
                Button("Send a new code") { model.use(.email) }.disabled(!model.maySendAgain)
            }
        }
        if challenge.methods.count > 1 {
            Section("Other ways") {
                ForEach(challenge.methods.filter { $0 != method }, id: \.self) { other in
                    Button(other == .authenticator ? "Use the authenticator app" : other == .email ? "Email me a code" : "Use a backup code") { model.use(other) }
                }
            }
        }
    }

    @ViewBuilder private var problem: some View {
        if let words = model.problem {
            Text(words).foregroundColor(.red).accessibilityFocused($onProblem)
        }
    }
}

@available(iOS 15.0, *)
private struct ForgotPasswordView: View {
    @ObservedObject var model: NativeSignIn.Model
    @State private var sent = false

    var body: some View {
        Form {
            Section {
                TextField("Email", text: $model.email).textContentType(.username).keyboardType(.emailAddress).textInputAutocapitalization(.never).disableAutocorrection(true)
            } footer: {
                VStack(alignment: .leading, spacing: 8) {
                    if sent { Text("If there is an account with this email, a link is on its way. Choose a new password with it, then sign in here.").foregroundColor(.primary) }
                    if let p = model.problem { Text(p).foregroundColor(.red) }
                }
            }
            Section { Button(sent ? "Send it again" : "Email me a link") { model.sendLink { sent = true } }.disabled(!model.email.contains("@")) }
        }
        .disabled(model.busy)
        .navigationTitle("New password")
        .onDisappear { model.forgetProblem() }
    }
}

@available(iOS 15.0, *)
private struct NewAccountView: View {
    @ObservedObject var model: NativeSignIn.Model
    @State private var name = ""
    @State private var password = ""

    var body: some View {
        Form {
            Section {
                TextField("Name", text: $name).textContentType(.name)
                TextField("Email", text: $model.email).textContentType(.username).keyboardType(.emailAddress).textInputAutocapitalization(.never).disableAutocorrection(true)
                PasswordField(title: "Password", text: $password, isNew: true)
            } header: { Text(model.server).textCase(nil) } footer: {
                VStack(alignment: .leading, spacing: 8) { Text("At least 8 characters."); if let p = model.problem { Text(p).foregroundColor(.red) } }
            }
            Section {
                Button("Create account") { model.createAccount(name, password) }
                    .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty || !model.email.contains("@") || password.count < 8)
            }
        }
        .disabled(model.busy)
        .navigationTitle("New account")
        .onDisappear { model.forgetProblem() }
    }
}

// MARK: - What it does

@available(iOS 15.0, *)
extension NativeSignIn {
    @MainActor
    final class Model: ObservableObject {
        enum Page { case password, code(SignInClient.Challenge, SignInClient.Method) }
        @Published var email: String
        @Published var password = ""
        @Published var code = ""
        /// Don't ask for a code on this iPhone for 30 days.
        @Published var trust = false
        @Published private(set) var page = Page.password
        @Published private(set) var busy = false
        @Published private(set) var problem: String?
        /// A new code half a minute after the last, as on the web page.
        @Published private(set) var maySendAgain = true
        /// Whose sign-in ended, when it's a second time.
        let again: String?
        var done: () -> Void = {}
        /// Close the sheet, and then something.
        var closed: (@escaping () -> Void) -> Void = { _ in }

        private let session: AIDJSession, client: SignInClient, web: WebCookieJar?
        private var task: Task<Void, Never>?

        init(session: AIDJSession, web: WebCookieJar?) {
            (self.session, client, self.web) = (session, session.client, web)
            email = session.account?.email ?? ""
            again = session.account?.name
        }

        var server: String { session.server.host ?? "" }
        var isPassword: Bool { if case .password = page { return true }; return false }
        var canSignIn: Bool { !email.isEmpty && !password.isEmpty }

        func signIn() {
            guard canSignIn else { return }
            run { [self] in
                switch try await session.signIn(email: email, password: password) {
                case let .signedIn(s): await finish(s)
                case let .needsCode(challenge):
                    guard let first = challenge.methods.first else { throw SignInClient.Failure.odd }
                    password = ""
                    try await show(first, challenge)
                }
            }
        }

        func enterCode() {
            guard case let .code(challenge, method) = page, let code = method.code(from: code) else { return }
            run { [self] in await finish(try await client.enter(code, by: method, for: challenge, trust: trust)) }
        }

        func use(_ method: SignInClient.Method) {
            guard case let .code(challenge, _) = page else { return }
            run { [self] in try await show(method, challenge) }
        }

        private func show(_ method: SignInClient.Method, _ challenge: SignInClient.Challenge) async throws {
            code = ""
            page = .code(challenge, method)
            guard method == .email, maySendAgain else { return }
            try await client.emailCode(for: challenge)
            maySendAgain = false
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: 30_000_000_000)
                self?.maySendAgain = true
            }
        }

        private func finish(_ s: SignInClient.Session) async {
            guard !Task.isCancelled else { return }
            password = ""
            await session.signedIn(s, web: web)
            done()
        }

        func sendLink(_ sent: @escaping () -> Void) {
            run { [self] in
                try await client.forgotPassword(email: email)
                sent()
            }
        }

        func createAccount(_ name: String, _ password: String) {
            run { [self] in await finish(try await client.createAccount(name: name, email: email, password: password)) }
        }

        // The app goes to the other server.
        func startDemo() { run { [self] in try await NativeAudioPlugin.shared?.startDemo(); closed {} } }
        func leaveDemo() {
            closed {
                Task { @MainActor in
                    guard let p = NativeAudioPlugin.shared else { return }
                    await p.leaveDemo()
                    if p.signIn?.credential == nil { p.showSignIn() }
                }
            }
        }

        func forgetProblem() { problem = nil }

        func cancel() { task?.cancel() }

        /// One thing at a time.
        private func run(_ what: @escaping () async throws -> Void) {
            guard !busy else { return }
            (busy, problem) = (true, nil)
            task = Task {
                do { try await what() } catch {
                    let failure = error as? SignInClient.Failure
                    if failure != .noAnswer { code = "" } // that one may well be right
                    if failure?.then == .startOver { page = .password }
                    problem = failure?.words ?? "That didn't work. Try again."
                }
                busy = false
            }
        }
    }

    /// The web view's cookies, for AIDJSession.
    @MainActor
    final class WebCookies: WebCookieJar {
        private let store: WKHTTPCookieStore
        init(_ web: WKWebView) { store = web.configuration.websiteDataStore.httpCookieStore }
        func cookies() async -> [HTTPCookie] { await store.allCookies() }
        func set(_ cookie: HTTPCookie) async { await store.setCookie(cookie) }
        /// Streams get theirs from the shared store: it goes from there too.
        func delete(_ cookie: HTTPCookie) async {
            await store.deleteCookie(cookie)
            HTTPCookieStorage.shared.deleteCookie(cookie)
        }
    }
}
