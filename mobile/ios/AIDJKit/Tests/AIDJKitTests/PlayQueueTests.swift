import XCTest
@testable import AIDJKit

/// Queues are written as they stand: "ab[c]de" has played a and b, plays c, and d is next.
/// "ab/[c]" was cleared while c played: Back still finds a and b, a lap starts at c.
private func song(_ id: Character) -> LibrarySong {
    LibrarySong(id: String(id), title: id.uppercased(), artist: "artist \(id)")
}

private func songs(_ ids: String) -> [LibrarySong] { ids.map(song) }

private func queue(_ text: String, _ mode: PlayQueue.Repeat = .off) -> PlayQueue {
    var q = PlayQueue()
    q.repeatMode = mode
    let at = text.firstIndex(of: "[").map { text.distance(from: text.startIndex, to: $0) } ?? 0
    q.start(songs(text.filter { $0.isLetter }), at: at)
    return q
}

private extension PlayQueue {
    var text: String {
        var out = ""
        for (i, entry) in list.enumerated() {
            if i == top, top > 0 { out += "/" }
            out += i == at ? "[\(entry.song.id)]" : entry.song.id
        }
        return out
    }
    var rows: String { upNext().map(\.song.id).joined() }
    var sources: [String?] { list.map { $0.source?.rawValue } }

    /// The entry of a song, the first one still to come when it is in twice.
    func id(_ letter: Character) -> Entry.ID {
        (upNext().first { $0.song.id == String(letter) } ?? list.first { $0.song.id == String(letter) })?.id ?? -1
    }
    mutating func remove(_ letters: String) { remove(letters.map { id($0) }) }
    mutating func move(_ letter: Character, to place: Int) { move(id(letter), to: place) }
    /// Songs play to their end.
    mutating func play(_ count: Int = 1) { for _ in 0..<count { _ = next(.ended) } }
    mutating func ai(_ letters: String, _ source: Source = .ai) { addPicks(songs(letters), as: source, asked: generation) }
    /// Another device made the queue this.
    mutating func elsewhere(_ text: String) {
        let at = text.distance(from: text.startIndex, to: text.firstIndex(of: "[")!)
        follow(songs(text.filter { $0.isLetter }), at: at, original: original?.map(\.song.id))
    }
}

/// The same numbers every run.
private struct Dice: RandomNumberGenerator {
    var state: UInt64
    init(_ seed: UInt64) { state = seed }
    mutating func next() -> UInt64 { // SplitMix64
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}

final class PlayQueueTests: XCTestCase {
    // MARK: A list

    func testStartsAListAtASong() {
        var q = PlayQueue()
        XCTAssertNil(q.current)
        XCTAssertEqual(q.rows, "")
        let move = q.start(songs("abcd"), at: 2, source: .radio)
        XCTAssertEqual(q.text, "ab[c]d")
        XCTAssertEqual(move, .play(q.current!))
        XCTAssertEqual(q.sources, ["radio", "radio", "radio", "radio"])
        XCTAssertEqual(Set(q.list.map(\.id)).count, 4)
        XCTAssertEqual(q.before().map(\.song.id), ["b", "a"])

        let ids = Set(q.list.map(\.id)), asked = q.generation
        q.repeatMode = .all
        q.start(songs("abc"))
        XCTAssertEqual(q.text, "[a]bc")
        XCTAssertEqual(q.sources, [nil, nil, nil]) // it isn't a radio because a was in one (bug 4)
        XCTAssertTrue(ids.isDisjoint(with: q.list.map(\.id)))
        XCTAssertGreaterThan(q.generation, asked)
        XCTAssertEqual(q.repeatMode, .all) // the list is new, the button isn't

        let same = q
        XCTAssertEqual(q.start([]), .nothing)
        XCTAssertEqual(q.start(songs("xy"), at: 2), .nothing)
        XCTAssertEqual(q, same)
    }

    func testTheSameSongTwiceIsTwoEntries() {
        var q = queue("[a]bab")
        q.addToEnd(songs("a"))
        XCTAssertEqual(Set(q.list.map(\.id)).count, 5)
        q.play(2)
        XCTAssertEqual(q.text, "ab[a]ba")
        q.remove([q.list[4].id])
        XCTAssertEqual(q.text, "ab[a]b")
    }

    // MARK: Next

    func testNextGoesDownTheList() {
        for why in [PlayQueue.Why.ended, .skipped, .failed] {
            var q = queue("a[b]cd")
            XCTAssertEqual(q.next(why), .play(q.list[2]))
            XCTAssertEqual(q.text, "ab[c]d")
        }
    }

    /// #623: a skip on the last song used to stop the music and jump to the first one.
    func testNextOnTheLastSongDoesNothing() {
        for mode in [PlayQueue.Repeat.off, .one] {
            var q = queue("ab[c]", mode)
            let same = q
            XCTAssertEqual(q.next(.skipped), .nothing)
            XCTAssertEqual(q.next(.failed), .nothing)
            XCTAssertEqual(q, same)
        }
        var q = queue("ab[c]")
        XCTAssertEqual(q.next(.ended), .nothing)
        XCTAssertEqual(q.text, "ab[c]")
        q.ai("x") // the AI DJ's songs come late: they play next
        XCTAssertEqual(q.next(.ended), .play(q.list[3]))
        var none = PlayQueue()
        XCTAssertEqual(none.next(.ended), .nothing)
    }

    func testRepeatOne() {
        var q = queue("a[b]c", .one)
        XCTAssertEqual(q.next(.ended), .restart)
        XCTAssertEqual(q.text, "a[b]c")
        XCTAssertEqual(q.next(.skipped), .play(q.list[2])) // the button goes on
        q = queue("a[b]c", .one)
        XCTAssertEqual(q.next(.failed), .play(q.list[2])) // it can't be played, so not again
        XCTAssertEqual(queue("a[b]c", .one).rows, "c")
    }

    func testRepeatAllGoesRound() {
        var q = queue("ab[c]", .all)
        XCTAssertEqual(q.rows, "ab")
        XCTAssertEqual(q.next(.ended), .play(q.list[0]))
        XCTAssertEqual(q.text, "[a]bc")
        q = queue("ab[c]", .all)
        _ = q.next(.skipped)
        XCTAssertEqual(q.text, "[a]bc")
    }

    /// #625: a locked phone stopped at the end of a one-song list on repeat all.
    func testRepeatAllOfOneSongIsRepeatOne() {
        var q = queue("[a]", .all)
        XCTAssertEqual(q.effectiveRepeat, .one)
        XCTAssertEqual(q.next(.ended), .restart)
        XCTAssertEqual(q.next(.skipped), .nothing)
        XCTAssertEqual(q.next(.failed), .nothing) // not for ever
        XCTAssertEqual(q.previous(positionSec: 0), .restart)
        q.addToEnd(songs("b"))
        XCTAssertEqual(q.effectiveRepeat, .all)

        // The way it came up: a queue cleared down to the song playing.
        q = queue("ab[c]de")
        q.clear()
        q.repeatMode = .all
        XCTAssertEqual(q.effectiveRepeat, .one)
        XCTAssertEqual(q.rows, "")
        XCTAssertEqual(q.next(.ended), .restart)
    }

    func testPeekSaysWhatNextWillDo() {
        for (text, mode) in [("a[b]c", PlayQueue.Repeat.off), ("ab[c]", .off), ("ab[c]", .all), ("a[b]", .one)] {
            for why in [PlayQueue.Why.ended, .skipped, .failed] {
                var q = queue(text, mode)
                let same = q, said = q.peek(why)
                XCTAssertEqual(q, same)
                XCTAssertEqual(q.next(why), said)
            }
        }
    }

    // MARK: Back and jump

    func testBackRestartsTheSongPastItsFirstSeconds() {
        var q = queue("a[b]c")
        XCTAssertEqual(q.previous(positionSec: 3.1), .restart)
        XCTAssertEqual(q.text, "a[b]c")
        XCTAssertEqual(q.previous(positionSec: 3), .play(q.list[0]))
        XCTAssertEqual(q.text, "[a]bc")
        XCTAssertEqual(q.previous(positionSec: 0), .restart) // nothing before it
        q = queue("a[b]c")
        XCTAssertEqual(q.previous(positionSec: .nan), .play(q.list[0])) // the player doesn't know yet
        var none = PlayQueue()
        XCTAssertEqual(none.previous(positionSec: 0), .nothing)
    }

    func testBackOnTheFirstSongGoesRoundOnRepeatAllOnly() {
        for mode in [PlayQueue.Repeat.off, .one] {
            var q = queue("[a]bc", mode)
            XCTAssertEqual(q.previous(positionSec: 0), .restart)
        }
        var q = queue("[a]bc", .all)
        XCTAssertEqual(q.previous(positionSec: 0), .play(q.list[2]))
        XCTAssertEqual(q.text, "ab[c]")
        XCTAssertEqual(queue("[a]bcd", .all).before().map(\.song.id), ["d", "c", "b"])
    }

    func testBackPassesOverSongsThePhoneCantOpen() {
        var q = queue("abx[c]d")
        XCTAssertEqual(q.previous(positionSec: 0) { $0 != "x" }, .play(q.list.first { $0.song.id == "b" }!))
        XCTAssertEqual(q.text, "ax[b]cd") // it stays behind, and Next goes back to c without it
        XCTAssertEqual(q.next(.skipped), .play(q.list[3]))
        q = queue("xy[c]d")
        XCTAssertEqual(q.previous(positionSec: 0) { $0 != "x" && $0 != "y" }, .restart)
        XCTAssertEqual(q.text, "xy[c]d")
        q = queue("[a]bcx", .all)
        XCTAssertEqual(q.previous(positionSec: 0) { $0 != "x" }, .play(q.list.first { $0.song.id == "c" }!))
        XCTAssertEqual(q.text, "abx[c]")
        XCTAssertEqual(q.rows, "abx")
    }

