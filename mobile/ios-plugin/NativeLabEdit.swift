import SwiftUI
import UIKit

/*
 * Mixes by hand in the DJ Lab: your book of known transitions, the ways a pair can be mixed, the editor with sound, and
 * the next mix while a set plays. What can be changed and how far is in AIDJKit (LabEdit).
 */

// MARK: - The choices

/// The mix as a picture with two handles, and the same in words. Every change stays on whole bars.
@available(iOS 15.0, *)
private struct EditRows: View {
    @Binding var edit: LabEdit
    let picture: LabPicture?
    var place: () -> Double? = { nil }
    /// Where the finger took hold, and what has been done since.
    @State private var hold: (isLine: Bool, from: LabEdit, bar: Double)?

    var body: some View {
        Section {
            if let picture {
                GeometryReader { g in
                    MixPicture(picture: picture, place: place)
                        .overlay {
                            handle(at: picture.swap, y: 38, in: g.size.width)
                            handle(at: picture.begins, y: 82, in: g.size.width)
                        }
                        .contentShape(Rectangle())
                        .highPriorityGesture(DragGesture(minimumDistance: 6).onChanged { drag($0, picture, g.size.width) }.onEnded { _ in hold = nil })
                }
                .frame(height: 88)
            }
            Menu {
                item("After this drop", edit.exit == .section, edit.place(.section) != nil) { $0.go(out: .section) }
                item("On its next drop", edit.exit == .nextDrop, edit.place(.nextDrop) != nil) { $0.go(out: .nextDrop) }
                item("At its end", edit.exit == .end, edit.place(.end) != nil) { $0.go(out: .end) }
            } label: { line("The old song goes out", edit.exit == .section ? "After this drop" : edit.exit == .nextDrop ? "On its next drop" : edit.exit == .end ? "At its end" : "At bar \(edit.bar)") }
            Stepper {
                VStack(alignment: .leading) { Text("Bar \(edit.bar)"); Text("\(LabView.time(edit.time)) in the song").font(.footnote).foregroundColor(.secondary) }
            } onIncrement: { edit.move(by: 1) } onDecrement: { edit.move(by: -1) }
            Menu {
                ForEach(LabEdit.cuts, id: \.self) { c in item(c.name, edit.plan.bass == .swap && edit.cut == c) { $0.set(c) } }
                item("The bass fades over instead", edit.plan.bass == .sweep) { $0.set(.sweep) }
            } label: { line("Before the drop", edit.plan.bass == .sweep ? "The bass fades over" : edit.cut.name) }
            Menu {
                item("On its first drop", edit.entry == .firstDrop, edit.place(.firstDrop) != nil) { $0.come(in: .firstDrop) }
                item("On its main drop", edit.entry == .mainDrop, edit.place(.mainDrop) != nil) { $0.come(in: .mainDrop) }
                item("From its start", edit.entry == .intro) { $0.come(in: .intro) }
            } label: { line("The new song comes in", edit.entry == .firstDrop ? "On its first drop" : edit.entry == .mainDrop ? "On its main drop" : edit.entry == .intro ? "From its start" : "Its own way") }
            Menu {
                ForEach(LabEdit.lengths, id: \.self) { n in item("\(n) bars", edit.plan.N == n, edit.canLast(n)) { $0.last(n) } }
            } label: { line("Both play", "\(edit.plan.N) bars") }
        } footer: { Text("Shaded: the bass is out. The line: it changes over. The bar below: both play. Drag the line, or the beginning of the bar.") }
    }

    private func line(_ title: String, _ value: String) -> some View {
        HStack {
            Text(title).foregroundColor(.primary)
            Spacer()
            Text(value).multilineTextAlignment(.trailing)
            Image(systemName: "chevron.up.chevron.down").font(.footnote)
        }
    }

    private func item(_ title: String, _ isOn: Bool, _ canBe: Bool = true, _ change: @escaping (inout LabEdit) -> Bool) -> some View {
        Button { var e = edit; if change(&e) { edit = e } } label: { if isOn { Label(title, systemImage: "checkmark") } else { Text(title) } }.disabled(!canBe)
    }

