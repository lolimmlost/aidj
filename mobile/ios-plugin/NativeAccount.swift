import SwiftUI
import UIKit

/**
 * The account, from Settings: name, password, two-step verification, the devices that are signed in, and signing out.
 * The same as on the web in Settings > Profile and Security; what asks the server is in AIDJKit (Account.swift).
 */
@available(iOS 15.0, *)
@MainActor
final class AccountModel: ObservableObject {
    @Published private(set) var about: SignInClient.About?
    @Published private(set) var devices: [SignInClient.Device]?
    @Published private(set) var trustedUntil: Date?
    @Published private(set) var busy = false
    @Published var problem: String?

    private var plugin: NativeAudioPlugin? { NativeAudioPlugin.shared }
    private var session: AIDJSession? { plugin?.signIn }

    func load() async {
        trustedUntil = session?.trustedUntil
        guard let session, let who = session.credential else { return }
        do {
            about = try await session.client.about(who)
            devices = try await session.client.devices(who)
        } catch { problem = Self.words(error) }
    }

    /// One thing at a time. True when it worked.
    @discardableResult
    func run(reloads: Bool = true, _ what: (SignInClient, AIDJSession.Credential) async throws -> SignInClient.Session?) async -> Bool {
        guard !busy, let session, let who = session.credential else { return false }
        (busy, problem) = (true, nil)
        defer { busy = false }
        do {
            // Some of it ends this session and begins another: the app and its page go on with that one.
            if let next = try await what(session.client, who) { await plugin?.goOn(with: next) }
            if reloads { await load() }
            return true
        } catch {
            problem = Self.words(error)
            return false
        }
    }

    func signOut() async { await plugin?.signOut() }
    func askForCodesAgain() async { await plugin?.forgetTrust(); trustedUntil = nil }

    static func words(_ e: Error) -> String { (e as? SignInClient.Failure)?.words ?? e.localizedDescription }
}

@available(iOS 15.0, *)
struct AccountView: View {
    @StateObject private var model = AccountModel()
    /// Closes Settings, for after signing out.
    var close: () -> Void
    @State private var name = ""
    @State private var asksToSignOut = false

    var body: some View {
        Form {
            if let problem = model.problem { Section { Text(problem).foregroundColor(.red) } }
            Section {
                HStack {
                    TextField("Name", text: $name).textContentType(.name).submitLabel(.done).onSubmit(saveName)
                    if let about = model.about, !clean.isEmpty, clean != about.name { Button("Save", action: saveName) }
                }
                if let about = model.about { LabeledRow(title: "Email", detail: about.email) }
            } header: { Text("You") }
            Section("Security") {
                NavigationLink("Change password") { ChangePasswordView(model: model) }
                NavigationLink { TwoFactorView(model: model) } label: {
                    LabeledRow(title: "Two-step verification", detail: model.about.map { $0.twoFactor ? "On" : "Off" })
                }
                if let until = model.trustedUntil {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("This iPhone needs no code until \(until.formatted(date: .abbreviated, time: .omitted)).")
                        Button("Ask for a code again") { Task { await model.askForCodesAgain() } }
                    }
                }
            }
            if model.about?.isAdmin == true {
                Section { NavigationLink("Invites") { InvitesView(model: model) } } footer: { Text("Who may create an account on this server.") }
            }
            devices
            Section {
                // Here, not on the whole form: iOS 26 shows the question where it is attached.
                Button("Sign out", role: .destructive) { asksToSignOut = true }
                    .confirmationDialog("Sign out of this iPhone?", isPresented: $asksToSignOut, titleVisibility: .visible) {
                        Button("Sign out", role: .destructive) { Task { await model.signOut(); close() } }
                    }
            } footer: { Text("The music stops, and your queue on this iPhone is cleared. Songs stored on it stay.") }
        }
        .disabled(model.busy)
        .overlay { if model.about == nil && model.problem == nil { ProgressView() } }
        .navigationTitle("Account")
        .navigationBarTitleDisplayMode(.inline)
        .task { await model.load() }
        .onChange(of: model.about) { if let n = $0?.name { name = n } }
    }

    private var clean: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    private func saveName() {
        guard !clean.isEmpty, clean != model.about?.name else { return }
        Task { await model.run { client, who in try await client.rename(who, to: clean); return nil } }
    }

    private var devices: some View {
        Section {
            ForEach(model.devices ?? []) { d in
                HStack {
                    VStack(alignment: .leading) {
                        Text(d.name)
                        Text(d.isThis ? "This iPhone" : d.used.map { $0.formatted(.relative(presentation: .named)) } ?? "").font(.footnote).foregroundColor(.secondary)
                    }
                    Spacer()
                    if !d.isThis { Button("Sign out") { Task { await model.run { client, who in try await client.end(d, who); return nil } } }.buttonStyle(.borderless) }
                }
            }
            if (model.devices?.filter { !$0.isThis }.count ?? 0) > 1 {
                Button("Sign out all others", role: .destructive) { Task { await model.run { client, who in try await client.endOthers(who); return nil } } }
            }
        } header: { Text("Signed in") }
    }
}

/// Instead of the account, for a guest of the demo.
@available(iOS 15.0, *)
struct DemoView: View {
    var close: () -> Void

