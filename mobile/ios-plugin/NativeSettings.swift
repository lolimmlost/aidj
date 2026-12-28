import SwiftUI
import UIKit
import Network

/**
 * Settings, one page: this iPhone's own, your account's playback, AI DJ and recommendation
 * settings, and Developer. The rest (server, appearance, account, security, album art, services)
 * is still in the AIDJ tab.
 *
 * The account's settings live on the server (AIDJPreferences): read when the page opens, and each
 * change saved at once. The player keeps copies of the ones it needs, so a locked phone follows too.
 */

@available(iOS 15.0, *)
@MainActor
final class SettingsModel: ObservableObject {
    enum Status: Equatable {
        case loading, ready, offline
        /// Online, but the settings couldn't be read: why.
        case unreachable(String)
    }
    @Published private(set) var status = Status.loading
    @Published private var edits: AIDJPreferences.Edits
    /// They were read on this iPhone before, so there is something to show until the server answers.
    private var known: Bool
    private weak var player: OfflinePlayer?
    private var online = true
    private let monitor = NWPathMonitor()
    /// Saves the server has answered: what was read before one of them is older than it.
    private var saves = 0
    /// The AI DJ switch was flipped here, and the web app hasn't been told.
    private var turnedAIDJ = false

    /// The player's copies, where the web app's setQueue puts them too.
    private static let playerKeys: [(AIDJPreferences.Number, String)] = [
        (.crossfade, "aidj.crossfadeSec"), (.dripEvery, "aidj.dripEvery"),
        (.topUpAt, "aidj.refillAt"), (.topUpSize, "aidj.refillBatch"),
    ]

    init(player: OfflinePlayer?) {
        self.player = player
        let last = AIDJPreferences.onThisPhone
        known = last != nil
        var p = last ?? AIDJPreferences()
        // The web app may have told the player something newer since.
        for (n, key) in Self.playerKeys {
            if let v = UserDefaults.standard.object(forKey: key) as? NSNumber { p[n] = v.doubleValue }
        }
        if p[.aiPicks], let player { p[.aiDJ] = player.keepPlaying }
        edits = AIDJPreferences.Edits(p)
        monitor.pathUpdateHandler = { [weak self] path in
            Task { @MainActor in self?.network(path.status == .satisfied) }
        }
        monitor.start(queue: .global(qos: .utility))
    }

    deinit { monitor.cancel() }

    /// What the page shows: the server's settings with your changes on top.
    var shown: AIDJPreferences { edits.shown }
    func problem(_ s: AIDJPreferences.Switch) -> String? { edits.problem(s) }
    func problem(_ n: AIDJPreferences.Number) -> String? { edits.problem(n) }
    /// Not while the server can't be reached: the change couldn't be saved.
    var canChange: Bool { status == .ready || (status == .loading && known) }

    private func network(_ up: Bool) {
        guard up != online else { return }
        online = up
        if up { Task { await load() } } else { status = .offline }
    }

    func load() async {
        guard online else { return status = .offline }
        status = .loading
        let before = saves
        do {
            let p = try AIDJPreferences(answer: try await api().apiGet("api/preferences", [:]))
            if saves == before {
                edits.loaded(p)
                tellPlayer()
            }
            status = online ? .ready : .offline
        } catch {
            status = online ? .unreachable(error.localizedDescription) : .offline
        }
    }

    func change(_ s: AIDJPreferences.Switch, to on: Bool) {
        if s == .aiDJ { turnedAIDJ = true }
        edits.change(s, to: on)
        save()
    }

    func change(_ n: AIDJPreferences.Number, to value: Double) {
        edits.change(n, to: value)
        save()
    }

