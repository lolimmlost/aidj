import SwiftUI
import UIKit

/*
 * What there is to do with a set of the DJ Lab once it has been played: look back at it, play it again, and hear its
 * mixes once more to say which ones are proven. The model is LabModel (NativeLab.swift), the rules and the sound are in
 * AIDJKit (LabSavedSet, LabKnown, LabSnippet).
 */

// MARK: - A mix to look at

/// The old song above, the new one below. Shaded: the bass is out. The line: it changes over. The bar: both play.
@available(iOS 15.0, *)
struct MixPicture: View {
    let picture: LabPicture
    /// 0...1, where it is; nil: not there yet.
    let place: () -> Double?

    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.1)) { _ in
            let now = place()
            Canvas { g, size in
                let lane = (size.height - 12) / 2, step = size.width / CGFloat(picture.a.count)
                func x(_ at: Double) -> CGFloat { size.width * CGFloat(at) }
                g.fill(Path(CGRect(x: x(picture.cut), y: 0, width: x(picture.swap) - x(picture.cut), height: lane)), with: .color(.orange.opacity(0.3)))
                for (levels, middle) in [(picture.a, lane / 2), (picture.b, lane * 1.5 + 3)] {
                    for (i, level) in levels.enumerated() where level > 0 {
                        let h = max(1.5, lane * CGFloat(level))
                        g.fill(Path(roundedRect: CGRect(x: CGFloat(i) * step, y: middle - h / 2, width: step * 0.65, height: h), cornerRadius: 1), with: .color(.secondary))
                    }
                }
                g.fill(Path(CGRect(x: x(picture.swap) - 1, y: 0, width: 2, height: size.height - 7)), with: .color(.accentColor))
                g.fill(Path(roundedRect: CGRect(x: x(picture.begins), y: size.height - 4, width: x(picture.ends) - x(picture.begins), height: 4), cornerRadius: 2), with: .color(.accentColor))
                if let now { g.fill(Path(CGRect(x: x(now) - 1, y: 0, width: 2, height: size.height)), with: .color(.red)) }
            }
        }
        .frame(height: 84)
        .accessibilityElement()
        .accessibilityLabel("The mix: the old song above, the new one below")
    }
}

@available(iOS 15.0, *)
struct Thumbs: View {
    @ObservedObject var model: LabModel
    let from: LabThumb.Song, to: LabThumb.Song

    var body: some View {
        let mine = model.lab.thumb(from: from, to: to)
        HStack(spacing: 18) {
            Button { model.thumb(up: true, from: from, to: to) } label: { Image(systemName: mine == true ? "hand.thumbsup.fill" : "hand.thumbsup") }.accessibilityLabel("Good transition")
            Button { model.thumb(up: false, from: from, to: to) } label: { Image(systemName: mine == false ? "hand.thumbsdown.fill" : "hand.thumbsdown") }.accessibilityLabel("Bad transition")
        }
        .buttonStyle(.borderless)
    }
}

// MARK: - What comes next

@available(iOS 15.0, *)
struct PickNextView: View {
    @ObservedObject var model: LabModel
    @Binding var isOpen: Bool
    private var lab: LabSet { model.lab }
    private var isFixed: Bool { lab.next?.stage == .committed || lab.next?.stage == .mixing }

    var body: some View {
        NavigationView {
            List {
                let proven = lab.proven, those = Set(proven.map(\.song.song.id))
                if !proven.isEmpty {
                    Section("Your proven transitions") {
                        ForEach(proven, id: \.song.song.id) { p in choice(p.song, [p.plays == 1 ? "played once" : "played \(p.plays) times"]) }
                    }
                }
                Section {
                    ForEach(model.candidates.filter { !those.contains($0.song.id) }.prefix(40), id: \.song.id) { choice($0, $0.reasons + $0.warnings) }
                    if model.candidates.isEmpty { Text("Nothing left that goes with it.").foregroundColor(.secondary) }
                } header: { Text("Goes with it") } footer: { Text("Tap to mix it in next. Swipe to play it after the next one.") }
                if !lab.queue.isEmpty {
                    Section("After that") {
                        ForEach(lab.queue) { LabView.row($0, "") }.onDelete { i in i.map { lab.queue[$0].id }.forEach(lab.removeFromQueue) }
                    }
                }
            }
            .navigationTitle("What comes next")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { isOpen = false } } }
        }
        .navigationViewStyle(.stack)
        .onChange(of: lab.status == .idle) { if $0 { isOpen = false } }
    }

    private func choice(_ c: LabPick.Candidate, _ words: [String]) -> some View {
        Button {
            lab.lock(c.song)
            isOpen = false
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                LabView.row(c.song, "\(LabView.bpm(c.analysis.bpm)) BPM")
                if !words.isEmpty { Text(words.joined(separator: " · ")).font(.caption).foregroundColor(c.thumb == false ? .red : .secondary) }
            }
        }
        .foregroundColor(.primary)
        .disabled(isFixed || c.song.id == lab.next?.song.id)
        .swipeActions { Button("After next") { lab.add(c.song) }.tint(.blue) }
    }
}

