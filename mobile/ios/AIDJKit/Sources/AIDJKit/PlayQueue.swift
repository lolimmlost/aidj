import Foundation

/**
 * The play queue: what played, the song playing, what's next, and every rule about it (#628).
 *
 * One list and a place in it. What stands before that place has played, and Back goes there;
 * what stands after it comes next; on repeat all the list goes round. Playing on never changes
 * the order, so no song is lost or doubled on the way.
 *
 * Every entry has an id of its own: the same song can be in twice, and where it came from
 * belongs to the entry, not to the song.
 *
 * It knows nothing about audio, the network or the screen. What the phone can play and a random
 * generator are passed in, so every rule has a test. The rules the web app has too are checked
 * against the same cases: mobile/ios/fixtures/queue-rules.json (#629).
 */
public struct PlayQueue: Codable, Equatable {
    public enum Repeat: String, Codable, CaseIterable { case off, all, one }

    /// Where an entry came from; nil for the list you played. The names are the web app's
    /// NativeTrackSource, plus `guest` for the jukebox on the local network (later).
    public enum Source: String, Codable, CaseIterable {
        case next, queue, drip, ai, autoplay, radio, guest

        /// The app put it in by itself.
        var isPick: Bool { self == .drip || self == .ai || self == .autoplay }
    }

    public struct Entry: Codable, Equatable, Identifiable {
        /// Its own in this queue and never used again. Not the song's id.
        public let id: Int
        /// Its `starred` can be the shared admin account's: not for the heart.
        public let song: LibrarySong
        public let source: Source?
        /// Who added it, when that wasn't you.
        public let addedBy: String?
    }

    /// Why the song playing is over.
    public enum Why { case ended, skipped, failed }

    /// What the player has to do after a change.
    public enum Move: Equatable {
        /// Another song.
        case play(Entry)
        /// The same song from its start.
        case restart
        /// Nothing: a song that plays goes on, and one that ended was the last.
        case nothing
    }

    /// Back later than this restarts the song (keep in step with src/lib/player/previous.ts).
    public static let restartAfterSec: Double = 3
    public static let undoDepth = 20
    static let picksKept = 300

    /// The songs in the order they play.
    private(set) var list: [Entry] = []
    /// Where the song playing is in `list`.
    private(set) var at = 0
    /// Where a lap of repeat all starts. The songs before it played before a Clear: Back still
    /// finds them, but a cleared queue repeats only what is left in it.
    private(set) var top = 0
    /// Shuffle is on: the list's own order, to go back to.
    private(set) var own: [Entry.ID]?
    public var repeatMode = Repeat.off
    /// Goes up when a new list starts or the queue is cleared. Keep it when you ask for songs:
    /// an answer from before is refused (`addPicks`, `blend`).
    public private(set) var generation = 0
    private var undos: [Edit] = []
    private var redos: [Edit] = []
    private var lastId = 0

    public init() {}

    // MARK: - Reading it

    public var current: Entry? { list.isEmpty ? nil : list[at] }

    public var isShuffled: Bool { own != nil }

    /// What plays after this song. On repeat all that is one lap: what's ahead, then the list
    /// from the top, up to this song. Each row is a real entry, so all of them can be edited.
    public func upNext(limit: Int = .max) -> [Entry] {
        guard !list.isEmpty, limit > 0 else { return [] }
        let ahead = Array(list[(at + 1)...].prefix(limit))
        return repeatMode == .all ? ahead + list[top..<at].prefix(limit - ahead.count) : ahead
    }

    public var upNextCount: Int {
        list.isEmpty ? 0 : list.count - (repeatMode == .all ? top : at) - 1
    }

    /// Where Back goes, nearest first.
    public func before(limit: Int = .max) -> [Entry] {
        guard !list.isEmpty, limit > 0 else { return [] }
        let played = Array(list[..<at].reversed().prefix(limit))
        return backGoesRound ? played + list[(at + 1)...].reversed().prefix(limit - played.count) : played
    }

    /// The mode for the player: repeat all of a single song is that song on repeat (#625).
    public var effectiveRepeat: Repeat { repeatMode == .all && list.count - top == 1 ? .one : repeatMode }

    /// The queue for the server, the other devices and the web page, and the song playing in it.
    public var entries: [Entry] { Array(list[top...]) }
    public var index: Int? { list.isEmpty ? nil : at - top }