    func testJump() {
        var q = queue("a[b]cde")
        XCTAssertEqual(q.jump(to: q.id("d")), .play(q.list[3]))
        XCTAssertEqual(q.text, "abc[d]e")
        XCTAssertEqual(q.jump(to: q.id("d")), .restart)
        XCTAssertEqual(q.jump(to: -1), .nothing)
        q.repeatMode = .all // a row of the next lap is as good as any (bug 9)
        XCTAssertEqual(q.rows, "eabc")
        XCTAssertEqual(q.jump(to: q.id("b")), .play(q.list[1]))
        XCTAssertEqual(q.rows, "cdea")
    }

    // MARK: Edits

    func testPlayNextAndAddToEnd() {
        var q = queue("a[b]c")
        XCTAssertEqual(q.playNext(songs("x")), .nothing)
        q.playNext(songs("yz"))
        q.addToEnd(songs("v"))
        q.addToEnd(songs("w"), addedBy: "Ana")
        XCTAssertEqual(q.text, "a[b]yzxcvw")
        XCTAssertEqual(q.sources, [nil, nil, "next", "next", "next", nil, "queue", "guest"])
        XCTAssertEqual(q.list.last?.addedBy, "Ana")
        let same = q
        q.playNext([])
        XCTAssertEqual(q, same)
    }

    func testAddingToAnEmptyQueueStartsIt() {
        var q = PlayQueue()
        XCTAssertEqual(q.addToEnd(songs("ab")), .play(q.list[0]))
        XCTAssertEqual(q.text, "[a]b")
        XCTAssertEqual(q.sources, ["queue", "queue"])
        XCTAssertNil(q.undoLabel)
        q = PlayQueue()
        XCTAssertEqual(q.playNext(songs("a")), .play(q.list[0]))
        XCTAssertEqual(q.generation, 1)
    }

    func testRemoveAndMove() {
        var q = queue("a[b]cdef")
        q.remove("d")
        XCTAssertEqual(q.text, "a[b]cef")
        q.remove("ab") // not up next: one played, one is playing
        XCTAssertEqual(q.text, "a[b]cef")
        q.move("f", to: 0)
        XCTAssertEqual(q.text, "a[b]fce")
        q.move("f", to: 2)
        XCTAssertEqual(q.text, "a[b]cef")
        q.move("c", to: 99)
        XCTAssertEqual(q.text, "a[b]efc")
        q.move("c", to: -1)
        XCTAssertEqual(q.text, "a[b]cef")
        q.remove("cf")
        XCTAssertEqual(q.text, "a[b]e")
        XCTAssertEqual(q.undoLabel, "removing 2 songs")
    }

    func testClearKeepsWhatPlayedForBack() {
        var q = queue("ab[c]de")
        let asked = q.generation
        q.clear()
        XCTAssertEqual(q.text, "ab/[c]")
        XCTAssertEqual(q.generation, asked + 1)
        XCTAssertEqual(q.entries.map(\.song.id), ["c"]) // what the other devices get
        XCTAssertEqual(q.index, 0)
        XCTAssertEqual(q.previous(positionSec: 0), .play(q.list[1]))
        XCTAssertEqual(q.text, "a/[b]c")
        q.repeatMode = .all
        XCTAssertEqual(q.rows, "c") // a isn't in it any more
        q.play(2)
        XCTAssertEqual(q.text, "[b]c")
    }

    // MARK: Repeat all, one lap (bug 9)

    func testRepeatAllShowsOneLapAndEveryRowCanBeEdited() {
        var q = queue("ab[c]de", .all)
        XCTAssertEqual(q.rows, "deab")
        XCTAssertEqual(q.upNextCount, 4)
        XCTAssertEqual(queue("[a]bc", .all).upNextCount, 2) // it said 50
        XCTAssertEqual(queue("[a]bc").upNextCount, 2)
        XCTAssertEqual(queue("ab[c]").upNextCount, 0)
        XCTAssertEqual(PlayQueue().upNextCount, 0)
        XCTAssertEqual(q.upNext(limit: 3).map(\.song.id), ["d", "e", "a"])
        XCTAssertEqual(q.upNext(limit: 1).map(\.song.id), ["d"])
        XCTAssertEqual(q.before(limit: 3).map(\.song.id), ["b", "a", "e"])

        q.remove("a")
        XCTAssertEqual(q.text, "b[c]de")
        XCTAssertEqual(q.undo(), "removing “A”")
        XCTAssertEqual(q.text, "ab[c]de")
        q.move("b", to: 0)
        XCTAssertEqual(q.rows, "bdea")
        q.undo()
        XCTAssertEqual(q.text, "ab[c]de")
        q.move("d", to: 3)
        XCTAssertEqual(q.rows, "eabd")
        XCTAssertEqual(q.undo(), "moving “D”")
        XCTAssertEqual(q.text, "ab[c]de")
        q.move("a", to: 2) // to the place it has
        XCTAssertNil(q.undoLabel)
        q.move("e", to: 2)
        XCTAssertEqual(q.rows, "daeb")
        q.clear()
        XCTAssertEqual(q.rows, "")
        XCTAssertEqual(q.effectiveRepeat, .one)
        q.undo()
        XCTAssertEqual(q.rows, "daeb")
    }

    // MARK: Offline

    func testOfflineTheFirstSongThatCanPlayComesToTheFront() {
        let stored: (String) -> Bool = { "acfg".contains($0) }
        var q = queue("[a]defgh")
        XCTAssertEqual(q.next(.ended, isPlayable: stored), .play(q.list[1]))
        XCTAssertEqual(q.text, "a[f]degh") // the ones it passed stay queued behind it (bug 1)
        XCTAssertEqual(q.next(.ended), .play(q.list[2])) // the signal is back
        XCTAssertEqual(q.text, "af[d]egh")

        q = queue("a[b]de")
        let same = q
        XCTAssertEqual(q.next(.ended, isPlayable: stored), .nothing)
        XCTAssertEqual(q, same)
    }

    /// Bug 6: Next used to empty the Back history and go nowhere.
    func testOfflineOnRepeatAllWithNothingStoredNothingChanges() {
        var q = queue("ab[c]de", .all)
        let same = q
        for why in [PlayQueue.Why.ended, .skipped, .failed] {
            XCTAssertEqual(q.next(why) { _ in false }, .nothing)
        }
        XCTAssertEqual(q.previous(positionSec: 0) { _ in false }, .restart)
        XCTAssertEqual(q, same)
    }

    func testOfflineOnRepeatAll() {
        var q = queue("ab[c]de", .all)
        XCTAssertEqual(q.next(.ended) { $0 == "b" }, .play(q.list[0]))
        XCTAssertEqual(q.text, "[b]acde") // a new lap; none of them is lost
        q = queue("ab[c]de", .all)
        XCTAssertEqual(q.next(.ended) { $0 == "c" }, .restart) // the only one there is
        XCTAssertEqual(q.next(.skipped) { $0 == "c" }, .nothing)
        XCTAssertEqual(q.next(.failed) { $0 == "c" }, .nothing)
        XCTAssertEqual(q.text, "ab[c]de")
    }

    // MARK: The AI DJ and More like this

    func testPicksGoToTheEndAndADripBehindYourPlayNextSongs() {
        var q = queue("[a]bc")
        q.playNext(songs("xy"))
        q.addToEnd(songs("z"))
        XCTAssertEqual(q.addPicks(songs("d"), as: .drip, asked: q.generation), 1)
        XCTAssertEqual(q.addPicks(songs("ef"), asked: q.generation), 2)
        XCTAssertEqual(q.text, "[a]xydbczef")
        XCTAssertEqual(q.sources, [nil, "next", "next", "drip", nil, nil, "queue", "ai", "ai"])
        XCTAssertEqual(q.undoLabel, "adding “Z”") // the AI DJ's songs aren't your edit
        // Songs the queue has don't come again, played or not.
        q.play()
        XCTAssertEqual(q.addPicks(songs("axegg"), asked: q.generation), 1)
        XCTAssertEqual(q.text, "a[x]ydbczefg")
        q = queue("[a]")
        q.ai("d", .drip)
        XCTAssertEqual(q.text, "[a]d")
        var none = PlayQueue()
        XCTAssertEqual(none.addPicks(songs("a"), asked: 0), 0)
    }

    /// Bug 8: for 30 s after a Clear every pick was dropped, even for a new list.
    func testLateAnswersAreRefused() {
        var dice = Dice(1)
        var q = queue("[a]bc")
        var asked = q.generation
        q.clear()
        XCTAssertEqual(q.addPicks(songs("x"), asked: asked), 0)
        XCTAssertEqual(q.blend(songs("x"), like: song("a"), asked: asked, using: &dice), 0)
        XCTAssertEqual(q.addPicks(songs("x"), asked: q.generation), 1) // asked for after the Clear

        asked = q.generation
        q.start(songs("def"))
        XCTAssertEqual(q.addPicks(songs("x"), asked: asked), 0)
        XCTAssertEqual(q.addPicks(songs("x"), asked: q.generation), 1)

        // Picks for the empty queue, when the old songs are back in it.
        q = queue("[a]bc")
        q.clear()
        asked = q.generation
        q.undo()
        XCTAssertEqual(q.addPicks(songs("x"), asked: asked), 0)
        // An edit or the next song doesn't make an answer late.
        asked = q.generation
        q.remove("b")
        q.play()
        XCTAssertEqual(q.addPicks(songs("x"), asked: asked), 1)
    }

