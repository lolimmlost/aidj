import XCTest
@testable import AIDJKit

/// When each word of a synced line is sung.
final class SungLineTests: XCTestCase {
    private func lyrics(_ lines: [(Double, String)]) -> Lyrics { Lyrics(synced: lines.map { LyricLine(time: $0.0, text: $0.1) }) }

    func testLongWordsTakeLonger() throws {
        let line = try XCTUnwrap(lyrics([(10, "Blue umbrella on the table"), (20, "Next")]).sung().first)
        XCTAssertEqual(line.words.map(\.text), ["Blue", "umbrella", "on", "the", "table"])
        XCTAssertEqual(line.start, 10)
        let gaps = zip(line.words.dropFirst(), line.words).map { $0.at - $1.at }
        XCTAssertEqual(gaps[1], 3 * gaps[0], accuracy: 0.001)
        // At a singer's pace, not stretched over all the time there is, and gone a while after.
        XCTAssertLessThan(line.words[4].at, 12.5)
        XCTAssertLessThan(line.end, 15)
    }

    func testAQuickLineIsDoneWhenTheNextOneComes() throws {
        let line = try XCTUnwrap(lyrics([(10, "one two three four five six seven eight nine ten"), (11.5, "Next")]).sung().first)
        XCTAssertLessThan(line.words[9].at, 11.5)
        XCTAssertEqual(line.end, 11.5)
        XCTAssertEqual(line.words.map(\.at), line.words.map(\.at).sorted())
    }

    func testBreaksAreNoLines() {
        let lines = lyrics([(1, "First"), (4, ""), (9, "♪"), (12, "Last")]).sung()
        XCTAssertEqual(lines.map(\.number), [0, 3])
        XCTAssertLessThanOrEqual(lines[0].end, 4)
        XCTAssertEqual(lyrics([]).sung(), [])
    }

    func testWordsLandOnTheBeat() {
        let beat = (period: 60 / 120.0, at: 0.1)
        for line in lyrics([(10, "Walking down the river in the evening light"), (14.03, "Nobody is home"), (18, "And we go go go go go go go go"), (19.6, "End")]).sung(beat: beat) {
            for w in line.words {
                let x = (w.at - beat.at) / 0.125
                XCTAssertEqual(x, x.rounded(), accuracy: 0.001, w.text)
            }
            for (a, b) in zip(line.words, line.words.dropFirst()) { XCTAssertGreaterThan(b.at, a.at) }
        }
    }

    func testTooQuickForTheBeatStaysAsItIs() throws {
        let line = try XCTUnwrap(lyrics([(10, "a b c d e f g h i j k l m n o p q r s t"), (11, "End")]).sung(beat: (0.9, 0)).first)
        XCTAssertLessThan(line.words[19].at, 11)
    }

    func testOtherScripts() {
        XCTAssertGreaterThan(lyrics([(1, "今日はとても良い天気です")]).sung()[0].words.count, 2)
        XCTAssertEqual(lyrics([(1, "Où étais-tu cet été ?")]).sung()[0].words.map(\.text), ["Où", "étais-tu", "cet", "été"])
        XCTAssertEqual(lyrics([(1, "Oh-oh-oh-oh, my ex-wife")]).sung()[0].words.map(\.text), ["Oh-", "oh-", "oh-", "oh,", "my", "ex-wife"])
        XCTAssertEqual(Lyrics.syllables("été"), 2)
        XCTAssertEqual(Lyrics.syllables("table"), 2)
        XCTAssertEqual(Lyrics.syllables("time"), 1)
        XCTAssertEqual(Lyrics.syllables("rhythm"), 1)
    }
}