    /// While shuffle is on: the list in its own order.
    public var original: [Entry]? {
        guard let own else { return nil }
        let byId = Dictionary(uniqueKeysWithValues: entries.map { ($0.id, $0) })
        return own.compactMap { byId[$0] }
    }

    // MARK: - Moving through it

    /// Play this list from `index`. `original`: it is already shuffled, and these are the song
    /// ids in their own order. Repeat stays as it was.
    @discardableResult
    public mutating func start(_ songs: [LibrarySong], at index: Int = 0, source: Source? = nil,
                               original: [String]? = nil) -> Move {
        guard songs.indices.contains(index) else { return .nothing }
        list = entries(for: songs, source)
        at = index
        top = 0
        own = original.map(ids(inOrder:))
        endHistory()
        return .play(list[at])
    }

    /// The song is over: on to the next one that can play. The songs it passes over (offline, not
    /// on the phone) stay queued behind that one, for when the signal is back. On repeat all the
    /// list goes round in the same order, shuffled or not. Nothing can play: nothing changes.
    /// After `failed`, leave out the songs that failed: broken ones would go round for ever.
    public mutating func next(_ why: Why, isPlayable: (String) -> Bool = { _ in true }) -> Move {
        guard let to = following(why, isPlayable) else { return .nothing }
        if to == at { return .restart }
        if to > at {
            bring(to, to: at + 1)
            at += 1
        } else {
            list.removeFirst(top) // from before a Clear: from here on Back goes round the list
            bring(to - top, to: 0)
            at = 0
            top = 0
        }
        forgetOldPicks()
        return .play(list[at])
    }

    /// What `next` would do, to get the song ready or crossfade into it.
    public func peek(_ why: Why, isPlayable: (String) -> Bool = { _ in true }) -> Move {
        guard let to = following(why, isPlayable) else { return .nothing }
        return to == at ? .restart : .play(list[to])
    }

    /// Back: past its first seconds the song starts over, else the nearest one before it that can
    /// play. The first song starts over too, unless the list goes round (repeat all).
    public mutating func previous(positionSec: Double, isPlayable: (String) -> Bool = { _ in true }) -> Move {
        guard !list.isEmpty else { return .nothing }
        if positionSec.isFinite, positionSec > Self.restartAfterSec { return .restart }
        if let i = list[..<at].lastIndex(where: { isPlayable($0.song.id) }) {
            // Right before this song, so Next comes back here. The ones it passes over stay behind it.
            bring(i, to: at - 1)
            at -= 1
            if i < top { top -= 1 }
            top = min(top, at)
        } else if backGoesRound, let i = list[(at + 1)...].lastIndex(where: { isPlayable($0.song.id) }) {
            bring(i, to: list.count - 1)
            at = list.count - 1
        } else {
            return .restart
        }
        return .play(list[at])
    }

    /// Play this entry now. The songs in between count as played, and keep their place in the list.
    public mutating func jump(to id: Entry.ID) -> Move {
        guard let i = place(of: id) else { return .nothing }
        if i == at { return .restart }
        at = i
        top = min(top, at)
        return .play(list[at])
    }

    /// Where the queue goes when this song is over: a place in `list`, its own to play it again.
    private func following(_ why: Why, _ isPlayable: (String) -> Bool) -> Int? {
        guard !list.isEmpty else { return nil }
        if why == .ended, effectiveRepeat == .one { return at }
        func can(_ i: Int) -> Bool { isPlayable(list[i].song.id) }
        if let i = (at + 1..<list.count).first(where: can) { return i }
        guard repeatMode == .all else { return nil } // the last song: Next leaves it playing (#623)
        return (top..<at).first(where: can) ?? (why == .ended && can(at) ? at : nil)
    }

    private var backGoesRound: Bool { repeatMode == .all && top == 0 }

    private func place(of id: Entry.ID) -> Int? { list.firstIndex { $0.id == id } }

    private mutating func bring(_ from: Int, to: Int) {
        if from != to { list.insert(list.remove(at: from), at: to) }
    }

    /// The AI DJ can keep a queue going for days: of its picks that played, only the last ones stay.
    private mutating func forgetOldPicks() {
        guard repeatMode != .all, at > Self.picksKept else { return }
        let picks = list[..<at].indices.filter { list[$0].source?.isPick == true }
        for i in picks.dropLast(Self.picksKept).reversed() {
            list.remove(at: i)
            at -= 1
            if i < top { top -= 1 }
        }
    }