    /// placeNudgePicks and its tests: the first one is heard soon, the rest within the window.
    func testMoreLikeThisIsBlendedInAsOneEdit() {
        let long = String((0..<200).map { Character(UnicodeScalar(0x4E00 + $0)!) })
        for seed in 1..<60 {
            var dice = Dice(UInt64(seed))
            var q = PlayQueue()
            q.start(songs(long), at: 3)
            let before = q
            XCTAssertEqual(q.blend(songs("vwxyz"), like: song("a"), asked: q.generation, using: &dice), 5)
            let rows = q.upNext().map(\.song.id)
            let places = "vwxyz".map { rows.firstIndex(of: String($0))! }
            XCTAssertLessThan(places.min()!, 3)
            XCTAssertLessThan(places.max()!, 10 + 5)
            XCTAssertEqual(rows.filter { !"vwxyz".contains($0) }, before.upNext().map(\.song.id))
            XCTAssertEqual(q.upNext().filter { $0.source == .ai }.count, 5)
            XCTAssertEqual(q.undoLabel, "adding 5 songs like “A”")
            q.undo()
            XCTAssertEqual(q.list, before.list)
        }
        var dice = Dice(7)
        var q = queue("[a]") // nothing ahead: they are next
        q.blend(songs("bca"), like: song("a"), asked: q.generation, using: &dice)
        XCTAssertEqual(Set(q.rows), ["b", "c"])
        q = queue("[a]b")
        q.blend(songs("c"), like: LibrarySong(id: "a", title: ""), asked: q.generation, using: &dice)
        XCTAssertEqual(q.undoLabel, "adding a song like “a song”")
        XCTAssertEqual(q.blend(songs("abc"), like: song("a"), asked: q.generation, using: &dice), 0) // all there already
    }

    func testTheAIDJCanGoOnForDays() {
        var q = queue("[a]bc")
        for i in 0..<1000 {
            q.addPicks([LibrarySong(id: "pick \(i)", title: "")], asked: q.generation)
            _ = q.next(.ended)
        }
        XCTAssertLessThan(q.list.count, 310)
        XCTAssertEqual(q.list.prefix(3).map(\.song.id), ["a", "b", "c"]) // the list itself stays
        XCTAssertEqual(q.current?.song.id, "pick 997")
        XCTAssertEqual(q.before(limit: 2).map(\.song.id), ["pick 996", "pick 995"])
    }

    // MARK: Undo and redo

    /// The cases of audio-queue-history.test.ts, with the same songs.
    func testUndoTakesBackEachKindOfEditInOrder() {
        var q = queue("[a]bcde")
        q.remove("c")
        q.move("e", to: 0)
        q.playNext(songs("x"))
        q.addToEnd(songs("yz"))
        q.clear()
        XCTAssertEqual(q.text, "[a]")
        XCTAssertEqual(q.undo(), "clearing Up next")
        XCTAssertEqual(q.text, "[a]xebdyz")
        XCTAssertEqual(q.undo(), "adding 2 songs")
        XCTAssertEqual(q.undo(), "adding “X”")
        XCTAssertEqual(q.undo(), "moving “E”")
        XCTAssertEqual(q.text, "[a]bde")
        XCTAssertEqual(q.undo(), "removing “C”")
        XCTAssertEqual(q.text, "[a]bcde")
        XCTAssertNil(q.undo())
        for _ in 0..<4 { q.redo() }
        XCTAssertEqual(q.text, "[a]xebdyz")
        XCTAssertEqual(q.redoLabel, "clearing Up next")
        XCTAssertEqual(q.redo(), "clearing Up next")
        XCTAssertEqual(q.text, "[a]")
        XCTAssertNil(q.redo())
    }

    func testANewEditEndsRedoAndANewListEndsBoth() {
        var q = queue("[a]bcde")
        q.remove("b")
        q.undo()
        XCTAssertEqual(q.redoLabel, "removing “B”")
        q.remove("e")
        XCTAssertNil(q.redoLabel)
        XCTAssertNil(q.redo())
        XCTAssertEqual(q.text, "[a]bcd")
        q.start(songs("xay"))
        XCTAssertNil(q.undoLabel)
        XCTAssertNil(q.undo())
        XCTAssertEqual(q.text, "[x]ay")
    }

    func testUndoWithTheSameSongInTwice() {
        var q = queue("[a]bcde")
        q.addToEnd(songs("b"))
        q.remove("b") // the first one
        XCTAssertEqual(q.text, "[a]cdeb")
        q.undo()
        XCTAssertEqual(q.text, "[a]bcdeb")
        XCTAssertEqual(q.sources.last, "queue")
        q.undo()
        XCTAssertEqual(q.text, "[a]bcde")
    }

    func testRemembersTheLastTwentyEdits() {
        var q = queue("[a]")
        for i in 0..<25 { q.addToEnd([LibrarySong(id: "n\(i)", title: "N\(i)")]) }
        var undone: [String] = []
        while let label = q.undo() { undone.append(label) }
        XCTAssertEqual(undone.count, 20)
        XCTAssertEqual(undone.first, "adding “N24”")
        XCTAssertEqual(q.upNextCount, 5)
        var redone = 0
        while q.redo() != nil { redone += 1 }
        XCTAssertEqual(redone, 20)
        XCTAssertEqual(q.upNextCount, 25)
    }

    /// What can happen between an edit and its undo, for every kind of edit. `undone` and `redone`
    /// nil: the edit has nothing left to take back / do again.
    func testUndoAfterSongsPlayedTheAIDJAddedAndAnotherDeviceRemoved() {
        typealias Step = (inout PlayQueue) -> Void
        let edits: [String: Step] = [
            "remove": { $0.remove("c") },
            "to the front": { $0.move("f", to: 0) },
            "to the end": { $0.move("b", to: 4) },
            "play next": { $0.playNext(songs("xy")) },
            "add": { $0.addToEnd(songs("xy")) },
            "clear": { $0.clear() },
        ]
        func check(_ edit: String, _ since: String, _ step: Step, _ undone: String?, _ redone: String?, line: UInt = #line) {
            var q = queue("[a]bcdef")
            edits[edit]!(&q)
            let made = q.undoLabel
            step(&q)
            let name = "\(edit), then \(since)", now = q.text
            XCTAssertEqual(q.undoLabel, undone == nil ? nil : made, name, line: line)
            XCTAssertEqual(q.undo(), undone == nil ? nil : made, name, line: line)
            XCTAssertEqual(q.text, undone ?? now, name, line: line)
            guard undone != nil else { return }
            XCTAssertEqual(q.redo(), made, name, line: line)
            XCTAssertEqual(q.text, redone, name + ", redone", line: line)
            XCTAssertEqual(q.undo(), made, name, line: line)
        }
        let none: Step = { _ in }

        check("remove", "nothing", none, "[a]bcdef", "[a]bdef")
        check("remove", "b plays", { $0.play() }, "a[b]cdef", "a[b]def")
        check("remove", "b and d play", { $0.play(2) }, "ab[d]cef", "ab[d]ef") // its place has passed: next
        check("remove", "jump over d", { _ = $0.jump(to: $0.id("e")) }, "abd[e]cf", "abd[e]f")
        check("remove", "AI DJ at the end", { $0.ai("q") }, "[a]bcdefq", "[a]bdefq")
        check("remove", "AI DJ drip", { $0.ai("q", .drip) }, "[a]qbcdef", "[a]qbdef")
        check("remove", "b goes elsewhere", { $0.elsewhere("[a]def") }, "[a]cdef", "[a]def")
        check("remove", "d goes elsewhere", { $0.elsewhere("[a]bef") }, "[a]bcef", "[a]bef")
        check("remove", "all of it", { $0.play(2); $0.ai("q", .drip); $0.elsewhere("ab[d]qf") }, "ab[d]cqf", "ab[d]qf")

        check("to the front", "nothing", none, "[a]bcdef", "[a]fbcde")
        check("to the front", "it plays", { $0.play() }, nil, nil)
        check("to the front", "it has played", { $0.play(2) }, nil, nil)
        check("to the front", "AI DJ at the end", { $0.ai("q") }, "[a]bcdefq", "[a]fbcdeq")
        check("to the front", "AI DJ drip", { $0.ai("q", .drip) }, "[a]qbcdef", "[a]qfbcde")
        check("to the front", "e goes elsewhere", { $0.elsewhere("[a]fbcd") }, "[a]bcdf", "[a]fbcd")
        check("to the front", "it goes elsewhere", { $0.elsewhere("[a]bcde") }, nil, nil)
        check("to the front", "it plays, and Back", { $0.play(); _ = $0.previous(positionSec: 0) }, "[a]bcdef", "[a]fbcde")

        check("to the end", "nothing", none, "[a]bcdef", "[a]cdefb")
        check("to the end", "c plays", { $0.play() }, "a[c]bdef", "a[c]defb")
        check("to the end", "AI DJ at the end", { $0.ai("q") }, "[a]bcdefq", "[a]cdefbq")
        check("to the end", "all of it", { $0.play(); $0.ai("q"); $0.elsewhere("a[c]dfbq") }, "a[c]bdfq", "a[c]dfbq")

        check("play next", "nothing", none, "[a]bcdef", "[a]xybcdef")
        check("play next", "x plays", { $0.play() }, "a[x]bcdef", "a[x]ybcdef")
        check("play next", "both played", { $0.play(3) }, nil, nil)
        check("play next", "AI DJ drip", { $0.ai("q", .drip) }, "[a]qbcdef", "[a]xyqbcdef")
        check("play next", "x goes elsewhere", { $0.elsewhere("[a]ybcdef") }, "[a]bcdef", "[a]ybcdef")
        check("play next", "both go elsewhere", { $0.elsewhere("[a]bcdef") }, nil, nil)
        check("play next", "all of it", { $0.play(); $0.ai("q"); $0.elsewhere("a[x]ycdefq") }, "a[x]cdefq", "a[x]ycdefq")

        check("add", "nothing", none, "[a]bcdef", "[a]bcdefxy")
        check("add", "b plays", { $0.play() }, "a[b]cdef", "a[b]cdefxy")
        check("add", "x plays", { $0.play(6) }, "abcdef[x]", "abcdef[x]y")
        check("add", "AI DJ at the end", { $0.ai("q") }, "[a]bcdefq", "[a]bcdefxyq")
        check("add", "y goes elsewhere", { $0.elsewhere("[a]bcdefx") }, "[a]bcdef", "[a]bcdefx")

        check("clear", "nothing", none, "[a]bcdef", "[a]")
        check("clear", "AI DJ fills it", { $0.ai("qr") }, "[a]bcdef", "[a]") // its songs go again
        check("clear", "AI DJ fills it and q plays", { $0.ai("qr"); $0.play() }, "a[q]bcdef", "a/[q]")
        check("clear", "Autoplay fills it", { $0.ai("qr", .autoplay) }, "[a]bcdef", "[a]")
        check("clear", "u is added elsewhere", { $0.elsewhere("[a]u") }, "[a]bcdefu", "[a]")
        check("clear", "all of it", { $0.ai("qr"); $0.play(); $0.elsewhere("a[q]u") }, "a[q]bcdefu", "a/[q]")
    }