// MARK: - After the set

@available(iOS 15.0, *)
struct AfterSetView: View {
    @ObservedObject var model: LabModel
    let set: LabSavedSet
    /// Not links in the list: what is judged leaves the list, and would take the page it leads to along.
    @State private var hears: [LabSavedSet.Mix] = []
    @State private var isHearing = false

    private func hear(_ mixes: [LabSavedSet.Mix]) { (hears, isHearing) = (mixes, true) }

    var body: some View {
        NavigationView {
            List {
                let open = model.lab.toReview(in: set)
                Section {
                    if open.isEmpty { Text("Give the good transitions a thumbs up, and you can hear them again here.").foregroundColor(.secondary) } else {
                        Button { hear(open) } label: { Label("Review the \(open.count == 1 ? "one" : "\(open.count)") you liked", systemImage: "play.fill") }
                    }
                } header: { Text("\(set.tracks.count) songs · \(length)\(model.isKept ? " · saved" : "")") }
                Section {
                    ForEach(set.mixes) { m in
                        HStack {
                            Button { hear([m]) } label: {
                                VStack(alignment: .leading) {
                                    Text("\(m.from.title) into \(m.to.title)").lineLimit(2).foregroundColor(.primary)
                                    Text(m.summary).font(.footnote).foregroundColor(.secondary)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.borderless)
                            Thumbs(model: model, from: m.from.name, to: m.to.name)
                        }
                    }
                } header: { Text("Transitions") } footer: { Text("Give the good ones a thumbs up while they are fresh. Tap one to hear it again.") }
                Section {
                    Button("Play this set again") { Task { await model.play(set) } }.disabled(model.isLooking)
                    PlaylistButton(model: model, set: set)
                    if model.isLooking { ProgressView() }
                    if let problem = model.problem { Text(problem).foregroundColor(.red) }
                }
            }
            .background(NavigationLink(isActive: $isHearing) { ReviewView(model: model, mixes: hears) } label: { EmptyView() }.hidden())
            .navigationTitle("Nice set")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { model.ended = nil } } }
        }
        .navigationViewStyle(.stack)
    }

    private var length: String {
        let last = model.lab.history.last.map { $0.at } ?? set.tracks.last?.at ?? 0
        return "\(max(1, Int((last / 60).rounded()))) min"
    }
}

@available(iOS 15.0, *)
private struct PlaylistButton: View {
    @ObservedObject var model: LabModel
    let set: LabSavedSet
    @State private var said: String?
    @State private var isDone = false

    var body: some View {
        Button(isDone ? "Saved as a playlist" : "Save as a playlist") {
            Task {
                do { try await model.saveAsPlaylist(set); isDone = true; said = nil } catch { said = "Couldn't save it: \(error.localizedDescription)" }
            }
        }
        .disabled(isDone)
        if let said { Text(said).foregroundColor(.red) }
    }
}

// MARK: - Past sets

@available(iOS 15.0, *)
struct PastSetsView: View {
    @ObservedObject var model: LabModel

    var body: some View {
        List {
            if let past = model.past {
                if past.isEmpty { Text("No sets yet.").foregroundColor(.secondary) }
                ForEach(past) { s in
                    NavigationLink { PastSetView(model: model, set: s) } label: {
                        HStack {
                            VStack(alignment: .leading) {
                                Text(s.day)
                                Text("\(s.tracks.count) songs · \(LabView.bpm(s.setBpm)) BPM").font(.footnote).foregroundColor(.secondary)
                            }
                            Spacer()
                            VStack(alignment: .trailing) {
                                let open = model.lab.toReview(in: s).count
                                if open > 0 { Text("\(open) to review") }
                                if let stopped = s.stopped(in: past) { Text("stopped at \(stopped.at + 1)") }
                            }
                            .font(.footnote).foregroundColor(.accentColor)
                        }
                    }
                }
            } else {
                ProgressView()
            }
        }
        .navigationTitle("Past sets")
        .task { await model.loadPast() }
    }
}