    private mutating func entries(for songs: [LibrarySong], _ source: Source?, addedBy: String? = nil) -> [Entry] {
        songs.map { song in
            lastId += 1
            return Entry(id: lastId, song: song, source: source, addedBy: addedBy)
        }
    }

    /// The entries of these songs, in this order. A song that is in twice is taken in turn.
    private func ids(inOrder songIds: [String]) -> [Entry.ID] {
        var left = Dictionary(grouping: entries, by: \.song.id).mapValues { $0.map(\.id)[...] }
        return songIds.compactMap { left[$0]?.popFirst() }
    }

    /// A new list: late answers and undo belonged to the old one.
    private mutating func endHistory() {
        generation += 1
        undos = []
        redos = []
    }

    // MARK: - Your edits

    /// Play these next. With nothing playing they start.
    @discardableResult
    public mutating func playNext(_ songs: [LibrarySong]) -> Move { add(songs, .next) }

    /// Add these at the end. `addedBy`: a guest added them. With nothing playing they start.
    @discardableResult
    public mutating func addToEnd(_ songs: [LibrarySong], addedBy: String? = nil) -> Move {
        add(songs, addedBy == nil ? .queue : .guest, addedBy: addedBy)
    }

    private mutating func add(_ songs: [LibrarySong], _ source: Source, addedBy: String? = nil) -> Move {
        guard !songs.isEmpty else { return .nothing }
        guard current != nil else {
            list = entries(for: songs, source, addedBy: addedBy)
            own = nil
            endHistory()
            return .play(list[0])
        }
        let new = entries(for: songs, source, addedBy: addedBy)
        edit("adding \(Self.name(songs))") { $0.list.insert(contentsOf: new, at: source == .next ? $0.at + 1 : $0.list.count) }
        return .nothing
    }

    /// Take these out of Up next, as one edit. The song playing and those that played stay.
    public mutating func remove(_ ids: [Entry.ID]) {
        let gone = upNext().filter { ids.contains($0.id) }
        edit("removing \(Self.name(gone.map(\.song)))") { $0.takeOut(Set(gone.map(\.id))) }
    }

    /// Move an entry of Up next. `place`: where it is in Up next afterwards, 0 = next.
    public mutating func move(_ id: Entry.ID, to place: Int) {
        let rows = upNext()
        guard let from = rows.firstIndex(where: { $0.id == id }), from != place else { return }
        let entry = rows[from]
        edit("moving \(Self.name([entry.song]))", moved: id) { q in
            q.takeOut([id])
            let ahead = q.list.count - q.at - 1
            if place <= ahead || q.repeatMode != .all {
                q.list.insert(entry, at: q.at + 1 + min(max(0, place), ahead))
            } else { // on repeat all Up next goes on from the top of the list
                q.list.insert(entry, at: q.top + min(place - ahead, q.at - q.top))
                q.at += 1
            }
        }
    }

    /// Stop after this song: Up next is empty. Back still finds what played.
    public mutating func clear() {
        generation += 1
        if let edit = cleared() { remember(edit) }
    }

    private mutating func cleared() -> Edit? {
        guard upNextCount > 0 else { return nil }
        let before = self
        list.removeSubrange((at + 1)...)
        top = at
        var edit = way(backTo: before, "clearing Up next", .undoClear)
        // Those of this lap that played too: on repeat all they were up next.
        edit.back = before.entries.filter { $0.id != current?.id }
        return edit
    }

    /// Removes entries of Up next: never the one playing, nor one from before a Clear.
    private mutating func takeOut(_ ids: Set<Entry.ID>) {
        guard !ids.isEmpty else { return }
        at -= list[..<at].filter { ids.contains($0.id) }.count
        list.removeAll { ids.contains($0.id) }
    }

    /// `“Title”`, or how many songs.
    private static func name(_ songs: [LibrarySong]) -> String {
        songs.count == 1 ? "“\(songs[0].title.isEmpty ? "a song" : songs[0].title)”" : "\(songs.count) songs"
    }

    // MARK: - Undo and redo

    /// The way back from one edit (or forward again). It holds only what that edit did itself, so
    /// what has played, was added or was removed since is left as it is.
    struct Edit: Codable, Equatable {
        enum Kind: String, Codable { case edit, clear, undoClear }

