import SwiftUI
import UIKit

/// Settings > Account > Invites, for an admin: who may create an account. The same as on the web's Admin page.
@available(iOS 15.0, *)
struct InvitesView: View {
    @ObservedObject var model: AccountModel
    @State private var invites: SignInClient.Invites?
    @State private var email = ""
    @State private var sent: SignInClient.Invited?

    var body: some View {
        Form {
            if let problem = model.problem { Section { Text(problem).foregroundColor(.red) } }
            Section {
                TextField("Email address", text: $email)
                    .textContentType(.emailAddress).keyboardType(.emailAddress).textInputAutocapitalization(.never).disableAutocorrection(true)
                    .submitLabel(.send).onSubmit(invite)
                Button("Invite", action: invite).disabled(clean.isEmpty)
            } footer: {
                Text(invites?.inviteOnly == false ? "Right now anybody can create an account. Invites count once the server is set to invite-only." : "Only the address you invite can create an account.")
            }
            if let sent {
                Section {
                    Text(sent.emailed ? "\(sent.email) has the link in their mail." : "\(sent.email) is invited, but no mail was sent. Send them the link yourself.")
                    if #available(iOS 16.0, *) { ShareLink("Send the link", item: sent.link) }
                    Button("Copy the link") { UIPasteboard.general.url = sent.link }
                }
            }
            if let all = invites?.all {
                Section {
                    if all.isEmpty { Text("Nobody yet.").foregroundColor(.secondary) }
                    ForEach(all) { i in
                        HStack {
                            VStack(alignment: .leading) {
                                Text(i.email).lineLimit(1).truncationMode(.middle)
                                Text(words(i)).font(.footnote).foregroundColor(.secondary)
                            }
                            Spacer()
                            if i.canTakeBack {
                                Button("Take back") { run { client, who in try await client.takeBack(i, who); if sent?.email.lowercased() == i.email { sent = nil } } }
                                    .buttonStyle(.borderless).accessibilityLabel("Take back the invite for \(i.email)")
                            }
                        }
                    }
                } header: { Text("Invited") } footer: { Text("To get somebody's link again, invite them again.") }
            }
        }
        .disabled(model.busy)
        .overlay { if invites == nil && model.problem == nil { ProgressView() } }
        .navigationTitle("Invites")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { run { _, _ in } }
        .onDisappear { model.problem = nil }
    }

    private var clean: String { email.trimmingCharacters(in: .whitespacesAndNewlines) }
    private func invite() {
        guard !clean.isEmpty else { return }
        sent = nil
        run { client, who in sent = try await client.invite(who, email: clean); email = "" }
    }

    /// Does it, and has the list as it is then.
    private func run(_ what: @escaping (SignInClient, AIDJSession.Credential) async throws -> Void) {
        Task {
            await model.run(reloads: false) { client, who in
                try await what(client, who)
                invites = try await client.invites(who)
                return nil
            }
        }
    }

    private func words(_ i: SignInClient.Invite) -> String {
        func day(_ d: Date) -> String { d.formatted(date: .abbreviated, time: .omitted) }
        return i.joined.map { "Joined \(day($0))" } ?? i.invited.map { "Invited \(day($0))" } ?? "Invited in the server's settings"
    }
}