    /// Bug 7: a song another device removed came back.
    func testRedoAndUndoLeaveWhatAnotherDeviceRemoved() {
        var q = queue("[a]bcdef")
        q.clear()
        q.undo()
        q.elsewhere("[a]bdef") // c goes
        q.redo()
        XCTAssertEqual(q.text, "[a]")
        q.undo()
        XCTAssertEqual(q.text, "[a]bdef")

        q = queue("[a]bcdef")
        q.playNext(songs("xy"))
        q.undo()
        q.elsewhere("[a]cdef")
        q.play()
        q.redo()
        XCTAssertEqual(q.text, "a[c]xydef")
    }

    /// Bug 7: undoing a Clear deleted the songs asked for with More like this since.
    func testUndoingAClearLeavesMoreLikeThisToItsOwnUndo() {
        var dice = Dice(3)
        var q = queue("[a]bcd")
        q.clear()
        q.ai("q")
        q.blend(songs("xy"), like: song("a"), asked: q.generation, using: &dice)
        XCTAssertEqual(q.undo(), "adding 2 songs like “A”")
        XCTAssertEqual(q.rows, "q")
        XCTAssertEqual(q.undo(), "clearing Up next")
        XCTAssertEqual(q.rows, "bcd")
        q.redo()
        XCTAssertEqual(q.rows, "")
        q.redo()
        XCTAssertEqual(Set(q.rows), ["x", "y"])
        // One of them plays: it stays, and the way to the Clear is still open.
        q.play()
        let playing = q.current!.song.id
        q.undo()
        q.undo()
        XCTAssertEqual(q.text, "a[\(playing)]bcd")
    }

    /// What played stays behind a Clear, so an edit from before it can still find its place.
    func testUndoAnEditFromBeforeAClear() {
        var q = queue("[a]bcde")
        q.remove("c")
        q.play()
        q.clear()
        XCTAssertEqual(q.text, "a/[b]")
        q.undo()
        XCTAssertEqual(q.text, "a[b]de")
        q.undo()
        XCTAssertEqual(q.text, "a[b]cde")
    }

    /// As on the web: the song is in once, and redo gives the AI DJ its pick back.
    func testUndoDropsAPickOfTheSongItBringsBack() {
        var q = queue("[a]bcd")
        q.remove("c")
        q.ai("cx")
        q.undo()
        XCTAssertEqual(q.text, "[a]bcdx")
        XCTAssertEqual(q.sources, [nil, nil, nil, nil, "ai"])
        q.redo()
        XCTAssertEqual(q.text, "[a]bdcx")
        // Added again by you, it is another one.
        q = queue("[a]bcd")
        q.remove("c")
        q.follow(songs("abd") + [LibrarySong(id: "c", title: "C")], at: 0)
        XCTAssertNil(q.undoLabel) // back already
        q = queue("[a]bcd")
        q.addToEnd(songs("c"))
        q.remove("c")
        q.undo()
        XCTAssertEqual(q.text, "[a]bcdc")
    }

    func testUndoLeavesWhatHasPlayed() {
        var q = queue("[a]b")
        q.playNext(songs("xyz"))
        q.play(2)
        q.undo()
        XCTAssertEqual(q.text, "ax[y]b") // x was heard, y is playing
        q.redo()
        XCTAssertEqual(q.text, "ax[y]zb")
    }

    /// An edit that can't change anything any more doesn't stand in the way of the one before it.
    func testUndoPassesOverEditsWithNothingLeftToTakeBack() {
        var q = queue("[a]bcde")
        q.remove("c")
        q.playNext(songs("x"))
        q.play() // x
        XCTAssertEqual(q.undoLabel, "removing “C”")
        XCTAssertEqual(q.undo(), "removing “C”")
        XCTAssertEqual(q.text, "a[x]bcde")
        XCTAssertNil(q.undoLabel)
        XCTAssertEqual(q.redo(), "removing “C”")
        XCTAssertNil(q.redoLabel)
    }

    /// Every lap keeps its order, also after an undo: a song goes back to its own place in the round.
    func testUndoOnRepeatAllGivesTheRoundBack() {
        var q = queue("[a]bcdef", .all)
        q.remove("c")
        q.play(2)
        XCTAssertEqual(q.text, "ab[d]ef")
        q.undo()
        XCTAssertEqual(q.text, "abc[d]ef")
        XCTAssertEqual(q.rows, "efabc")

        q = queue("[a]bcdef", .all)
        q.move("b", to: 4)
        q.play()
        q.undo()
        XCTAssertEqual(q.text, "ab[c]def")

        // A song added since is no reason to think its place has passed.
        q = queue("[a]bcdef", .all)
        q.clear()
        q.playNext(songs("x"))
        q.play()
        XCTAssertEqual(q.undo(), "clearing Up next")
        XCTAssertEqual(q.text, "a[x]bcdef")
    }

    /// Bug 7 once more: cleared here, and the others still had b until one removed it.
    func testUndoingAClearLeavesWhatWentElsewhere() {
        var q = queue("ab[c]de", .all)
        q.clear()
        q.follow(songs("abcde"), at: 2) // an older list from another device wins
        q.follow(songs("acde"), at: 1)
        q.remove("d")
        while q.undo() != nil {}
        XCTAssertEqual(q.text, "a[c]de")
    }

    func testUndoAClearOnRepeatAllAfterItWentRound() {
        var q = queue("ab[c]de", .all)
        q.clear()
        q.addToEnd(songs("x"))
        q.play(2) // x, and round to c: a and b are out of the list now
        XCTAssertEqual(q.text, "[c]x")
        q.undo()
        XCTAssertEqual(q.text, "[c]")
        q.undo()
        XCTAssertEqual(q.text, "ab[c]de")
    }

    // MARK: Shuffle

    func testShuffleKeepsWhatPlayedAndGoesBack() {
        var dice = Dice(5)
        var q = queue("abc[d]efghijk")
        q.shuffle(using: &dice)
        XCTAssertTrue(q.isShuffled)
        XCTAssertTrue(q.text.hasPrefix("abc[d]")) // bug 12: they were dropped
        XCTAssertNotEqual(q.rows, "efghijk")
        XCTAssertEqual(q.rows.sorted(), Array("efghijk"))
        XCTAssertEqual(q.original?.map(\.song.id).joined(), "abcdefghijk")
        let order = q.text
        q.unshuffle()
        XCTAssertFalse(q.isShuffled)
        XCTAssertNil(q.original)
        XCTAssertEqual(q.text, "abc[d]efghijk")
        q.unshuffle()
        XCTAssertEqual(q.text, "abc[d]efghijk")

        // Shuffled again while it's on: another order, the same one to go back to.
        q.shuffle(using: &dice)
        q.shuffle(using: &dice)
        XCTAssertNotEqual(q.text, order)
        q.unshuffle()
        XCTAssertEqual(q.text, "abc[d]efghijk")
    }

    /// unshuffleUpcoming and its tests.
    func testShuffleOffGoesOnFromTheSongPlaying() {
        func off(_ order: String, from original: String, playing: Int, adding: (inout PlayQueue) -> Void = { _ in }) -> String {
            var q = PlayQueue()
            q.start(songs(order), at: playing, original: original.map(String.init))
            adding(&q)
            q.unshuffle()
            return q.text
        }
        XCTAssertEqual(off("cfaebd", from: "abcdef", playing: 0), "[c]defab")
        XCTAssertEqual(off("cfaebd", from: "abcdef", playing: 2), "cf[a]bde") // c and f have played
        XCTAssertEqual(off("adXbY", from: "abcd", playing: 0), "[a]bYdX") // they stay behind the song they followed
        XCTAssertEqual(off("cabd", from: "abcd", playing: 0) { $0.playNext(songs("x")); $0.ai("p", .drip) }, "[c]xpdab")
        // An AI DJ pick plays: on from the song it followed.
        XCTAssertEqual(off("cXeabd", from: "abcde", playing: 1), "c[X]deab")
        XCTAssertEqual(off("bacd", from: "", playing: 1), "b[a]cd") // no order to go back to
    }

    func testShuffleOffOnRepeatAllPutsTheWholeListBack() {
        var q = PlayQueue()
        q.repeatMode = .all
        q.start(songs("caebd"), at: 2, original: ["a", "b", "c", "d", "e"])
        XCTAssertEqual(q.rows, "bdca")
        q.unshuffle()
        XCTAssertEqual(q.text, "abcd[e]")
        XCTAssertEqual(q.rows, "abcd")
    }