        /// What it did, as it reads after "Undid": `removing “Title”`.
        let label: String
        var kind = Kind.edit
        /// Made with shuffle on. The places it knows mean nothing in the other order.
        let shuffled: Bool
        /// Entries to take out, to put back, and one to move back.
        var out: [Entry.ID] = []
        var back: [Entry] = []
        var moved: Entry.ID?
        /// How the list stood: the ids in order, the song playing, and where a lap started. It
        /// tells where `back` and `moved` go.
        var order: [Entry.ID] = []
        var playing: Entry.ID?
        var top: Entry.ID?
    }

    /// What undo / redo would do now, or nil when there is nothing to take back / do again.
    public var undoLabel: String? { label(undos) }
    public var redoLabel: String? { label(redos) }

    /// Take back your last edit to what's ahead. Returns what it was.
    @discardableResult
    public mutating func undo() -> String? { step(from: \.undos, to: \.redos) }

    /// Do it again.
    @discardableResult
    public mutating func redo() -> String? { step(from: \.redos, to: \.undos) }

    private func label(_ edits: [Edit]) -> String? {
        edits.reversed().first { var q = self; return q.apply($0) != nil }?.label
    }

    /// An edit that can't change anything any more (its song has played, or is gone on another
    /// device) is passed over, so undo always does what its label says.
    private mutating func step(from: WritableKeyPath<PlayQueue, [Edit]>, to: WritableKeyPath<PlayQueue, [Edit]>) -> String? {
        for (i, edit) in self[keyPath: from].enumerated().reversed() {
            guard let reverse = apply(edit) else { continue }
            self[keyPath: from].removeSubrange(i...)
            self[keyPath: to].append(reverse)
            return edit.label
        }
        return nil
    }

    private mutating func edit(_ label: String, moved: Entry.ID? = nil, _ change: (inout PlayQueue) -> Void) {
        let before = self
        change(&self)
        if list != before.list { remember(way(backTo: before, label, moved: moved)) }
    }

    private mutating func remember(_ edit: Edit) {
        undos = (undos.filter { $0.shuffled == isShuffled } + [edit]).suffix(Self.undoDepth)
        redos = []
    }

    /// What it takes to get from this queue back to `before`.
    private func way(backTo before: PlayQueue, _ label: String, _ kind: Edit.Kind = .edit, moved: Entry.ID? = nil) -> Edit {
        let had = Set(before.list.map(\.id)), have = Set(list.map(\.id))
        var edit = Edit(label: label, kind: kind, shuffled: isShuffled)
        edit.out = list.map(\.id).filter { !had.contains($0) }
        edit.back = before.list.filter { !have.contains($0.id) }
        edit.moved = moved
        if !edit.back.isEmpty || moved != nil || kind == .undoClear {
            edit.order = before.list.map(\.id)
            edit.playing = before.current?.id
            edit.top = before.list[before.top].id
        }
        return edit
    }

    /// Goes the way of an edit, and returns the way back from there. Nil, and nothing changed,
    /// when there is nothing left for it to do.
    private mutating func apply(_ edit: Edit) -> Edit? {
        guard edit.shuffled == isShuffled, !list.isEmpty else { return nil }
        if edit.kind == .clear { // whatever is ahead now
            guard let back = cleared() else { return nil }
            generation += 1
            return back
        }
        let before = self
        // Only songs still to come: one that has played stays played, and the one playing stays.
        let rows = upNext(), coming = Set(rows.map(\.id))
        let moved = edit.moved.flatMap { coming.contains($0) ? $0 : nil }
        let have = Set(list.map(\.id))
        let back = edit.back.filter { !have.contains($0.id) } + rows.filter { $0.id == moved }
        var gone = coming.intersection(edit.out + [moved].compactMap { $0 })
        // Of the AI DJ's own picks since then, one goes when its song comes back now, and after a
        // Clear all of them go: they only filled the empty queue. Songs you asked for with More
        // like this are an edit of their own, so they went before this one.
        let known = Set(edit.order), returning = Set(back.map(\.song.id))
        gone.formUnion(rows.filter {
            $0.source?.isPick == true && !known.contains($0.id) && (edit.kind == .undoClear || returning.contains($0.song.id))
        }.map(\.id))
        takeOut(gone)
        put(back, as: edit)
        if edit.kind == .undoClear, let first = edit.order.firstIndex(where: { $0 == edit.top }) {
            let lap = Set(edit.order[first...])
            top = min(at, list.firstIndex { lap.contains($0.id) } ?? at)
        }
        guard upNext().map(\.id) != rows.map(\.id) else { // nothing you'd see
            self = before
            return nil
        }
        if edit.kind == .undoClear { generation += 1 } // picks on their way were for the empty queue
        return way(backTo: before, edit.label, edit.kind == .undoClear ? .clear : .edit, moved: moved)
    }