    /// One save at a time (see Edits): what changes meanwhile goes with the next.
    private func save() {
        guard let body = edits.next() else { return }
        Task {
            do {
                let p = try AIDJPreferences(answer: try await api().apiPost("api/preferences", body))
                saves += 1
                edits.answered(p)
                tellPlayer()
                save()
                if turnedAIDJ, edits.settled {
                    // The web app keeps this switch too. It saves it again, so only once ours are done.
                    turnedAIDJ = false
                    player?.keepPlaying = p[.aiDJ]
                }
            } catch {
                turnedAIDJ = false
                edits.failed(error.localizedDescription)
                await load() // it may have got there after all
            }
        }
    }

    private func api() throws -> OfflinePlayer {
        guard let player else { throw SubsonicError.failed("the player isn't ready") }
        return player
    }

    /// The player's copies, for a locked phone. The web app sends its own with its next queue.
    private func tellPlayer() {
        known = true
        let p = edits.saved
        AIDJPreferences.onThisPhone = p
        for (n, key) in Self.playerKeys { UserDefaults.standard.set(p[n], forKey: key) }
        UserDefaults.standard.set(p[.aiDJ] && p[.aiPicks], forKey: "aidj.webAIDJ")
        NativeAudioPlugin.shared?.settingsChanged()
    }
}

@available(iOS 15.0, *)
struct SettingsView: View {
    @ObservedObject var model: LibraryModel
    @StateObject private var account: SettingsModel
    @Environment(\.dismiss) private var envDismiss
    @Environment(\.closeSheet) private var closeSheet
    private func dismiss() { (closeSheet ?? { envDismiss() })() }
    @State private var moreAIDJ = false
    @State private var variety = "medium"
    @State private var waiting = 0
    @State private var totals = TrackStore.Totals()
    @State private var webDebug = NativeAudioPlugin.shared?.webDebug ?? true
    @State private var confirmClear = false

    init(model: LibraryModel) {
        self.model = model
        _account = StateObject(wrappedValue: SettingsModel(player: model.player))
    }

    var body: some View {
        NavigationView {
            Form {
                notice
                if NativeAudioPlugin.shared?.signIn?.credential != nil {
                    Section { NavigationLink { if ServerChoice.inDemo { DemoView(close: dismiss) } else { AccountView(close: dismiss) } } label: {
                        Label(ServerChoice.inDemo ? "Demo" : "Account", systemImage: "person.crop.circle")
                    } }
                }
                onThisPhone
                playback
                aiDJ
                radio
                recommendations
                developer
            }
            .confirmationDialog("Clear songs stored automatically?", isPresented: $confirmClear, titleVisibility: .visible) {
                Button("Clear", role: .destructive) {
                    NativeAudioPlugin.shared?.clearAutoCache()
                    model.nowModel.flash("Cleared songs stored automatically")
                }
            } message: { Text("Songs you downloaded stay. The others download again when they play.") }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .navigationViewStyle(.stack)
        .task {
            // Count down while downloads run.
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                waiting = model.player?.downloadsWaiting() ?? 0
                totals = NativeAudioPlugin.shared?.storedTotals() ?? totals
            }
        }
        .onAppear {
            guard let p = model.player else { return }
            variety = p.radioVariety
            waiting = p.downloadsWaiting()
            totals = NativeAudioPlugin.shared?.storedTotals() ?? TrackStore.Totals()
        }
        .task { await account.load() }
        .whenServerIsBack { if account.status != .ready { await account.load() } }
        .onChange(of: webDebug) { NativeAudioPlugin.shared?.webDebug = $0 }
        .onChange(of: variety) { model.player?.radioVariety = $0 }
    }

    /// Why the account's settings can't be changed now.
    @ViewBuilder private var notice: some View {
        switch account.status {
        case .ready:
            EmptyView()
        case .loading:
            if !account.canChange { Section { HStack { ProgressView(); Text("Loading…").foregroundColor(.secondary) } } }
        case .offline:
            Section { Text("You're offline: only the settings kept on this iPhone can be changed.").foregroundColor(.secondary) }
        case .unreachable(let why):
            Section {
                Text("Couldn't load your settings: \(why)").foregroundColor(.secondary)
                Button("Try again") { Task { await account.load() } }
            }
        }
    }