    /// Bug 12, and the owner's decision of 2026-12-21: every lap keeps the same order.
    func testShuffledRepeatAllPlaysEveryLapInTheSameOrder() {
        for seed in 1...20 {
            var dice = Dice(UInt64(seed))
            var q = PlayQueue()
            q.repeatMode = .all
            q.startShuffled(songs("abcdefgh"), using: &dice)
            let order = q.list.map(\.id)
            var heard: [Int] = []
            for turn in 0..<24 {
                heard.append(q.current!.id)
                XCTAssertEqual(q.rows.count, 7)
                let said = q.peek(.ended)
                XCTAssertEqual(q.next(turn % 3 == 0 ? .skipped : .ended), said)
            }
            XCTAssertEqual(heard, order + order + order) // none passed over, none twice
            XCTAssertEqual(q.original?.map(\.song.id).joined(), "abcdefgh")
            q.repeatMode = .off
            q.play(3)
            let playing = q.current!.song.id, played = q.before().count
            q.unshuffle() // its own order is still there, also after the laps
            XCTAssertEqual(q.before().count, played)
            let own = Array("abcdefgh").map(String.init), here = own.firstIndex(of: playing)!
            let rest = own[(here + 1)...] + own[..<here]
            XCTAssertEqual(q.upNext().map(\.song.id), rest.filter { s in !q.before().contains { $0.song.id == s } })
        }
        // Turned on in the middle of the list.
        var dice = Dice(4)
        var q = queue("ab[c]defg", .all)
        q.shuffle(using: &dice)
        let lap = q.list.map(\.id)
        q.play(7)
        XCTAssertEqual(q.list.map(\.id), lap)
        XCTAssertEqual(q.current?.song.id, "c")
        q.unshuffle()
        XCTAssertEqual(q.text, "ab[c]defg")
    }

    /// As on the web: an edit is for the order it was made in.
    func testShuffleAndUndo() {
        var dice = Dice(9)
        var q = queue("[a]bcdefgh")
        q.remove("c")
        q.shuffle(using: &dice)
        let shuffled = q.text
        XCTAssertNil(q.undoLabel)
        XCTAssertNil(q.undo())
        XCTAssertEqual(q.text, shuffled)
        q.unshuffle()
        XCTAssertEqual(q.undo(), "removing “C”") // the old order is back, so it fits again
        XCTAssertEqual(q.text, "[a]bcdefgh")

        q.shuffle(using: &dice)
        q.remove("e")
        let without = q.text
        q.undo()
        q.redo()
        XCTAssertEqual(q.text, without)
        q.undo()
        q.unshuffle()
        XCTAssertEqual(q.text, "[a]bcdefgh") // e has its own place again
    }

    /// The cases of shuffle-scoring.test.ts.
    func testShuffleSpreadsArtistsAndAlbums() {
        let artists = ["A", "B", "C"]
        var pairs = 0
        for seed in 1...20 {
            var dice = Dice(UInt64(seed))
            var q = PlayQueue()
            q.startShuffled((0..<15).map { LibrarySong(id: "\($0)", title: "", artist: artists[$0 % 3]) }, using: &dice)
            XCTAssertEqual(Set(q.list.map(\.song.id)).count, 15)
            pairs += zip(q.list, q.list.dropFirst()).filter { $0.song.artist == $1.song.artist }.count
        }
        XCTAssertLessThan(Double(pairs) / 20, 0.5)

        var dice = Dice(2)
        // One of ten in a hundred: never near each other. A plain shuffle has some within 5 songs.
        let many = (0..<100).map { LibrarySong(id: "\($0)", title: "", artist: $0 < 10 ? "Big & Friend \($0)" : "other \($0)") }
        for _ in 0..<20 {
            var q = PlayQueue()
            q.startShuffled(many, using: &dice)
            let at = q.list.indices.filter { q.list[$0].song.artist.hasPrefix("Big") }
            XCTAssertGreaterThan(zip(at, at.dropFirst()).map { $1 - $0 }.min()!, 5)
        }
        // Heard lately: behind all the others.
        var q = PlayQueue()
        q.startShuffled(songs("abcdefgh"), recent: ["a", "b", "c"], using: &dice)
        XCTAssertEqual(Set(q.list.suffix(3).map(\.song.id)), ["a", "b", "c"])
        // All by one artist, or none at all: still every song once.
        q.startShuffled((0..<10).map { LibrarySong(id: "\($0)", title: "", artist: "Solo") }, using: &dice)
        XCTAssertEqual(Set(q.list.map(\.song.id)).count, 10)
        q.startShuffled((0..<10).map { LibrarySong(id: "\($0)", title: "") }, using: &dice)
        XCTAssertEqual(Set(q.list.map(\.song.id)).count, 10)
        XCTAssertEqual(q.startShuffled([], using: &dice), .nothing)
    }

    // MARK: Another device

    func testFollowsAnotherDeviceAndKeepsWhatItKnows() {
        var q = queue("a[b]cd")
        q.addToEnd(songs("e"))
        q.ai("f")
        let ids = Dictionary(uniqueKeysWithValues: q.list.map { ($0.song.id, $0.id) }), asked = q.generation
        XCTAssertEqual(q.follow(songs("abcdef"), at: 1), .nothing) // what we sent comes back
        XCTAssertEqual(q.list.map(\.id), "abcdef".map { ids[String($0)]! })
        XCTAssertEqual(q.undoLabel, "adding “E”")

        XCTAssertEqual(q.follow(songs("abfuce"), at: 1), .nothing)
        XCTAssertEqual(q.text, "a[b]fuce")
        XCTAssertEqual(q.sources, [nil, nil, "ai", nil, nil, "queue"])
        XCTAssertEqual(q.id("f"), ids["f"])
        XCTAssertEqual(q.undo(), "adding “E”")
        XCTAssertEqual(q.text, "a[b]fuc")

        XCTAssertEqual(q.follow(songs("abfuc"), at: 3), .play(q.list[3])) // it plays there, two songs on
        XCTAssertEqual(q.text, "abf[u]c")
        XCTAssertEqual(q.generation, asked)

        q.follow(songs("xyz"), at: 1) // something else
        XCTAssertEqual(q.text, "x[y]z")
        XCTAssertNil(q.undoLabel)
        XCTAssertGreaterThan(q.generation, asked)

        // A new list that happens to have the song playing here in it.
        q = queue("a[b]cdef")
        q.ai("g")
        _ = q.jump(to: q.id("g"))
        q.remove("c")
        let old = q
        XCTAssertEqual(q.follow(songs("ughvwx"), at: 0), .play(q.list[0]))
        XCTAssertGreaterThan(q.generation, old.generation)
        XCTAssertEqual(q.sources, [nil, nil, nil, nil, nil, nil]) // there the AI DJ didn't pick g (bug 4)
        q = old
        XCTAssertEqual(q.follow(songs("ughvwx"), at: 1), .nothing) // it is playing there too: it goes on
        XCTAssertEqual(q.current, old.current)
        q = queue("[a]bcdef") // cleared there, and a few added
        q.follow(songs("axy"), at: 0)
        XCTAssertEqual(q.text, "[a]xy")
        q = queue("a[b]") // a whole album added there
        q.addToEnd(songs("c"))
        q.follow(songs("abcdefghij"), at: 1)
        XCTAssertEqual(q.undo(), "adding “C”")
        XCTAssertEqual(q.text, "a[b]defghij")
        q.follow([], at: 0)
        XCTAssertNil(q.current)
        q.follow(songs("ab"), at: 7) // the server's index can be off
        XCTAssertEqual(q.text, "a[b]")
    }

    func testFollowsWithTheSameSongInTwice() {
        var q = queue("[a]bcb")
        let last = q.list[3].id
        q.follow(songs("acb"), at: 0) // the first b went
        XCTAssertEqual(q.list[2].id, last)
        q = queue("aba[a]b")
        let playing = q.current!.id
        q.follow(songs("ab"), at: 0) // only the a playing is left
        XCTAssertEqual(q.current?.id, playing)
    }

    func testFollowsShuffleAndAClear() {
        var dice = Dice(2)
        var q = queue("[a]bcdef")
        q.shuffle(using: &dice)
        let same = q
        q.follow(q.entries.map(\.song), at: 0, original: q.original?.map(\.song.id))
        XCTAssertEqual(q, same) // nothing new
        q.follow(songs("abcdef"), at: 0) // shuffle off there
        XCTAssertFalse(q.isShuffled)
        q.follow(songs("adbfce"), at: 0, original: "abcdef".map(String.init))
        XCTAssertTrue(q.isShuffled)
        q.unshuffle()
        XCTAssertEqual(q.text, "[a]bcdef")

        // Cleared here while b plays: the others only know what is left, and Back still finds a.
        q.play()
        q.clear()
        q.follow(songs("bx"), at: 0)
        XCTAssertEqual(q.text, "a/[b]x")
        q.undo()
        XCTAssertEqual(q.text, "a[b]cdefx")
        let asked = q.generation
        q.follow(songs("b"), at: 0) // cleared there: picks on their way are late
        XCTAssertGreaterThan(q.generation, asked)
    }

    // MARK: Anything goes

    /// What undo has to bring back exactly.
    private func same(_ a: PlayQueue, _ b: PlayQueue, _ note: String, line: UInt = #line) {
        XCTAssertEqual(a.list, b.list, note, line: line)
        XCTAssertEqual([a.at, a.top], [b.at, b.top], note, line: line)
        XCTAssertEqual(a.own, b.own, note, line: line)
        XCTAssertEqual(a.repeatMode, b.repeatMode, note, line: line)
    }