    /// Puts entries back where they stood, those that stood together in one go: where the fewest
    /// songs end up on the wrong side of them. What was ahead stays ahead: if its place has passed
    /// it comes next. Only on repeat all it can wait there for the next lap.
    private mutating func put(_ entries: [Entry], as edit: Edit) {
        var waiting = Dictionary(entries.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var ranks: [Entry.ID: Int] = [:]
        for (rank, id) in edit.order.enumerated() { ranks[id] = rank }
        let playing = edit.playing.flatMap { ranks[$0] } ?? -1
        let here = Set(list.map(\.id))
        var together: [Entry] = []

        /// The best place at or after `lowest` to come behind, and how many songs it has wrong.
        func fit(_ rank: Int, from lowest: Int) -> (place: Int, wrong: Int) {
            var wrong = 0
            for (i, entry) in list.enumerated() {
                if let other = ranks[entry.id], i <= lowest ? other > rank : other < rank { wrong += 1 }
            }
            var best = (place: lowest, wrong: wrong)
            for i in list.indices.dropFirst(lowest + 1) {
                guard let other = ranks[list[i].id] else { continue }
                wrong += other > rank ? 1 : -1
                if wrong < best.wrong { best = (i, wrong) }
            }
            return best
        }
        func putTogether() {
            guard let rank = together.first.flatMap({ ranks[$0.id] }) else { return }
            var best = fit(rank, from: top - 1)
            if rank > playing {
                let ahead = fit(rank, from: at)
                if repeatMode != .all || ahead.wrong <= best.wrong { best = ahead }
            }
            list.insert(contentsOf: together, at: best.place + 1)
            if best.place < at { at += together.count }
            together = []
        }
        for id in edit.order {
            if let entry = waiting.removeValue(forKey: id) {
                together.append(entry)
            } else if here.contains(id) || id == edit.playing {
                putTogether()
            }
        }
        putTogether()
    }
}

// MARK: - Shuffle

extension PlayQueue {
    /// Shuffles what's ahead; what has played stays. Shuffling again keeps the order to go back
    /// to. `recent`: songs heard lately, which come last.
    public mutating func shuffle<R: RandomNumberGenerator>(recent: Set<String> = [], using random: inout R) {
        guard !list.isEmpty else { return }
        if own == nil { own = list.map(\.id) }
        let ahead = Self.shuffled(Array(list[(at + 1)...]), recent: recent, using: &random)
        list.replaceSubrange((at + 1)..., with: ahead)
    }

    /// Shuffle off: what's ahead goes back to the list's own order, on from the song playing and
    /// then the ones before it that haven't played. A song added meanwhile has no place of its
    /// own there: it stays behind the song it followed. On repeat all everything is ahead, so
    /// the whole list goes back.
    public mutating func unshuffle() {
        guard let own, let playing = current?.id else { return }
        self.own = nil
        var places: [Entry.ID: Int] = [:]
        for (i, id) in own.enumerated() { places[id] = i }
        let here = list[...at].reversed().lazy.compactMap { places[$0.id] }.first ?? -1
        let goesRound = repeatMode == .all
        let from = goesRound ? top : at + 1
        var last = goesRound ? -1 : here
        let ordered = list[from...].enumerated().map { offset, entry -> (key: Int, offset: Int, entry: Entry) in
            if let place = places[entry.id] { last = goesRound || place > here ? place : place + own.count }
            return (last, offset, entry)
        }.sorted { ($0.key, $0.offset) < ($1.key, $1.offset) }
        list.replaceSubrange(from..., with: ordered.map(\.entry))
        at = place(of: playing) ?? at
    }