    private var onThisPhone: some View {
        Section("On this iPhone") {
            LabeledRow(title: "\(totals.count) songs", detail: ByteCountFormatter.string(fromByteCount: totals.bytes, countStyle: .file))
            LabeledRow(title: "Kept (downloaded by you)", detail: ByteCountFormatter.string(fromByteCount: totals.keptBytes, countStyle: .file))
            if waiting > 0 {
                Text("\(waiting) download\(waiting == 1 ? "" : "s") waiting").foregroundColor(.secondary)
                Button("Cancel waiting downloads", role: .destructive) {
                    NativeAudioPlugin.shared?.cancelDownloads()
                    waiting = 0
                }
            }
        }
    }

    @ViewBuilder private var playback: some View {
        Section("Playback") {
            slider("Crossfade", .crossfade) { $0 == 0 ? "Off" : "\($0.formatted()) s" }
        }
        Section {
            slider("Count a play after", .countAfter) { "\($0.formatted())%" }
        } footer: { Text("When a song counts as played and scrobbles.") }
        Section {
            toggle("Safe mode", .safeMode)
        } footer: { Text("The AI DJ and recommendations skip explicit songs.") }
    }

    @ViewBuilder private var aiDJ: some View {
        let picks = account.shown[.aiPicks]
        let on = picks && account.shown[.aiDJ]
        Section {
            toggle("AI DJ", .aiDJ, off: !picks)
            stepper(.dripEvery, off: !on) { "Add a pick every \($0) songs" }
            DisclosureGroup("More AI DJ settings", isExpanded: $moreAIDJ) {
                toggle("Match BPM and key", .matchMix, note: "Prefers songs that blend smoothly", off: !on)
                stepper(.moreCount, note: "Songs that sound like the one playing", off: !picks) { "More like this adds \(songs($0))" }
                stepper(.moreSpread, off: !picks) { "Spread over the next \(songs($0))" }
                toggle("Seed picks through the queue", .seedQueue, note: "Not just at the end", off: !on)
                if account.shown[.seedQueue] {
                    stepper(.seedDensity, off: !on) { "\($0) pick\($0 == 1 ? "" : "s") per 10 songs" }
                }
                stepper(.topUpAt, off: !on) { "Top up when \(songs($0)) \($0 == 1 ? "is" : "are") left" }
                stepper(.topUpSize, off: !on) { "Add \(songs($0)) each time" }
            }
        } header: { Text("AI DJ") } footer: {
            Text(picks ? "It also adds songs when Up next runs low."
                       : "Turn on AI recommendations below to use the AI DJ.")
        }
    }

    private func songs(_ n: Int) -> String { n == 1 ? "1 song" : "\(n) songs" }

    private var radio: some View {
        Section {
            Picker("Variety", selection: $variety) {
                Text("Close to the seed").tag("low")
                Text("Balanced").tag("medium")
                Text("Adventurous").tag("high")
            }
        } header: { Text("Radio") } footer: {
            Text("Start radio from any song, album, artist or playlist (long-press it, or its ⋯ menu).")
        }
    }

    @ViewBuilder private var recommendations: some View {
        Section {
            toggle("AI recommendations", .aiPicks)
        } header: { Text("Recommendations") } footer: { Text("Personal picks from what you play.") }
        // Not "Learn from your ratings" (.learn): the server takes it and ignores it.
        Section {
            toggle("Star in Navidrome", .star)
        } footer: { Text("A song you like gets a star in Navidrome.") }
    }

    private var developer: some View {
        Section {
            Toggle("Debug mode", isOn: $webDebug)
            NavigationLink("Diagnostics") { DeveloperFactsView() }
            NavigationLink("Recent log") { RecentLogView() }
            Button("Clear songs stored automatically", role: .destructive) { confirmClear = true }
        } header: { Text("Developer") } footer: {
            Text("Debug mode shows the console in the AIDJ tab and logs more; switching it reloads that tab. Clearing keeps the songs you downloaded.")
        }
    }