    private func handle(at x: Double, y: CGFloat, in width: CGFloat) -> some View {
        Circle().fill(Color(.systemBackground)).overlay(Circle().stroke(Color.accentColor, lineWidth: 2.5)).frame(width: 18, height: 18).position(x: width * x, y: y).accessibilityHidden(true)
    }

    private func drag(_ g: DragGesture.Value, _ picture: LabPicture, _ width: CGFloat) {
        if hold == nil { hold = (abs(g.startLocation.x - width * picture.swap) <= abs(g.startLocation.x - width * picture.begins), edit, picture.bar) }
        guard let hold else { return }
        let bars = Int((Double(g.translation.width / width) / max(0.001, hold.bar)).rounded())
        var e = hold.from
        if hold.isLine { guard bars == 0 || e.move(by: bars) else { return } } else {
            // The nearest length there is.
            let wants = hold.from.plan.N - bars
            guard let n = LabEdit.lengths.filter(hold.from.canLast).min(by: { abs($0 - wants) < abs($1 - wants) }), n == e.plan.N || e.last(n) else { return }
        }
        if e.plan != edit.plan { edit = e }
    }
}

// MARK: - The editor

/// Two ways to mix the same two songs, one of them being made, and the ear goes from one to the other.
@available(iOS 15.0, *)
@MainActor
final class LabEditor: ObservableObject {
    let mix: LabSavedSet.Mix, was: LabSnippet
    @Published var edit: LabEdit { didSet { if edit.plan != oldValue.plan { change() } } }
    /// The one that is heard: yours, or as it was.
    @Published var hearsMine = true { didSet { if hearsMine != oldValue { swap(oldValue ? mine : was) } } }
    @Published private(set) var mine: LabSnippet
    @Published private(set) var isPlaying = false
    @Published private(set) var isSaving = false
    @Published var problem: String?
    let model: LabModel
    private var job: Task<Void, Never>?

    init?(model: LabModel, mix: LabSavedSet.Mix, was: LabSnippet) {
        guard let edit = was.edit else { return nil }
        (self.model, self.mix, self.was, mine, self.edit) = (model, mix, was, was, edit)
    }

    var heard: LabSnippet { hearsMine ? mine : was }

    private func change() {
        job?.cancel()
        let plan = edit.plan
        job = Task { [weak self] in
            // A finger that drags makes many of them.
            try? await Task.sleep(nanoseconds: 180_000_000)
            guard !Task.isCancelled, let self else { return }
            let new = plan == self.edit.original ? self.was : await self.was.with(plan)
            guard !Task.isCancelled else { return }
            let old = self.heard
            self.mine = new
            self.hearsMine = true
            // From shortly before the change is heard.
            if self.isPlaying { self.play(max(0, new.picture.begins * new.seconds - 4), instead: old) }
        }
    }

    private func swap(_ old: LabSnippet) {
        guard isPlaying, old !== heard else { return }
        play(old.place, instead: old)
    }

    func play(_ place: Double? = nil, instead old: LabSnippet? = nil) {
        model.begin("a mix") {
            heard.play(from: place, instead: old === heard ? nil : old)
            isPlaying = true
        }
    }
    func pause() {
        guard isPlaying else { return }
        heard.pause()
        isPlaying = false
        model.rests()
    }
    func toggle() { if isPlaying { pause() } else { play() } }
    func tick() { heard.tick() }

    func save(_ isProven: Bool, _ done: @escaping (LabPlan) -> Void) {
        isSaving = true
        problem = nil
        let plan = edit.plan // not the one that is heard: a change takes a moment to get there
        Task {
            defer { isSaving = false }
            do {
                try await model.choose(plan, mix, status: isProven ? .proven : nil)
                model.made(plan, mix)
                pause()
                done(plan)
            } catch { problem = "Your version isn't saved: \(error.localizedDescription)" }
        }
    }
}

@available(iOS 15.0, *)
struct EditView: View {
    @ObservedObject var model: LabModel
    let done: (LabPlan, Bool) -> Void
    @StateObject private var holder: Holder
    @Environment(\.dismiss) private var dismiss

    /// The editor only exists for a mix that can be edited.
    @MainActor final class Holder: ObservableObject { let editor: LabEditor?; init(_ e: LabEditor?) { editor = e } }