    /// Play this list shuffled. Shuffle off goes back to the order it has here.
    @discardableResult
    public mutating func startShuffled<R: RandomNumberGenerator>(_ songs: [LibrarySong], source: Source? = nil,
                                                                 recent: Set<String> = [], using random: inout R) -> Move {
        guard case .play = start(songs, source: source) else { return .nothing }
        own = list.map(\.id)
        list = Self.shuffled(list, recent: recent, using: &random)
        return .play(list[0])
    }

    /// A shuffle that feels random, the web's (shuffleSongs in shuffle-scoring.ts, #249): an
    /// artist's songs are spread evenly over the list, an album's over the artist's songs.
    static func shuffled<R: RandomNumberGenerator>(_ entries: [Entry], recent: Set<String>, using random: inout R) -> [Entry] {
        let fresh = apart(spread(entries.filter { !recent.contains($0.song.id) }, using: &random))
        let heard = spread(entries.filter { recent.contains($0.song.id) }, using: &random)
        let seam = Array(fresh.suffix(1)) // so its artist isn't the first of the songs heard lately
        return fresh + apart(seam + heard).dropFirst(seam.count)
    }

    /// Biggest artist first: every so many places one of its songs, from a random start and never
    /// quite even. The smaller ones fill the gaps.
    private static func spread<R: RandomNumberGenerator>(_ entries: [Entry], using random: inout R) -> [Entry] {
        let count = entries.count
        var slots = [Entry?](repeating: nil, count: count)
        func free(near goal: Int) -> Int {
            for d in 0..<count {
                if goal - d >= 0, slots[goal - d] == nil { return goal - d }
                if goal + d < count, slots[goal + d] == nil { return goal + d }
            }
            return goal
        }
        let artists = grouped(entries, by: artist).shuffled(using: &random).enumerated()
            .sorted { ($1.element.count, $0.offset) < ($0.element.count, $1.offset) }
        for (_, songs) in artists {
            let gap = Double(count) / Double(songs.count)
            let start = Double.random(in: 0..<gap, using: &random)
            for (i, song) in mixAlbums(songs, using: &random).enumerated() {
                let goal = start + (Double(i) + Double.random(in: -0.1...0.1, using: &random)) * gap
                slots[free(near: min(count - 1, max(0, Int(goal.rounded()))))] = song
            }
        }
        return slots.compactMap { $0 }
    }

    private static func mixAlbums<R: RandomNumberGenerator>(_ songs: [Entry], using random: inout R) -> [Entry] {
        var placed: [(at: Double, song: Entry)] = []
        for album in grouped(songs, by: { $0.song.albumId ?? $0.song.album ?? "\u{0}\($0.id)" }) {
            let start = Double.random(in: 0..<1, using: &random)
            for (i, song) in album.shuffled(using: &random).enumerated() {
                placed.append(((start + Double(i) + Double.random(in: -0.1...0.1, using: &random)) / Double(album.count), song))
            }
        }
        return placed.sorted { $0.at < $1.at }.map(\.song)
    }

    /// Where an artist still comes twice in a row, the second song changes places with the nearest
    /// one further on that leaves no pair behind. A list that is mostly one artist keeps some.
    private static func apart(_ entries: [Entry]) -> [Entry] {
        var out = entries
        var numbers: [String: Int] = [:]
        var who = entries.map { entry -> Int in
            let name = artist(entry)
            let number = numbers[name] ?? numbers.count
            numbers[name] = number
            return number
        }
        for i in out.indices.dropLast() where who[i] == who[i + 1] {
            let twice = who[i]
            let other = (i + 1..<out.count).dropFirst().first { j in
                who[j] != twice && (j + 1 == out.count || who[j + 1] != twice)
                    && (j == i + 2 || (who[j - 1] != twice && who[j] != who[i + 2]))
            }
            guard let j = other else { continue }
            out.swapAt(i + 1, j)
            who.swapAt(i + 1, j)
        }
        return out
    }

    /// Who a song is by, for spreading: "Kai Wachi & LEVEL UP" counts as Kai Wachi. A song with no
    /// artist is on its own.
    private static func artist(_ entry: Entry) -> String {
        var name = entry.song.artist.lowercased().folding(options: .diacriticInsensitive, locale: nil)
        if let rest = name.range(of: #"\s+(feat\.?|ft\.?|featuring|with|x|&|and|vs\.?)\s+|[,;/]"#, options: .regularExpression) {
            name = String(name[..<rest.lowerBound])
        }
        if name.hasPrefix("the ") { name.removeFirst(4) }
        name = name.trimmingCharacters(in: .whitespaces)
        return name.isEmpty ? "\u{0}\(entry.id)" : name
    }