@available(iOS 15.0, *)
struct PastSetView: View {
    @ObservedObject var model: LabModel
    /// As the list has it, and then all of it.
    @State var set: LabSavedSet
    @State private var isWhole = false

    init(model: LabModel, set: LabSavedSet) { (self.model, _set) = (model, State(initialValue: set)) }

    var body: some View {
        let isOn = model.lab.status != .idle, stopped = set.stopped(in: model.past ?? [])
        List {
            if let problem = model.problem { Section { Text(problem).foregroundColor(.red) } }
            Section {
                if let stopped {
                    Button { Task { await model.play(set, from: stopped.at, bar: stopped.fromBar) } } label: { Label("Continue at song \(stopped.at + 1)", systemImage: "play.fill") }
                }
                Button { Task { await model.play(set) } } label: { Label("Play again", systemImage: "repeat") }
                if model.isLooking { HStack { ProgressView(); Text("Looking for its songs…").padding(.leading, 6) } }
            } header: { Text("\(set.tracks.count) songs · \(LabView.bpm(set.setBpm)) BPM") } footer: { if isOn { Text("A set is playing. End it to play this one.") } }
            .disabled(isOn || model.isLooking)
            Section {
                NavigationLink { ReviewView(model: model, mixes: toHear) } label: {
                    VStack(alignment: .leading) {
                        Text("Review its transitions")
                        let liked = model.lab.toReview(in: set).count
                        if liked > 0 { Text(liked == 1 ? "The one you liked comes first" : "The \(liked) you liked come first").font(.footnote).foregroundColor(.secondary) }
                    }
                }
                .disabled(isOn || !isWhole || set.mixes.isEmpty)
            }
            Section {
                ForEach(Array(set.tracks.enumerated()), id: \.offset) { i, t in
                    let isGone = model.isGone(t) == true
                    Button { Task { await model.play(set, from: i) } } label: {
                        HStack {
                            VStack(alignment: .leading) {
                                Text("\(i + 1)  \(t.title)").lineLimit(1)
                                Text(isGone ? "No longer in your library" : i == stopped?.at ? "\(t.artist) · stopped here" : t.artist).font(.footnote).foregroundColor(.secondary).lineLimit(1)
                            }
                            Spacer()
                            Text(LabView.time(t.at) + (t.kind.map { " · \($0.rawValue)" } ?? "")).font(.footnote.monospacedDigit()).foregroundColor(.secondary)
                        }
                    }
                    .foregroundColor(isGone ? .secondary : .primary)
                    .disabled(isGone || isOn || model.isLooking)
                }
            } header: { Text("Songs") } footer: { Text("Tap a song to start the set there.") }
            Section { PlaylistButton(model: model, set: set) }
        }
        .navigationTitle(set.day)
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if let whole = try? await model.whole(set) { (set, isWhole) = (whole, true) }
            _ = try? await model.find(set.tracks)
        }
    }

    /// Those you liked and haven't judged, then the others, then those you have judged.
    private var toHear: [LabSavedSet.Mix] {
        let liked = Set(model.lab.toReview(in: set).map(\.id))
        func rank(_ m: LabSavedSet.Mix) -> Int {
            if liked.contains(m.id) { return 0 }
            switch model.lab.book[m.from.id, m.to.id]?.status { case .proven, .needsWork: return 2; default: return 1 }
        }
        return set.mixes.enumerated().sorted { (rank($0.element), $0.offset) < (rank($1.element), $1.offset) }.map(\.element)
    }
}

// MARK: - The review

/// Mixes, heard again one after the other, and your word on each.
@available(iOS 15.0, *)
@MainActor
final class LabReview: ObservableObject {
    enum Stage: Equatable { case loading, ready, failed(String), over }