    init(model: LabModel, mix: LabSavedSet.Mix, was: LabSnippet, done: @escaping (LabPlan, Bool) -> Void) {
        (self.model, self.done) = (model, done)
        _holder = StateObject(wrappedValue: Holder(LabEditor(model: model, mix: mix, was: was)))
    }

    var body: some View {
        NavigationView { if let e = holder.editor { EditPage(editor: e) { done($0, $1); dismiss() } cancel: { dismiss() } } }
            .navigationViewStyle(.stack)
    }
}

@available(iOS 15.0, *)
private struct EditPage: View {
    @ObservedObject var editor: LabEditor
    let saved: (LabPlan, Bool) -> Void, cancel: () -> Void
    @State private var isProven = true

    var body: some View {
        List {
            if let problem = editor.problem { Section { Text(problem).foregroundColor(.red) } }
            Section {
                Text("\(editor.mix.from.title) → \(editor.mix.to.title)").font(.headline)
                Picker("Which one plays", selection: $editor.hearsMine) { Text("As it was").tag(false); Text("Yours").tag(true) }.pickerStyle(.segmented).disabled(!editor.edit.isChanged)
                HStack(spacing: 40) {
                    Spacer()
                    Button { editor.play(0) } label: { Image(systemName: "backward.end.fill") }.accessibilityLabel("From the start")
                    Button { editor.toggle() } label: { Image(systemName: editor.isPlaying ? "pause.circle.fill" : "play.circle.fill").font(.system(size: 46)) }.accessibilityLabel(editor.isPlaying ? "Pause" : "Play")
                    Spacer()
                }
                .buttonStyle(.borderless)
            }
            EditRows(edit: $editor.edit, picture: editor.heard.picture) { [editor] in editor.heard.place / max(1, editor.heard.seconds) }
            Section {
                Button("Back to how it was") { editor.edit.reset() }.disabled(!editor.edit.isChanged)
                Toggle("Saving marks the pair as proven", isOn: $isProven)
            } footer: { Text("Your version is for whenever \(editor.mix.from.title) goes into \(editor.mix.to.title). The set it comes from stays as it was.") }
        }
        .listStyle(.insetGrouped)
        .navigationTitle("Edit")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: cancel) }
            ToolbarItem(placement: .confirmationAction) { Button("Save") { editor.save(isProven) { saved($0, isProven) } }.disabled(editor.isSaving) }
        }
        .onAppear { editor.model.editor = editor; editor.play(0) }
        .onDisappear { editor.pause(); if editor.model.editor === editor { editor.model.editor = nil } }
    }
}

// MARK: - The next mix, live

@available(iOS 15.0, *)
struct ChangeNextView: View {
    @ObservedObject var model: LabModel
    @Binding var isOpen: Bool
    @State private var edit: LabEdit?
    @State private var song = ""
    @State private var stays = false
    /// What already counted for the whole set.
    @State private var before: LabRecipe?
    /// The rules are being asked.
    @State private var waits = false
    private var lab: LabSet { model.lab }