    /// Ten thousand random steps. After each: no entry lost or doubled, none changed, the song
    /// playing only changes by a step that is meant to, and undo right after an edit gives the
    /// same queue back.
    func testRandomSteps() throws {
        for seed in 1...50 {
            var dice = Dice(UInt64(seed)), q = PlayQueue(), made = 0
            var known: [Int: PlayQueue.Entry] = [:], goneElsewhere = Set<Int>(), asked = 0
            var switched = false // repeat, since this list started: Up next has other rows now
            func some(_ range: ClosedRange<Int>) -> [LibrarySong] {
                (0..<Int.random(in: range, using: &dice)).map { _ in
                    made += 1 // now and then a song that is in already
                    let id = Int.random(in: 0..<6, using: &dice) == 0 ? Int.random(in: 1...made, using: &dice) : made
                    return LibrarySong(id: "s\(id)", title: "S\(id)", artist: "artist \(id % 5)")
                }
            }
            for step in 0..<200 {
                let was = q, had = Set(was.list.map(\.id)), rows = was.upNext().map(\.id)
                var lost: Set<Int>? = [], new: Int? = 0, moves = false, edits = false, history = false, said: String?
                var expected: [Int]? // Up next afterwards
                let playable: (String) -> Bool = [{ _ in true }, { _ in true }, { !"0369".contains($0.last!) }, { _ in false }].randomElement(using: &dice)!
                let all = was.list.allSatisfy { playable($0.song.id) }
                let what = Int.random(in: 0..<24, using: &dice)
                switch what {
                case 0:
                    (lost, new, moves, switched) = (nil, nil, true, false)
                    let songs = some(1...10)
                    q.start(songs, at: Int.random(in: songs.indices, using: &dice), source: Bool.random(using: &dice) ? .radio : nil)
                    XCTAssertGreaterThan(q.generation, was.generation)
                case 1:
                    (lost, new, moves, switched) = (nil, nil, true, false)
                    q.startShuffled(some(1...10), recent: ["s1", "s2"], using: &dice)
                case 2...6:
                    moves = true
                    let why = [PlayQueue.Why.ended, .skipped, .failed].randomElement(using: &dice)!
                    let move = q.peek(why, isPlayable: playable)
                    XCTAssertEqual(q.next(why, isPlayable: playable), move)
                    if case .play(let entry) = move {
                        XCTAssertEqual(q.current, entry)
                        XCTAssertTrue(playable(entry.song.id))
                        lost = q.top < was.top ? Set(was.list[..<was.top].map(\.id)) : [] // round, past a Clear
                        if all { expected = Array(rows.dropFirst()) + (was.repeatMode == .all ? [was.list[was.at].id] : []) }
                    } else {
                        XCTAssertEqual(q, was)
                    }
                case 7, 8:
                    moves = true
                    let sec = Bool.random(using: &dice) ? 0 : 10.0
                    if case .play(let entry) = q.previous(positionSec: sec, isPlayable: playable) {
                        XCTAssertEqual(q.current, entry)
                        if playable(was.current!.song.id) { // Next comes back here
                            XCTAssertEqual(q.peek(.skipped, isPlayable: playable), .play(was.current!))
                        }
                    } else {
                        XCTAssertEqual(q, was)
                    }
                case 9:
                    moves = true
                    guard let entry = was.list.randomElement(using: &dice) else { break }
                    XCTAssertEqual(q.jump(to: entry.id), entry == was.current ? .restart : .play(entry))
                    XCTAssertEqual(q.current, entry)
                case 10:
                    edits = true
                    let songs = some(0...3)
                    (new, moves) = (songs.count, was.current == nil)
                    q.playNext(songs)
                    if !moves { expected = q.list[(q.at + 1)...].prefix(songs.count).map(\.id) + rows }
                case 11:
                    edits = true
                    let songs = some(0...3)
                    (new, moves) = (songs.count, was.current == nil)
                    q.addToEnd(songs, addedBy: Bool.random(using: &dice) ? "Ana" : nil)
                    XCTAssertEqual(q.list.suffix(songs.count).map(\.song), songs)
                case 12, 13: // also asked for what isn't up next: the one playing, one that played
                    edits = true
                    let ids = (0..<Int.random(in: 1...3, using: &dice)).compactMap { _ in was.list.randomElement(using: &dice)?.id }
                    lost = Set(ids).intersection(rows)
                    q.remove(ids)
                    expected = rows.filter { !ids.contains($0) }
                case 14, 15:
                    edits = true
                    guard let id = rows.randomElement(using: &dice) else { break }
                    let to = Int.random(in: 0..<rows.count, using: &dice)
                    q.move(id, to: to)
                    expected = rows.filter { $0 != id }
                    expected?.insert(id, at: to)
                case 16:
                    edits = true
                    lost = Set(was.list.dropFirst(was.at + 1).map(\.id))
                    q.clear()
                    expected = []
                    XCTAssertGreaterThan(q.generation, was.generation)
                case 17, 18:
                    (lost, new, history) = (nil, nil, true)
                    said = was.undoLabel
                    XCTAssertEqual(q.undo(), said)
                    if said == nil { XCTAssertEqual(q, was) }
                    if let said, !said.hasPrefix("clearing"), !switched { // that one also drops the AI DJ's songs
                        var back = q
                        XCTAssertEqual(back.redo(), said)
                        same(back, was, "seed \(seed), step \(step): \(said), redone")
                    }
                case 19:
                    (lost, new, history) = (nil, nil, true)
                    said = was.redoLabel
                    XCTAssertEqual(q.redo(), said)
                    if said == nil { XCTAssertEqual(q, was) }
                case 20:
                    if was.isShuffled { q.unshuffle() } else { q.shuffle(recent: ["s3"], using: &dice) }
                    XCTAssertEqual(Set(q.upNext().map(\.id)), Set(rows))
                case 21:
                    q.repeatMode = PlayQueue.Repeat.allCases.randomElement(using: &dice)!
                    switched = true
                case 22:
                    if Bool.random(using: &dice) { asked = was.generation }
                    let source = [PlayQueue.Source.ai, .drip, .autoplay].randomElement(using: &dice)!
                    if Bool.random(using: &dice) {
                        new = q.addPicks(some(1...3), as: source, asked: asked)
                    } else {
                        edits = true
                        new = q.blend(some(1...3), like: song("a"), asked: asked, using: &dice)
                    }
                    if asked != was.generation { XCTAssertEqual(new, 0) }
                default:
                    moves = true
                    (lost, new) = (nil, nil)
                    var songs = was.entries.map(\.song), index = was.index ?? 0
                    for _ in 0..<Int.random(in: 0...2, using: &dice) where !songs.isEmpty {
                        let i = Int.random(in: songs.indices, using: &dice)
                        switch Int.random(in: 0..<3, using: &dice) {
                        case 0 where i != index: songs.remove(at: i); if i < index { index -= 1 }
                        case 1: songs.insert(contentsOf: some(1...1), at: i); if i <= index { index += 1 }
                        default: index = i
                        }
                    }
                    q.follow(songs, at: index, original: was.original?.map(\.song.id))
                    XCTAssertEqual(q.entries.map(\.song), songs)
                    if !songs.isEmpty { XCTAssertEqual(q.index, index) }
                    goneElsewhere.formUnion(Set(was.entries.map(\.id)).subtracting(q.list.map(\.id)))
                }

                let note = "seed \(seed), step \(step), \(what) \(said ?? ""): \(was.text) -> \(q.text)"
                let have = Set(q.list.map(\.id))
                XCTAssertEqual(have.count, q.list.count, note)
                XCTAssertTrue(q.list.isEmpty ? q.at == 0 && q.top == 0 : q.list.indices.contains(q.at) && (0...q.at).contains(q.top), note)
                if let lost { XCTAssertEqual(had.subtracting(have), lost, note) }
                if let new { XCTAssertEqual(have.subtracting(had).count, new, note) }
                if history { // takes out what was still to come, and brings back what was here before
                    XCTAssertTrue(had.subtracting(have).isSubset(of: rows), note)
                    XCTAssertTrue(have.subtracting(had).isSubset(of: known.keys), note)
                }
                if !moves { XCTAssertEqual(q.current, was.current, note) }
                if let expected { XCTAssertEqual(q.upNext().map(\.id), expected, note) }
                XCTAssertEqual(q.upNextCount, q.upNext().count, note)
                XCTAssertFalse(q.upNext().contains { $0.id == q.current?.id }, note)
                XCTAssertTrue(goneElsewhere.isDisjoint(with: have), note)
                for entry in q.list { // the same song and the same source as ever
                    XCTAssertEqual(known[entry.id] ?? entry, entry, note)
                    known[entry.id] = entry
                }
                if edits, q.list != was.list, was.current != nil {
                    var back = q
                    XCTAssertNotNil(back.undo(), note)
                    same(back, was, note)
                    XCTAssertNotNil(back.redo(), note)
                    same(back, q, note)
                }
                if step % 20 == 0 {
                    let read = try JSONDecoder().decode(PlayQueue.self, from: JSONEncoder().encode(q))
                    XCTAssertEqual(read, q, note)
                    q = read
                }
            }
        }
    }