    /// Groups in the order they first come.
    private static func grouped(_ entries: [Entry], by key: (Entry) -> String) -> [[Entry]] {
        var places: [String: Int] = [:]
        var groups: [[Entry]] = []
        for entry in entries {
            let k = key(entry)
            if let i = places[k] {
                groups[i].append(entry)
            } else {
                places[k] = groups.count
                groups.append([entry])
            }
        }
        return groups
    }
}

// MARK: - Songs the app adds

extension PlayQueue {
    /// Songs the AI DJ or Autoplay picked by itself: a drip comes right behind your Play next
    /// songs, the others at the end. `asked` is the `generation` they were asked for under: picks
    /// for a list that is gone, or from before a Clear, are refused. So are songs the queue has.
    /// They aren't an edit of yours, so undo leaves them. Returns how many went in.
    @discardableResult
    public mutating func addPicks(_ songs: [LibrarySong], as source: Source = .ai, asked: Int) -> Int {
        let new = entries(for: fresh(songs, asked: asked), source)
        guard !new.isEmpty else { return 0 }
        let ahead = list[(at + 1)...].map { $0.source?.rawValue }
        list.insert(contentsOf: new, at: source == .drip ? at + 1 + Radio.dripIndex(sources: ahead) : list.count)
        return new.count
    }

    /// More like this: songs you asked for, blended in among the next `spread` songs, as one edit
    /// to undo. The first one comes within three songs, so the tap has an answer you hear
    /// (placeNudgePicks in nudge-placement.ts). Refused like picks are. Returns how many went in.
    @discardableResult
    public mutating func blend<R: RandomNumberGenerator>(_ songs: [LibrarySong], like song: LibrarySong, spread: Int = 10,
                                                         asked: Int, using random: inout R) -> Int {
        let new = entries(for: fresh(songs, asked: asked).shuffled(using: &random), .ai)
        guard !new.isEmpty else { return 0 }
        let window = min(30, max(1, spread))
        edit("adding \(new.count == 1 ? "a song" : "\(new.count) songs") like \(Self.name([song]))") { q in
            for (i, entry) in new.enumerated() {
                let ahead = q.list.count - q.at - 1
                // The window grows with the songs already placed, so they don't push later ones out.
                let room = i == 0 ? min(3, ahead + 1) : min(ahead, window + i) + 1
                q.list.insert(entry, at: q.at + 1 + Int.random(in: 0..<room, using: &random))
            }
        }
        return new.count
    }

    /// The songs an answer brings that the queue doesn't have, each once; none when it comes too late.
    private func fresh(_ songs: [LibrarySong], asked: Int) -> [LibrarySong] {
        guard asked == generation, !list.isEmpty else { return [] }
        var have = Set(list.map(\.song.id))
        return songs.filter { have.insert($0.id).inserted }
    }
}

// MARK: - Another device's queue

extension PlayQueue {
    /// Another device changed the queue, or moved on in it: ours becomes that list, with `index`
    /// playing. A song that is still in it keeps its entry, and with that where it came from and
    /// what undo knows about it. `original`: shuffle is on there, and these are the song ids in
    /// their own order. A list without the song playing here, or with hardly another song we had,
    /// is a new one.
    @discardableResult
    public mutating func follow(_ songs: [LibrarySong], at index: Int, original: [String]? = nil) -> Move {
        let was = current, hadMore = upNextCount > 0, count = list.count - top
        let index = min(max(0, index), max(0, songs.count - 1))
        var found = matches(songs)
        // The song playing is that one, also when it is in twice.
        if let was, songs.indices.contains(index), songs[index].id == was.song.id, found[index]?.id != was.id {
            if let other = found.firstIndex(where: { $0?.id == was.id }) { found.swapAt(index, other) } else { found[index] = was }
        }
        var kept = Set(found.compactMap { $0?.id })
        let same = was.map { kept.contains($0.id) } == true && 2 * kept.count >= min(songs.count, count)
        if !same {
            for i in found.indices where found[i]?.id != was?.id || i != index { found[i] = nil }
            kept = []
            endHistory()
        }
        let gone = Set(entries.map(\.id)).subtracting(kept)
        let theirs = zip(songs, found).map { song, entry in entry ?? entries(for: [song], nil)[0] }
        // Played before a Clear here: the others don't know them, Back still does.
        let older = same ? list[..<top].filter { !kept.contains($0.id) } : []
        list = older + theirs
        top = older.count
        at = top + index
        if list.isEmpty { own = nil } else if original != self.original?.map(\.song.id) { own = original.map(ids(inOrder:)) }
        // Removed there: no undo here brings it back.
        for i in undos.indices { undos[i].back.removeAll { gone.contains($0.id) } }
        for i in redos.indices { redos[i].back.removeAll { gone.contains($0.id) } }
        if same, hadMore, upNextCount == 0 { generation += 1 } // cleared there
        guard let current, current.id != was?.id else { return .nothing }
        return .play(current)
    }