    var body: some View {
        NavigationView {
            List {
                if edit != nil, let next = lab.next, next.song.id == song, next.stage == .locked || next.stage == .loading {
                    Section { Text("\(lab.now?.song.title ?? "") → \(next.song.title)").font(.headline); Text("In \(LabView.time(lab.untilNext ?? 0))").font(.footnote.monospacedDigit()).foregroundColor(.secondary) }
                    EditRows(edit: Binding(get: { edit! }, set: { edit = $0; lab.change($0.plan, rest: rest($0, stays)) }), picture: next.picture)
                    Section {
                        Toggle("Keep it for the rest of the set", isOn: Binding(get: { stays }, set: { stays = $0; if let e = edit { lab.wishes = rest(e, $0) } }))
                        Button("Let the rules decide") { (stays, before, waits) = (false, nil, true); edit?.reset(); lab.change(nil) }
                    } footer: { Text("Otherwise it counts for this one mix. Pairs with a version of their own keep it.") }
                    ForEach(next.notes, id: \.self) { Text($0).font(.footnote).foregroundColor(.secondary) }
                } else {
                    Text("This mix has begun. The next one can be changed once it is loaded.").foregroundColor(.secondary)
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Next mix")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { isOpen = false } } }
        }
        .navigationViewStyle(.stack)
        .onAppear(perform: look)
        .onChange(of: isAnother) { if $0 { look() } }
        .onChange(of: lab.next?.picture) { if waits, $0 != nil { waits = false; look() } }
        .onChange(of: lab.status == .idle) { if $0 { isOpen = false } }
    }

    private var isAnother: Bool { lab.next?.stage == .locked && lab.next?.song.id != song }
    private func look() { (edit, song, stays, before) = (lab.edit, lab.next?.song.id ?? "", lab.wishes != nil, lab.wishes) }
    private func rest(_ e: LabEdit, _ stays: Bool) -> LabRecipe? { stays ? e.wishes.over(before) : nil }
}

// MARK: - Known transitions

@available(iOS 15.0, *)
struct KnownView: View {
    @ObservedObject var model: LabModel
    @State private var status = LabKnown.Status.proven
    @State private var query = ""
    /// The pair whose page is open. It stays in the list whatever you say about it there: without its row the page would close.
    @State private var open: String?

    private var shown: [LabKnown] {
        let q = query.trimmingCharacters(in: .whitespaces).lowercased()
        let all = model.lab.book.all.filter { k in k.id == open || k.status == status && (q.isEmpty || [k.from.title, k.from.artist, k.to.title, k.to.artist].contains { $0.lowercased().contains(q) }) }
        guard status == .lab else { return all }
        // The ones you liked first.
        return all.filter { model.lab.thumb(from: $0.from, to: $0.to) == true } + all.filter { model.lab.thumb(from: $0.from, to: $0.to) != true }
    }

    var body: some View {
        List {
            Picker("Which ones", selection: $status) { Text("To review").tag(LabKnown.Status.lab); Text("Proven").tag(LabKnown.Status.proven); Text("Needs work").tag(LabKnown.Status.needsWork); Text("Ideas").tag(LabKnown.Status.idea) }
                .pickerStyle(.segmented).listRowBackground(Color.clear).listRowInsets(EdgeInsets())
            Section(shown.count == 1 ? "1 pair" : "\(shown.count) pairs") {
                if shown.isEmpty { Text(query.isEmpty ? "None yet." : "No matches.").foregroundColor(.secondary) }
                ForEach(shown) { k in
                    NavigationLink(tag: k.id, selection: $open) { PairView(model: model, pair: k) } label: {
                        VStack(alignment: .leading) {
                            Text("\(k.from.title) into \(k.to.title)").lineLimit(2)
                            Text(words(k)).font(.footnote).foregroundColor(.secondary)
                        }
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Songs, artists")
        .navigationTitle("Known transitions")
        .navigationBarTitleDisplayMode(.inline)
        .task { await model.loadBook(fresh: true) }
    }

    private func words(_ k: LabKnown) -> String {
        [(k.preferred ?? k.techniques.first)?.summary, model.lab.thumb(from: k.from, to: k.to) == true ? "you liked it" : nil, k.role?.name.lowercased(), k.plays == 0 ? nil : k.plays == 1 ? "played once" : "played \(k.plays) times"]
            .compactMap { $0 }.joined(separator: " · ")
    }
}

/// One pair: every way it can be mixed, to compare, and the one the Lab plays.
@available(iOS 15.0, *)
struct PairView: View {
    @ObservedObject var model: LabModel
    let pair: LabKnown
    @StateObject private var review: LabReview
    @State private var isSaving = false
    @State private var problem: String?
    @State private var edits = false

    /// The same list as long as the page is open, but for a version made here: the sounds go by its order.
    @State private var ways: [LabKnown.Way]

    init(model: LabModel, pair: LabKnown) {
        let ways = Self.ways(model, pair)
        (self.model, self.pair, _ways) = (model, pair, State(initialValue: ways))
        _review = StateObject(wrappedValue: LabReview(model: model, mixes: ways.map { pair.mix($0.take) }, isList: true))
    }

    private static func ways(_ model: LabModel, _ k: LabKnown) -> [LabKnown.Way] { k.ways(chosen: model.own(k), byHand: model.byHand[k.fromSongId + ">" + k.toSongId]) }
    private func name(_ w: LabKnown.Way) -> String { w.kind == .byHand ? "Your version" : w.kind == .played ? "As you played it" : "By the rules" }
    private func detail(_ w: LabKnown.Way) -> String { w.take.map { t in t.summary + (t.count.map { $0 == 1 ? " · once" : " · \($0) times" } ?? "") } ?? "worked out anew" }

    private var now: LabKnown { model.lab.book[pair.fromSongId, pair.toSongId] ?? pair }

    var body: some View {
        let own = model.own(now), chosen = LabKnown.chosen(own, of: ways)
        List {
            if let problem = problem ?? review.problem { Section { Text(problem).foregroundColor(.red) } }
            Section { MixPlayer(review: review) } header: { Text([now.plays > 0 ? "\(now.plays)× in your sets" : nil, now.setBpm.map { "\(LabView.bpm($0)) BPM" }].compactMap { $0 }.joined(separator: " · ")) }
            Section {
                ForEach(ways) { w in
                    let isChosen = w.id == chosen
                    HStack {
                        Button { choose(w) } label: {
                            HStack {
                                Image(systemName: "checkmark").opacity(isChosen ? 1 : 0)
                                VStack(alignment: .leading) { Text(name(w)).foregroundColor(.primary); Text(detail(w)).font(.footnote).foregroundColor(.secondary) }
                                Spacer()
                            }
                            .contentShape(Rectangle())
                        }
                        .accessibilityAddTraits(isChosen ? .isSelected : [])
                        Button { if review.at == w.id, review.stage == .ready { review.toggle() } else { review.go(to: w.id) } } label: {
                            if review.at == w.id, review.stage == .loading { ProgressView() } else { Image(systemName: review.at == w.id && review.isPlaying ? "pause.fill" : "play.fill").frame(minWidth: 32, minHeight: 32) }
                        }
                        .accessibilityLabel("Hear \(name(w).lowercased()), \(detail(w))")
                    }
                    .buttonStyle(.borderless)
                }
            } header: { Text("Which one the Lab plays") } footer: { Text("Play them to compare. Tap a row, and from then on the Lab plays that one.") }
            .disabled(isSaving)
            Section {
                Button("Edit it") { review.pause(); edits = true }.disabled(review.snippet?.edit == nil)
            }
            Section {
                Picker("Your word on it", selection: Binding(get: { now.status }, set: { s in save { try await model.say(s, now.mix(own)) } })) {
                    if now.status == .lab { Text("Not yet").tag(LabKnown.Status.lab) }
                    if now.status == .idea { Text("Idea").tag(LabKnown.Status.idea) }
                    Text("Proven").tag(LabKnown.Status.proven)
                    Text("Needs work").tag(LabKnown.Status.needsWork)
                }
                .pickerStyle(.segmented)
                Picker("What it does to the night", selection: Binding(get: { now.role }, set: { r in save { try await model.role(r, now.mix(own)) } })) {
                    Text("-").tag(LabKnown.Role?.none)
                    ForEach(LabKnown.Role.allCases, id: \.self) { Text($0.name).tag(LabKnown.Role?.some($0)) }
                }
                .pickerStyle(.menu)
                if let note = now.note, !note.isEmpty { Text(note).font(.footnote).foregroundColor(.secondary) }
            }
            .disabled(isSaving)
        }
        .listStyle(.insetGrouped)
        .navigationTitle("\(pair.from.title) into \(pair.to.title)")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { if model.lab.status == .idle { review.open() } }
        .onDisappear { if !edits { review.close() } }
        .sheet(isPresented: $edits) {
            if let m = review.mix, let s = review.snippet { EditView(model: model, mix: m, was: s) { _, _ in
                ways = Self.ways(model, now)
                review.put(ways.map { pair.mix($0.take) })
            } }
        }
    }

    private func choose(_ w: LabKnown.Way) {
        // To the bar, if it has been heard; else as far as it is known.
        let mix = pair.mix(w.take), heard = review.at == w.id ? review.snippet?.plan : nil
        save {
            guard let take = w.take else { return try await model.choose(nil, mix) }
            if let plan = take.exact ?? heard.flatMap({ take.isOf($0) ? $0 : nil }) { try await model.choose(plan, mix) } else { try await model.choose(take, mix) }
        }
    }

    private func save(_ what: @escaping () async throws -> Void) {
        isSaving = true
        Task {
            defer { isSaving = false }
            do { try await what(); problem = nil } catch { problem = "That isn't saved: \(error.localizedDescription)" }
        }
    }
}