    /// Edits, and in between songs play, the AI DJ adds some and another device removes some. Once
    /// every edit is undone, what's ahead are the songs of the old list, in its order, without the
    /// ones that played or went elsewhere. When only edits were made it is exactly the old queue.
    func testRandomEditsAllUndone() {
        for seed in 1...1500 {
            var dice = Dice(UInt64(seed)), q = PlayQueue(), made = 0, elsewhere = Set<Int>()
            func some(_ range: ClosedRange<Int>) -> [LibrarySong] {
                (0..<Int.random(in: range, using: &dice)).map { _ in made += 1; return LibrarySong(id: "s\(made)", title: "S\(made)") }
            }
            q.repeatMode = seed % 3 == 0 ? .all : .off
            let first = some(2...10)
            q.start(first, at: Int.random(in: first.indices, using: &dice), original: seed % 4 == 0 ? first.reversed().map(\.id) : nil)
            let start = q, old = q.list.map(\.id), quiet = seed % 5 == 0
            var moved: [String: Int] = [:]
            for _ in 0..<Int.random(in: 1...14, using: &dice) {
                let row = q.upNext().randomElement(using: &dice)?.id
                switch Int.random(in: 0..<(quiet ? 6 : 12), using: &dice) {
                case 0: q.playNext(some(1...2))
                case 1: q.addToEnd(some(1...2))
                case 2: q.remove([row, q.upNext().last?.id].compactMap { $0 })
                case 3:
                    guard let row else { continue }
                    let before = q.list
                    q.move(row, to: Int.random(in: 0..<q.upNextCount, using: &dice))
                    if q.list != before { moved[q.undoLabel!, default: 0] += 1 }
                case 4: if Bool.random(using: &dice) { q.clear() }
                case 5: q.blend(some(1...3), like: song("a"), asked: q.generation, using: &dice)
                case 6, 7: _ = q.next(.ended)
                case 8: _ = q.previous(positionSec: 0)
                case 9: if let row { _ = q.jump(to: row) }
                case 10: q.addPicks(some(1...2), as: Bool.random(using: &dice) ? .drip : .ai, asked: q.generation)
                default:
                    guard let row, q.upNextCount > 1 else { continue } // the last one gone would be a Clear
                    let left = q.entries.filter { $0.id != row }, index = left.firstIndex { $0.id == q.current?.id }!
                    q.follow(left.map(\.song), at: index, original: q.original?.map(\.song.id))
                    elsewhere.insert(row)
                }
            }
            let note = "seed \(seed): \(start.list.map(\.song.id)) at \(start.at), now \(q.list.map(\.song.id)) at \(q.at)"
            let end = q
            while let label = q.undo() { moved[label]? -= 1 }
            if quiet {
                same(q, start, note)
                while q.redo() != nil {}
                same(q, end, note)
                continue
            }
            var expected = old.filter { !elsewhere.contains($0) }
            let have = q.list.map(\.id)
            XCTAssertTrue(Set(expected).isSubset(of: have), note)
            // A song you moved that plays now, or has played, can't be moved back: it is where it is.
            let stuck = q.list.filter { (moved["moving “\($0.song.title)”"] ?? 0) > 0 }.map(\.id)
            expected.removeAll { stuck.contains($0) }
            XCTAssertTrue(elsewhere.isDisjoint(with: have), note)
            let rows = q.upNext()
            for entry in rows where !old.contains(entry.id) { // what you added went; the AI DJ's songs stay
                XCTAssertTrue(entry.source?.isPick == true, note)
            }
            if q.repeatMode == .all { // the old round, from wherever it is now
                guard stuck.isEmpty else { continue } // others stand by the one that couldn't go back
                let round = have.filter { expected.contains($0) }, from = expected.first.flatMap { round.firstIndex(of: $0) } ?? 0
                XCTAssertEqual(Array(round[from...] + round[..<from]), expected, note)
            } else {
                let ahead = rows.map(\.id).filter { expected.contains($0) }
                XCTAssertEqual(ahead, expected.filter { ahead.contains($0) }, note)
            }
        }
    }

    // MARK: The rules the web app has too (#629)

    private struct Rules: Decodable {
        struct Case: Decodable {
            struct Limits: Decodable { let upcoming: Int, previous: Int }
            struct Expect: Decodable { let upcoming: [String], previous: [String], `repeat`: String, next: Outcome?, back: Outcome? }
            let name: String, ids: [String], index: Int, `repeat`: String, shuffle: Bool
            let original: [String]?, limits: Limits?, expect: Expect
        }
        /// "restart", or the song it plays and what is upcoming then.
        enum Outcome: Decodable {
            case restart
            case moved(Moved)
            struct Moved: Decodable { let plays: String, upcoming: [String], shuffleOff: [String]? }
            init(from decoder: Decoder) throws {
                if let word = try? decoder.singleValueContainer().decode(String.self), word == "restart" { self = .restart }
                else { self = .moved(try Moved(from: decoder)) }
            }
        }
        let cases: [Case]
    }

    func testTheRulesSharedWithTheWebApp() throws {
        let file = Self.repository.appendingPathComponent("mobile/ios/fixtures/queue-rules.json")
        let rules = try JSONDecoder().decode(Rules.self, from: Data(contentsOf: file))
        XCTAssertGreaterThan(rules.cases.count, 20)
        for c in rules.cases {
            var q = PlayQueue()
            q.repeatMode = try XCTUnwrap(.init(rawValue: c.repeat))
            q.start(c.ids.map { LibrarySong(id: $0, title: $0) }, at: c.index, original: c.original)
            XCTAssertEqual(q.isShuffled, c.shuffle, c.name)
            let ahead = { (q: PlayQueue) in q.upNext(limit: c.limits?.upcoming ?? .max).map(\.song.id) }
            XCTAssertEqual(ahead(q), c.expect.upcoming, c.name)
            XCTAssertEqual(q.before(limit: c.limits?.previous ?? .max).map(\.song.id), c.expect.previous, c.name)
            XCTAssertEqual(q.effectiveRepeat.rawValue, c.expect.repeat, c.name)

            func check(_ expected: Rules.Outcome?, _ button: String, _ press: (inout PlayQueue) -> PlayQueue.Move) {
                var pressed = q
                let move = press(&pressed), name = "\(c.name): \(button)"
                switch expected {
                case nil:
                    XCTAssertEqual(move, .nothing, name)
                    XCTAssertEqual(pressed, q, name)
                case .restart:
                    XCTAssertEqual(move, .restart, name)
                    XCTAssertEqual(pressed, q, name)
                case .moved(let to):
                    XCTAssertEqual(move, pressed.current.map { .play($0) }, name)
                    XCTAssertEqual(pressed.current?.song.id, to.plays, name)
                    XCTAssertEqual(ahead(pressed), to.upcoming, name)
                    if let off = to.shuffleOff {
                        pressed.unshuffle()
                        XCTAssertEqual(ahead(pressed), off, name)
                    }
                }
            }
            check(c.expect.next, "Next") { $0.next(.skipped) }
            check(c.expect.back, "Back") { $0.previous(positionSec: 0) }
        }
    }

    // MARK: Names and saving

    /// The strings the bridge and the web app use.
    func testNamesAndNumbersAreTheWebApps() throws {
        let file = Self.repository.appendingPathComponent("src/lib/mobile/native-audio.ts")
        let text = try String(contentsOf: file, encoding: .utf8)
        let line = try XCTUnwrap(text.components(separatedBy: "\n").first { $0.hasPrefix("export type NativeTrackSource") })
        let names = line.components(separatedBy: "'").enumerated().filter { $0.offset % 2 == 1 }.map(\.element)
        XCTAssertEqual(names.sorted(), PlayQueue.Source.allCases.filter { $0 != .guest }.map(\.rawValue).sorted())
        XCTAssertEqual(PlayQueue.Repeat.allCases.map(\.rawValue), ["off", "all", "one"])

        // And the numbers that are written in both.
        func number(_ name: String, in path: String) throws -> Double? {
            let text = try String(contentsOf: Self.repository.appendingPathComponent(path), encoding: .utf8)
            return text.components(separatedBy: "\(name) = ").last?.components(separatedBy: ";").first.flatMap(Double.init)
        }
        XCTAssertEqual(try number("RESTART_THRESHOLD_SECONDS", in: "src/lib/player/previous.ts"), PlayQueue.restartAfterSec)
        XCTAssertEqual(try number("QUEUE_HISTORY_MAX", in: "src/lib/utils/queue-history.ts"), Double(PlayQueue.undoDepth))
    }

    func testIsTheSameAfterSavingAndReading() throws {
        var dice = Dice(8)
        var q = queue("ab[c]defgh", .all)
        q.playNext(songs("x"))
        q.addToEnd(songs("y"), addedBy: "Ana")
        q.shuffle(using: &dice)
        q.remove("e")
        q.remove("f")
        q.undo()
        q.ai("p", .drip)
        var again = try JSONDecoder().decode(PlayQueue.self, from: JSONEncoder().encode(q))
        XCTAssertEqual(again, q)
        // Bug 3: shuffle, undo and redo are still there after a relaunch.
        XCTAssertEqual(again.redo(), "removing “F”")
        again.undo()
        XCTAssertEqual(again.undo(), "removing “E”")
        again.unshuffle()
        XCTAssertEqual(again.original, nil)
        XCTAssertEqual(try JSONDecoder().decode(PlayQueue.self, from: JSONEncoder().encode(PlayQueue())), PlayQueue())
    }

    private static let repository = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent() // AIDJKit
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
}

final class PlayQueueStoreTests: XCTestCase {
    private var folder: URL!
    private var file: URL { folder.appendingPathComponent("saved/aidj-queue.json") } // its folder isn't there yet
    private let noon = Date(timeIntervalSince1970: 1_766_318_400)

    override func setUp() { folder = FileManager.default.temporaryDirectory.appendingPathComponent("queue-\(UUID().uuidString)") }
    override func tearDown() { try? FileManager.default.removeItem(at: folder) }

    private func saved() -> PlayQueueStore.Saved {
        var q = queue("ab[c]defgh", .all)
        q.playNext(songs("x"))
        q.remove("e")
        q.clear()
        q.undo()
        return .init(queue: q, position: .init(entry: q.current!.id, seconds: 61.5, takenAt: noon, wasPlaying: true), changedAt: noon)
    }