    @Published private(set) var mixes: [LabSavedSet.Mix]
    /// To choose from, not to go through.
    private let isList: Bool
    @Published private(set) var at = 0
    @Published private(set) var stage = Stage.loading
    @Published private(set) var isSaving = false
    @Published private(set) var problem: String?
    @Published private(set) var isPlaying = false
    @Published var repeats = true { didSet { snippet?.repeats = repeats } }
    private(set) var proven = 0, needsWork = 0, left = 0
    private(set) var snippet: LabSnippet?
    private let model: LabModel
    private var job: Task<Void, Never>?, tracks: [String: Task<LabSet.Track, Error>] = [:], wasHeld = false, isOpen = false

    init(model: LabModel, mixes: [LabSavedSet.Mix], isList: Bool = false) { (self.model, self.mixes, self.isList) = (model, mixes, isList) }

    func go(to i: Int) { at = i; show() }
    func put(_ new: [LabSavedSet.Mix]) { mixes = new; go(to: 0) }

    var mix: LabSavedSet.Mix? { at < mixes.count ? mixes[at] : nil }
    var known: LabKnown? { mix.flatMap { model.lab.book[$0.from.id, $0.to.id] } }

    func open() {
        guard !isOpen else { return }
        isOpen = true
        model.review = self
        // The set may be only minutes old: then its pairs aren't in the book yet.
        if !isList { Task { await model.loadBook(fresh: true); objectWillChange.send() } }
        show()
    }

    func close() {
        isOpen = false
        job?.cancel()
        pause()
        tracks.values.forEach { $0.cancel() }
        (tracks, snippet) = ([:], nil)
        if model.review === self { model.review = nil }
    }

    private func track(_ t: LabSavedSet.Song) -> Task<LabSet.Track, Error> {
        if let there = tracks[t.id] { return there }
        let new = Task { [model] in try await model.track(t) }
        tracks[t.id] = new
        return new
    }

    private func show() {
        snippet?.pause()
        snippet = nil
        isPlaying = false
        job?.cancel()
        guard let m = mix else { stage = .over; tracks = [:]; return }
        stage = .loading
        // Two songs are 100 MB: those of this mix and of the next one, no more.
        let soon = mixes[at..<min(mixes.count, at + 2)].flatMap { [$0.from.id, $0.to.id] }
        for (id, t) in tracks where !soon.contains(id) { t.cancel(); tracks[id] = nil }
        job = Task { [weak self] in
            guard let self else { return }
            do {
                let a = try await self.track(m.from).value, b = try await self.track(m.to).value
                let made = await LabSnippet.make(m, a, b, self.model.lab.mixer, hard: self.model.lab.hard)
                guard !Task.isCancelled else { return }
                guard let made else { self.stage = .failed("These two can't be mixed any more: one of them may be another file by now."); return }
                made.repeats = self.repeats
                self.snippet = made
                self.stage = .ready
                if UIApplication.shared.applicationState != .background { self.play() }
                if self.at + 1 < self.mixes.count { _ = self.track(self.mixes[self.at + 1].from); _ = self.track(self.mixes[self.at + 1].to) }
            } catch {
                guard !Task.isCancelled else { return }
                self.tracks[m.from.id] = nil
                self.tracks[m.to.id] = nil
                self.stage = .failed(error.localizedDescription)
            }
        }
    }

    func again() { show() }

    // MARK: The sound

    func play(from place: Double? = nil) {
        guard let snippet else { return }
        model.begin("a mix") {
            snippet.play(from: place)
            isPlaying = true
        }
        model.updateLockScreen()
    }

    func pause() {
        guard let snippet, snippet.isPlaying else { return }
        snippet.pause()
        isPlaying = false
        model.rests()
    }

    func toggle() { if isPlaying { pause() } else { play() } }
    func jump(to part: Double) { if let snippet { snippet.jump(to: part * snippet.seconds); objectWillChange.send() } }

    /// A call, or another app that plays; and after it.
    func hold() {
        guard isPlaying else { return }
        wasHeld = true
        snippet?.pause()
        isPlaying = false
    }
    func goOn() { if wasHeld { play() }; wasHeld = false }

    func tick() {
        guard let snippet else { return }
        snippet.tick()
        if isPlaying, !snippet.isPlaying { isPlaying = false; model.rests() }
    }

    // MARK: Your word

    func skip() { left += 1; next() }
    private func next() { at += 1; problem = nil; show() }