    // MARK: Rows for the account's settings (`off`: another setting has to be on first)

    private func toggle(_ title: String, _ s: AIDJPreferences.Switch, note: String? = nil, off: Bool = false) -> some View {
        Toggle(isOn: Binding(get: { account.shown[s] }, set: { account.change(s, to: $0) })) {
            SettingTitle(title: title, note: note, problem: account.problem(s))
        }
        .disabled(off || !account.canChange)
    }

    private func stepper(_ n: AIDJPreferences.Number, note: String? = nil, off: Bool = false, title: (Int) -> String) -> some View {
        Stepper(value: Binding(get: { account.shown[n] }, set: { account.change(n, to: $0) }), in: n.limits) {
            SettingTitle(title: title(Int(n.fit(account.shown[n]))), note: note, problem: account.problem(n))
        }
        .disabled(off || !account.canChange)
    }

    private func slider(_ title: String, _ n: AIDJPreferences.Number, text: @escaping (Double) -> String) -> some View {
        SettingSlider(title: title, value: account.shown[n], limits: n.limits, text: text, problem: account.problem(n)) {
            account.change(n, to: $0)
        }
        .disabled(!account.canChange)
    }
}

/// A row's title, and under it a few words on what it does and why its last change wasn't saved.
@available(iOS 15.0, *)
private struct SettingTitle: View {
    let title: String
    var note: String?
    let problem: String?
    @Environment(\.isEnabled) private var enabled

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).foregroundColor(enabled ? .primary : .secondary)
            if let note { Text(note).font(.caption).foregroundColor(.secondary) }
            if let problem { Text(problem).font(.caption).foregroundColor(.red) }
        }
    }
}

/// A slider with its value beside the title. It hands over the value once: when it's let go.
@available(iOS 15.0, *)
private struct SettingSlider: View {
    let title: String
    let value: Double
    let limits: ClosedRange<Double>
    let text: (Double) -> String
    let problem: String?
    let done: (Double) -> Void
    @State private var dragged: Double?
    @State private var held = false

    var body: some View {
        let now = dragged ?? value
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                SettingTitle(title: title, problem: problem)
                Spacer()
                Text(text(now)).foregroundColor(.secondary).monospacedDigit()
            }
            Slider(value: Binding(get: { now }, set: move), in: limits) { holding in
                held = holding
                if !holding, let v = dragged { dragged = nil; done(v) }
            }
            .accessibilityLabel(title)
            .accessibilityValue(text(now))
        }
    }

    /// VoiceOver moves it without holding it: that value counts at once.
    private func move(to v: Double) {
        if held { dragged = v.rounded() } else { done(v.rounded()) }
    }
}

/// Settings → Developer → Diagnostics.
@available(iOS 15.0, *)
struct DeveloperFactsView: View {
    @State private var facts: [(String, String)] = []
    var body: some View {
        List {
            ForEach(facts, id: \.0) { f in
                HStack {
                    Text(f.0)
                    Spacer()
                    Text(f.1).foregroundColor(.secondary).lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                }
            }
        }
        .navigationTitle("Diagnostics")
        .task {
            while !Task.isCancelled {
                facts = NativeAudioPlugin.shared?.developerFacts() ?? []
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
    }
}

/// Settings → Developer → Recent log: the plugin's last diagnostic lines, newest first.
@available(iOS 15.0, *)
struct RecentLogView: View {
    @State private var lines: [String] = []
    var body: some View {
        List(Array(lines.reversed().enumerated()), id: \.offset) { _, line in
            Text(line).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
        }
        .listStyle(.plain)
        .navigationTitle("Recent log")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button("Copy") { UIPasteboard.general.string = lines.joined(separator: "\n") }
            }
        }
        .task {
            while !Task.isCancelled {
                lines = NativeAudioPlugin.shared?.recentLog ?? []
                try? await Task.sleep(nanoseconds: 2_000_000_000)
            }
        }
    }
}