    /// Everything you can do with a queue. A queue that was read must stand all of it.
    private func use(_ q: PlayQueue) {
        var q = q, dice = Dice(1)
        _ = (q.undoLabel, q.redoLabel, q.original, q.before())
        _ = q.redo()
        while q.undo() != nil {}
        _ = q.redo()
        _ = q.next(.ended)
        _ = q.previous(positionSec: 0)
        if let last = q.upNext().last { q.move(last.id, to: 0); q.remove([last.id]) }
        q.shuffle(using: &dice)
        q.playNext(songs("z"))
        q.addPicks(songs("yz"), as: .drip, asked: q.generation)
        q.blend(songs("w"), like: song("a"), asked: q.generation, using: &dice)
        q.unshuffle()
        q.follow(songs("abcz"), at: 3)
        q.clear()
        q.undo()
        for _ in 0..<5 { _ = q.next(.skipped) }
        XCTAssertEqual(Set(q.list.map(\.id)).count, q.list.count)
    }

    func testReadsBackWhatItSaved() {
        let store = PlayQueueStore(file: file) { XCTFail($0) }
        XCTAssertEqual(store.load(), .init()) // the first launch
        XCTAssertTrue(store.save(saved()))
        XCTAssertEqual(store.load(), saved())
        XCTAssertEqual(PlayQueueStore(file: file).load().queue.redoLabel, "clearing Up next")
        XCTAssertTrue(store.save(.init()))
        XCTAssertEqual(store.load(), .init())
    }

    /// The list as the app's player holds it, until it uses PlayQueue itself.
    func testKeepsTheListOfThePlayer() {
        let store = PlayQueueStore(file: file) { XCTFail($0) }
        let list = zip(songs("abcab"), [nil, .next, .ai, .drip, nil] as [PlayQueue.Source?]).map { (song: $0, source: $1) }
        for mode in PlayQueue.Repeat.allCases {
            let q = PlayQueue(list, at: 2, original: ["b", "a", "c"], repeatMode: mode)
            XCTAssertTrue(store.save(.init(queue: q, changedAt: noon, listAt: noon - 60, owner: "me", more: 154)))
            let read = store.load()
            XCTAssertEqual(read, .init(queue: q, changedAt: noon, listAt: noon - 60, owner: "me", more: 154))
            XCTAssertEqual(read.queue.text, "ab[c]ab")
            XCTAssertEqual(read.queue.sources, [nil, "next", "ai", "drip", nil])
            XCTAssertEqual(read.queue.rows, mode == .all ? "abab" : "ab")
            XCTAssertEqual(read.queue.original?.map(\.song.id), ["b", "a", "c"])
            XCTAssertEqual(read.queue.repeatMode, mode)
            use(read.queue)
        }
        XCTAssertFalse(PlayQueue(list, at: 2).isShuffled)
        XCTAssertTrue(PlayQueue(list, at: 2, original: []).isShuffled) // the page keeps the order itself
        for none in [PlayQueue([], at: 0), PlayQueue(list, at: 5), PlayQueue(list, at: -1)] { XCTAssertNil(none.current) }
    }

    /// What a later version adds may be missing.
    func testReadsAFileWithoutTheNewerFields() throws {
        let store = PlayQueueStore(file: file) { XCTFail($0) }
        store.save(.init(queue: queue("a[b]"), changedAt: noon, listAt: noon, owner: "me", more: 1))
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        var inner = try XCTUnwrap(json["saved"] as? [String: Any])
        for key in ["listAt", "owner", "more"] { XCTAssertNotNil(inner.removeValue(forKey: key)) }
        json["saved"] = inner
        try JSONSerialization.data(withJSONObject: json).write(to: file)
        XCTAssertEqual(store.load(), .init(queue: queue("a[b]"), changedAt: noon))
    }

    /// Bug 2: an old position got a new time on the way, and won from where another device was.
    func testThePositionKeepsItsTimeAndItsSong() {
        let store = PlayQueueStore(file: file)
        for _ in 0..<3 {
            store.save(saved())
            store.save(store.load()) // a relaunch, much later
        }
        XCTAssertEqual(store.load().position?.takenAt, noon)
        XCTAssertEqual(store.load().position?.wasPlaying, true)

        var next = saved()
        _ = next.queue.next(.skipped) // saved before the player said where the new song is
        store.save(next)
        XCTAssertNil(store.load().position)
        XCTAssertEqual(store.load().queue, next.queue)

        next.position = .init(entry: next.queue.current!.id, seconds: .nan, takenAt: noon, wasPlaying: false)
        XCTAssertEqual(next.position?.seconds, 0)
        next.queue.start([LibrarySong(id: "a", title: "", durationSec: .infinity)]) // doesn't stop it from saving
        XCTAssertTrue(store.save(next))
        XCTAssertEqual(store.load().queue, next.queue)
    }

    func testAFileFromANewerAppIsLeftAlone() throws {
        var lines: [String] = []
        let store = PlayQueueStore(file: file) { lines.append($0) }
        store.save(saved())
        let text = try String(contentsOf: file, encoding: .utf8)
        XCTAssertTrue(text.contains(#""version":1"#))
        for newer in [text.replacingOccurrences(of: #""version":1"#, with: #""version":2"#), #"{"version":3,"songs":[]}"#] {
            try newer.write(to: file, atomically: true, encoding: .utf8)
            XCTAssertEqual(store.load(), .init())
            XCTAssertEqual(try String(contentsOf: file, encoding: .utf8), newer)
        }
        XCTAssertEqual(lines.count, 2)
        XCTAssertTrue(lines[0].contains("version 2"))
    }

    func testADamagedFileReadsAsAnEmptyQueue() throws {
        var lines = 0
        let store = PlayQueueStore(file: file) { _ in lines += 1 }
        store.save(saved())
        let whole = try Data(contentsOf: file)
        // Cut off anywhere.
        let lengths = Array(stride(from: 0, to: whole.count, by: 7))
        for length in lengths {
            try whole.prefix(length).write(to: file)
            XCTAssertEqual(store.load(), .init(), "\(length) of \(whole.count) bytes")
        }
        XCTAssertEqual(lines, lengths.count)
        for text in ["null", "[]", "{}", #"{"version":"1"}"#, #"{"version":1}"#, #"{"version":1,"saved":{"queue":null}}"#] {
            try Data(text.utf8).write(to: file)
            XCTAssertEqual(store.load(), .init(), text)
        }
        // Not a file at all.
        try FileManager.default.removeItem(at: file)
        try FileManager.default.createDirectory(at: file, withIntermediateDirectories: true)
        XCTAssertEqual(store.load(), .init())
        XCTAssertFalse(store.save(saved()))
    }

    /// It reads well, but the numbers can't be right.
    func testNumbersThatDontFitAreRefused() throws {
        let store = PlayQueueStore(file: file)
        store.save(saved())
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        func change(_ key: String, _ value: Any) throws -> PlayQueueStore.Saved {
            var root = root, all = root["saved"] as! [String: Any], q = all["queue"] as! [String: Any]
            q[key] = value
            all["queue"] = q
            root["saved"] = all
            try JSONSerialization.data(withJSONObject: root).write(to: file)
            return store.load()
        }
        XCTAssertEqual(try change("at", 2).queue, saved().queue)
        let list = try XCTUnwrap(((root["saved"] as? [String: Any])?["queue"] as? [String: Any])?["list"] as? [[String: Any]])
        for (key, value) in [("at", -1), ("at", 99), ("at", Int.max), ("top", -1), ("top", 3), ("lastId", 2), ("lastId", Int.max),
                             ("generation", -1), ("generation", Int.max), ("repeatMode", "sometimes"),
                             ("list", []), ("list", list + [list[0]])] as [(String, Any)] {
            XCTAssertEqual(try change(key, value), .init(), key)
        }
        // A source only a newer build knows: the song stays.
        var odd = list
        odd[1]["source"] = "neighbour"
        XCTAssertEqual(try change("list", odd).queue.list.map(\.song.id), saved().queue.list.map(\.song.id))
    }

    func testRandomDamageNeverCrashes() throws {
        let store = PlayQueueStore(file: file)
        store.save(saved())
        let whole = try Data(contentsOf: file)
        let digits = whole.indices.filter { (48...57).contains(whole[$0]) }
        var dice = Dice(11), read = 0
        for round in 0..<500 {
            var data = whole
            for _ in 0..<Int.random(in: 1...3, using: &dice) {
                if round % 3 == 0 {
                    data[Int.random(in: 0..<data.count, using: &dice)] = UInt8.random(in: 0...255, using: &dice)
                } else { // another number: that still reads as JSON
                    data[digits.randomElement(using: &dice)!] = UInt8.random(in: 48...57, using: &dice)
                }
            }
            try data.write(to: file)
            let queue = store.load().queue
            if queue != PlayQueue() { read += 1 }
            use(queue)
        }
        XCTAssertGreaterThan(read, 100) // or this proves little
    }

    /// The app can be closed in the middle of a save, or read while another one writes.
    func testTheFileIsReplacedInOneGo() {
        let store = PlayQueueStore(file: file) { XCTFail($0) }
        var small = PlayQueue(), large = PlayQueue()
        small.start(songs("a"))
        large.start((0..<400).map { LibrarySong(id: "\($0)", title: "Song \($0)", artist: "Somebody") })
        store.save(.init(queue: small))
        let done = expectation(description: "written")
        DispatchQueue.global().async {
            for i in 0..<60 { store.save(.init(queue: i % 2 == 0 ? large : small)) }
            done.fulfill()
        }
        for _ in 0..<150 {
            let count = store.load().queue.list.count
            XCTAssertTrue(count == 1 || count == 400, "\(count) songs")
        }
        wait(for: [done], timeout: 60)
    }
}