    /// `leaves`: the two songs don't fit, so the Lab doesn't choose them after each other any more.
    func say(_ status: LabKnown.Status, why: String = "", leaves: Bool = false) {
        guard let m = mix, let plan = snippet?.plan, !isSaving else { return }
        isSaving = true
        problem = nil
        Task {
            defer { isSaving = false }
            do {
                try await model.judge(m, plan, status, why: why)
                if leaves { model.thumb(up: false, from: m.from.name, to: m.to.name) }
                if status == .proven { proven += 1 } else { needsWork += 1 }
                next()
            } catch { problem = "Your word on this one isn't saved: \(error.localizedDescription)" }
        }
    }

    /// It was edited, and that is saved: your word on it too, if you wanted that.
    func saved(_ plan: LabPlan, _ isProven: Bool) {
        if isProven { proven += 1; return next() }
        // From here on it is about your version: "Proven" would put the old mix in its place.
        if let m = mix, let known { mixes[at] = known.mix(LabKnown.Take(plan), at: m.bpm) }
        show()
    }

    func role(_ role: LabKnown.Role) {
        guard let m = mix, !isSaving else { return }
        isSaving = true
        Task {
            defer { isSaving = false }
            do { try await model.role(known?.role == role ? nil : role, m); problem = nil } catch { problem = "That isn't saved: \(error.localizedDescription)" }
        }
    }
}

@available(iOS 15.0, *)
struct ReviewView: View {
    @ObservedObject var model: LabModel
    @StateObject private var review: LabReview
    @State private var asksWhy = false
    @State private var edits = false
    @Environment(\.dismiss) private var dismiss

    init(model: LabModel, mixes: [LabSavedSet.Mix]) {
        self.model = model
        _review = StateObject(wrappedValue: LabReview(model: model, mixes: mixes))
    }

    var body: some View {
        List {
            if let problem = review.problem ?? model.problem { Section { Text(problem).foregroundColor(.red) } }
            if let m = review.mix { card(m) } else { over }
        }
        .listStyle(.insetGrouped)
        .navigationTitle(review.mix == nil ? "Review" : "Review · \(review.at + 1) of \(review.mixes.count)")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { review.open() }
        .onDisappear { if !asksWhy { review.close() } }
        .sheet(isPresented: $asksWhy) { WhyView { why, leaves in review.say(.needsWork, why: why, leaves: leaves) } }
        .background(EmptyView().sheet(isPresented: $edits) {
            if let m = review.mix, let s = review.snippet { EditView(model: model, mix: m, was: s) { plan, isProven in review.saved(plan, isProven) } }
        })
    }

    @ViewBuilder private func card(_ m: LabSavedSet.Mix) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 3) {
                Text("\(m.from.title) → \(m.to.title)").font(.headline)
                Text((model.lab.thumb(from: m.from.name, to: m.to.name) == true ? "You liked it · " : "") + (review.snippet?.plan.summary ?? m.summary) + " · \(LabView.bpm(m.bpm)) BPM")
                    .font(.footnote).foregroundColor(.secondary)
                if let status = review.known?.status, status == .proven || status == .needsWork {
                    Text(status == .proven ? "You called it proven" : "You said it needs work").font(.footnote).foregroundColor(.secondary)
                }
            }
            MixPlayer(review: review)
        } footer: {
            if review.snippet?.isExact == false { Text("This set only kept the kind and the length of its mixes. The rest is worked out anew, so it may not be on the same bars.") }
        }
        Section {
            HStack(spacing: 10) {
                Button { review.pause(); asksWhy = true } label: { Text("Needs work").lineLimit(1).minimumScaleFactor(0.7).frame(maxWidth: .infinity) }.buttonStyle(.bordered).disabled(review.snippet == nil)
                Button { review.skip() } label: { Text("Skip").frame(maxWidth: .infinity) }.buttonStyle(.bordered)
                Button { review.say(.proven) } label: { Text("Proven").frame(maxWidth: .infinity) }.buttonStyle(.borderedProminent).disabled(review.snippet == nil)
            }
            .controlSize(.large)
            .disabled(review.isSaving)
        }
        .listRowBackground(Color.clear)
        .listRowInsets(EdgeInsets())
        Section {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 8) { ForEach(LabKnown.Role.allCases.prefix(3), id: \.self, content: role) }
                HStack(spacing: 8) { ForEach(LabKnown.Role.allCases.suffix(2), id: \.self, content: role) }
            }
            .padding(.vertical, 4)
            .disabled(review.isSaving)
        } header: { Text("What it does to the night") } footer: { Text("Only if you like, as on the web.") }
        Section {
            Button("Edit it") { review.pause(); edits = true }.disabled(review.snippet?.edit == nil)
        } footer: { if review.stage == .ready, review.snippet?.edit == nil { Text("A tempo jump can't be edited: the two beats never meet.") } }
    }

    @ViewBuilder private func role(_ r: LabKnown.Role) -> some View {
        if review.known?.role == r { Button(r.name) { review.role(r) }.buttonStyle(.borderedProminent) } else { Button(r.name) { review.role(r) }.buttonStyle(.bordered) }
    }

    @ViewBuilder private var over: some View {
        Section {
            if review.proven > 0 { Text("\(review.proven) proven") }
            if review.needsWork > 0 { Text(review.needsWork == 1 ? "1 needs work" : "\(review.needsWork) need work") }
            if review.left > 0 { Text("\(review.left) left as \(review.left == 1 ? "it was" : "they were")") }
        } header: { Text("That was all") } footer: { if review.proven > 0 { Text("The Lab takes your proven transitions first from now on, and mixes them like this.") } }
        Section { Button("Done") { dismiss() } }
    }
}