    /// Our entry for each of these songs, nil for one we never had. What is the same at both ends
    /// goes first, so of a song that is in twice the right one is kept; the rest in turn. A song
    /// that was taken out here, and that they still have, is that same entry: undo won't add it twice.
    private func matches(_ songs: [LibrarySong]) -> [Entry?] {
        let mine = entries, both = min(mine.count, songs.count)
        var found = [Entry?](repeating: nil, count: songs.count)
        var head = 0, tail = 0
        while head < both, mine[head].song.id == songs[head].id {
            found[head] = mine[head]
            head += 1
        }
        while tail < both - head, mine[mine.count - 1 - tail].song.id == songs[songs.count - 1 - tail].id {
            found[songs.count - 1 - tail] = mine[mine.count - 1 - tail]
            tail += 1
        }
        var seen = Set(list.map(\.id))
        let takenOut = (undos + redos).flatMap(\.back).filter { seen.insert($0.id).inserted }
        var others = Array(mine[head..<(mine.count - tail)])
        others += list[..<top]
        others += takenOut
        var left = Dictionary(grouping: others, by: \.song.id).mapValues { $0[...] }
        for i in head..<(songs.count - tail) { found[i] = left[songs[i].id]?.popFirst() }
        return found
    }
}

// MARK: - Reading a saved one

extension PlayQueue {
    /// The list as the app's player still holds it itself: its songs, each with where it came from, and
    /// the one playing. `original`: shuffle is on, and these are the song ids in their own order.
    public init(_ songs: [(song: LibrarySong, source: Source?)], at index: Int, original: [String]? = nil, repeatMode: Repeat = .off) {
        self.repeatMode = repeatMode
        guard songs.indices.contains(index) else { return }
        list = songs.enumerated().map { Entry(id: $0.offset + 1, song: $0.element.song, source: $0.element.source, addedBy: nil) }
        lastId = list.count
        at = index
        own = original.map(ids(inOrder:))
    }

    /// A damaged file can still read well: a queue whose numbers don't fit together is refused, so
    /// that one that was read never crashes.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        list = try c.decode([Entry].self, forKey: .list)
        at = try c.decode(Int.self, forKey: .at)
        top = try c.decode(Int.self, forKey: .top)
        own = try c.decodeIfPresent([Entry.ID].self, forKey: .own)
        repeatMode = try c.decode(Repeat.self, forKey: .repeatMode)
        generation = try c.decode(Int.self, forKey: .generation)
        undos = try c.decode([Edit].self, forKey: .undos)
        redos = try c.decode([Edit].self, forKey: .redos)
        lastId = try c.decode(Int.self, forKey: .lastId)
        let ids = list.map(\.id), known = ids + (undos + redos).flatMap { $0.back.map(\.id) }
        let sane = 0...(1 << 50) // far from where adding one would overflow
        guard Set(ids).count == ids.count, sane.contains(lastId), sane.contains(generation),
              known.allSatisfy({ (1...max(1, lastId)).contains($0) }),
              list.isEmpty ? at == 0 && top == 0 && own == nil : list.indices.contains(at) && (0...at).contains(top) else {
            throw DecodingError.dataCorrupted(.init(codingPath: c.codingPath, debugDescription: "the queue doesn't add up"))
        }
    }
}

extension PlayQueue.Entry {
    /// A source this build doesn't know (written by a newer one) is left out, and the song stays.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        song = try c.decode(LibrarySong.self, forKey: .song)
        source = try c.decodeIfPresent(String.self, forKey: .source).flatMap(PlayQueue.Source.init)
        addedBy = try c.decodeIfPresent(String.self, forKey: .addedBy)
    }
}