    var body: some View {
        Form {
            Section {
                Text("You are listening as a guest, with songs by TOPSHELF BEATZ.")
            } footer: { Text("What you like and your playlists stay as long as you use the app now and then.") }
            Section {
                Button("Leave the demo") { Task { await NativeAudioPlugin.shared?.leaveDemo(); close() } }
            } footer: { Text("To sign in with your own account. The music stops; the demo is still there when you come back.") }
        }
        .navigationTitle("Demo")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// A password field that can show what is typed.
@available(iOS 15.0, *)
struct PasswordField: View {
    let title: String
    @Binding var text: String
    var isNew = false
    @State private var shows = false

    var body: some View {
        HStack {
            Group {
                if shows { TextField(title, text: $text).textInputAutocapitalization(.never).disableAutocorrection(true) } else { SecureField(title, text: $text) }
            }
            .textContentType(isNew ? .newPassword : .password)
            Button { shows.toggle() } label: { Image(systemName: shows ? "eye.slash" : "eye") }
                .buttonStyle(.borderless).foregroundColor(.secondary)
                .accessibilityLabel(shows ? "Hide password" : "Show password")
        }
    }
}

@available(iOS 15.0, *)
private struct ChangePasswordView: View {
    @ObservedObject var model: AccountModel
    @Environment(\.dismiss) private var dismiss
    @State private var old = ""
    @State private var new = ""
    @State private var others = true

    var body: some View {
        Form {
            Section { PasswordField(title: "Current password", text: $old) }
            Section {
                PasswordField(title: "New password", text: $new, isNew: true)
                Toggle("Sign out my other devices", isOn: $others)
            } footer: { VStack(alignment: .leading, spacing: 8) { Text("At least 8 characters."); if let p = model.problem { Text(p).foregroundColor(.red) } } }
            Section {
                Button("Change password") {
                    Task { if await model.run({ client, who in try await client.changePassword(who, from: old, to: new, endOthers: others) }) { dismiss() } }
                }
                .disabled(old.isEmpty || new.count < 8)
            }
        }
        .disabled(model.busy)
        .navigationTitle("Change password")
        .onDisappear { model.problem = nil }
    }
}

@available(iOS 15.0, *)
private struct TwoFactorView: View {
    @ObservedObject var model: AccountModel
    @State private var password = ""
    @State private var code = ""
    @State private var setup: SignInClient.Setup?
    /// To write down: shown once.
    @State private var codes: [String] = []

    var body: some View {
        Form {
            if let p = model.problem { Section { Text(p).foregroundColor(.red) } }
            if !codes.isEmpty { backupCodes }
            if let setup { connect(setup) } else if model.about?.twoFactor == true { isOn } else { isOff }
        }
        .disabled(model.busy)
        .navigationTitle("Two-step verification")
        .navigationBarTitleDisplayMode(.inline)
        .onDisappear { model.problem = nil }
    }

    @ViewBuilder private var isOff: some View {
        Section { PasswordField(title: "Your password", text: $password) } footer: {
            Text("Signing in then takes a code from an authenticator app as well, like Passwords on this iPhone.")
        }
        Section {
            Button("Set up") {
                Task {
                    var got: SignInClient.Setup?
                    await model.run { client, who in got = try await client.beginTwoFactor(who, password: password); return nil }
                    if let got { (setup, password) = (got, "") }
                }
            }
            .disabled(password.isEmpty)
        }
    }

    @ViewBuilder private func connect(_ s: SignInClient.Setup) -> some View {
        Section {
            Button("Open in an authenticator app") { UIApplication.shared.open(s.address) }
            LabeledRow(title: "Key", detail: s.key).textSelection(.enabled)
            Button("Copy the key") { UIPasteboard.general.setItems([["public.utf8-plain-text": s.key]], options: [.expirationDate: Date().addingTimeInterval(120)]) }
        } header: { Text("1. Add AIDJ to your authenticator app") }
        Section {
            TextField("6 digits", text: $code).keyboardType(.numberPad).textContentType(.oneTimeCode).font(.body.monospacedDigit())
            Button("Turn it on") {
                Task {
                    guard await model.run({ client, who in try await client.finishTwoFactor(who, code: code.filter(\.isNumber)) }) else { return }
                    (codes, setup, code) = (s.backupCodes, nil, "")
                }
            }
            .disabled(code.filter(\.isNumber).count != 6)
        } header: { Text("2. Type the code it shows") }
    }

    @ViewBuilder private var isOn: some View {
        Section { PasswordField(title: "Your password", text: $password) } footer: { Text("Two-step verification is on.") }
        Section {
            Button("New backup codes") {
                Task {
                    var got: [String] = []
                    if await model.run({ client, who in got = try await client.newBackupCodes(who, password: password); return nil }) { (codes, password) = (got, "") }
                }
            }
            Button("Turn it off", role: .destructive) {
                Task { if await model.run({ client, who in try await client.endTwoFactor(who, password: password) }) { (codes, password) = ([], "") } }
            }
        }
        .disabled(password.isEmpty)
    }

    private var backupCodes: some View {
        Section {
            Text(codes.joined(separator: "\n")).font(.body.monospaced()).textSelection(.enabled)
            Button("Copy the codes") { UIPasteboard.general.string = "AIDJ backup codes\n\n" + codes.joined(separator: "\n") }
        } header: { Text("Your backup codes") } footer: {
            Text("Keep them somewhere safe: they are the way in when you don't have your authenticator app. Each works once. They aren't shown again.")
        }
    }
}