/// What is off with a mix. Nothing has to be filled in.
@available(iOS 15.0, *)
private struct WhyView: View {
    let done: (_ why: String, _ leaves: Bool) -> Void
    @State private var picked: String?
    @State private var note = ""
    @Environment(\.dismiss) private var dismiss
    private static let apart = "The songs don't fit"
    private static let all = ["Comes in too early", "Comes in too late", "Wrong place in the new song", "Too long", "Too short", "The bass clashes", "The beats drift", apart]

    var body: some View {
        NavigationView {
            List {
                Section {
                    ForEach(Self.all, id: \.self) { why in
                        Button { picked = picked == why ? nil : why } label: {
                            HStack { Text(why).foregroundColor(.primary); Spacer(); if picked == why { Image(systemName: "checkmark") } }
                        }
                        .accessibilityAddTraits(picked == why ? .isSelected : [])
                    }
                } header: { Text("What is off?") } footer: { Text(picked == Self.apart ? "The Lab won't choose these two after each other any more." : "The pair may come again, mixed by the rules.") }
                Section { TextField("Note, if you like", text: $note) }
            }
            .navigationTitle("Needs work")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        done([picked, note.trimmingCharacters(in: .whitespacesAndNewlines)].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ": "), picked == Self.apart)
                        dismiss()
                    }
                }
            }
        }
        .navigationViewStyle(.stack)
    }
}

/// The mix that is on, to look at and to listen to.
@available(iOS 15.0, *)
struct MixPlayer: View {
    @ObservedObject var review: LabReview

    var body: some View {
        switch review.stage {
        case .loading: HStack { ProgressView(); Text("Loading both songs…").padding(.leading, 6) }
        case let .failed(why):
            Text(why).foregroundColor(.red)
            Button("Try again") { review.again() }
        case .ready:
            if let s = review.snippet {
                GeometryReader { g in
                    MixPicture(picture: s.picture) { s.place / max(1, s.seconds) }
                        .contentShape(Rectangle())
                        .onTapGesture { }
                        .gesture(DragGesture(minimumDistance: 0).onEnded { review.jump(to: max(0, min(1, $0.location.x / max(1, g.size.width)))) })
                }
                .frame(height: 84)
                HStack {
                    Text("8 bars before")
                    Spacer()
                    Text("the mix")
                    Spacer()
                    Text("8 bars after")
                }
                .font(.caption).foregroundColor(.secondary)
                HStack(spacing: 40) {
                    Spacer()
                    Button { review.play(from: 0) } label: { Image(systemName: "backward.end.fill") }.accessibilityLabel("From the start")
                    Button { review.toggle() } label: { Image(systemName: review.isPlaying ? "pause.circle.fill" : "play.circle.fill").font(.system(size: 46)) }.accessibilityLabel(review.isPlaying ? "Pause" : "Play")
                    Button { review.repeats.toggle() } label: { Image(systemName: review.repeats ? "repeat.circle.fill" : "repeat.circle").font(.title2) }.accessibilityLabel(review.repeats ? "Repeats" : "Doesn't repeat")
                    Spacer()
                }
                .buttonStyle(.borderless)
            }
        case .over: EmptyView()
        }
    }
}
