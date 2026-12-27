import XCTest
@testable import AIDJKit

/// The words of the lyrics in a made-up voice: a buzz for every syllable.
final class WordTimesTests: XCTestCase {
    private let rate = 22050.0

    /// `at`: when each syllable begins, how long it is held and its pitch.
    private func voice(_ syllables: [(at: Double, long: Double, hz: Double)], seconds: Double) -> [Float] {
        var out = [Float](repeating: 0, count: Int(seconds * rate))
        for s in syllables {
            for i in Int(s.at * rate)..<min(out.count, Int((s.at + s.long) * rate)) {
                let t = Double(i) / rate - s.at, shape = min(1, t / 0.012) * min(1, (s.long - t) / 0.03)
                var v = 0.0
                for k in 1...12 { v += sin(2 * .pi * s.hz * Double(k) * t) / Double(k) }
                out[i] += Float(0.2 * shape * v)
            }
        }
        return out
    }

    func testQuickWordsAndAHeldOne() {
        // As in many songs: four quick words, the last one held, a breath, and once more. The lyrics are 0.2 s early.
        var sung: [(at: Double, long: Double, hz: Double)] = [], wanted: [Double] = []
        for start in [2.2, 3.7] { for (i, d) in [0.0, 0.16, 0.32, 0.48].enumerated() { sung.append((start + d, i == 3 ? 0.8 : 0.13, [220, 247, 262, 196][i])); wanted.append(start + d) } }
        let lyrics = Lyrics(synced: [LyricLine(time: 2.0, text: "Take it all home, take it all home"), LyricLine(time: 7, text: "End")])
        sung.append((7.2, 0.4, 220))
        let found = WordTimes(voice: voice(sung, seconds: 9), sampleRate: rate).match(lyrics.toHear)
        XCTAssertEqual(found.count, 2)
        for (a, b) in zip(found[0], wanted) { XCTAssertEqual(a, b, accuracy: 0.05) }
        XCTAssertEqual(found[1][0], 7.2, accuracy: 0.05)
        let lines = lyrics.sung(heard: found)
        XCTAssertEqual(lines[0].words.map(\.at), found[0])
        XCTAssertLessThanOrEqual(lines[0].end, lines[1].start)
        XCTAssertEqual(lyrics.sung(heard: [[1]]), lyrics.sung(), "an answer for other lyrics is no answer")
    }

    func testOnlyAPartOfTheSong() {
        // The voice from 10 s on: the second line is in it, the first and the last aren't.
        let lyrics = Lyrics(synced: [LyricLine(time: 4, text: "Long ago"), LyricLine(time: 13, text: "Here we go"), LyricLine(time: 17, text: "Much later")])
        let part = voice([(3.1, 0.2, 220), (3.4, 0.2, 262), (3.7, 0.6, 196)], seconds: 8)
        let found = WordTimes(voice: part, sampleRate: rate).match(lyrics.toHear, from: 10, seconds: 8)
        XCTAssertEqual(found.map(\.count), [0, 3, 0])
        for (a, b) in zip(found[1], [13.1, 13.4, 13.7]) { XCTAssertEqual(a, b, accuracy: 0.05) }
        // The others are guessed as long as they aren't known.
        let lines = lyrics.sung(heard: found)
        XCTAssertEqual(lines.count, 3)
        XCTAssertEqual(lines[0], lyrics.sung()[0])
        XCTAssertEqual(lines[1].words.map(\.at), found[1])
    }

    func testNoSampleIsLostBetweenTwoPieces() {
        // The voice comes in pieces, and the first is seldom an even number of samples long.
        var voice = SongVoice.Halved(0), next: Float = 0
        for piece in [727, 4096, 4096, 1, 4096] { for _ in 0..<piece { voice.add(next); next += 1 } }
        XCTAssertEqual(voice.samples.count, 13016 / 2)
        for (i, x) in voice.samples.enumerated() where x != Float(2 * i) + 0.5 { return XCTFail("sample \(i) is \(x)") }
    }

    func testSilenceAndNoFile() {
        let lyrics = Lyrics(synced: [LyricLine(time: 1, text: "Hello there"), LyricLine(time: 3, text: "Again")])
        let found = WordTimes(voice: [Float](repeating: 0, count: Int(5 * rate)), sampleRate: rate).match(lyrics.toHear)
        XCTAssertEqual(found.map(\.count), [2, 1])
        XCTAssertEqual(WordTimes(voice: [], sampleRate: rate).match(lyrics.toHear).count, 2)
        XCTAssertNil(SongVoice.of(URL(fileURLWithPath: "/nothing.mp3")))
    }
}
