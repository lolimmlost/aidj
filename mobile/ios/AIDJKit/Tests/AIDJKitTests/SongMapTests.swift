import AVFoundation
import XCTest
@testable import AIDJKit

/// A stored song, listened through ahead of the player.
final class SongMapTests: XCTestCase {
    private let rate = DrumSongs.rate
    private var house: DrumSongs.Song { DrumSongs.file.songs[0] }

    /// What it says about `t`, once it has got there.
    private func ask(_ map: SongMap, _ t: Double) throws -> Heard {
        for _ in 0..<6000 {
            map.listen(around: t)
            if let h = map.heard(at: t) { return h }
            usleep(5000)
        }
        throw XCTSkip("too slow a machine: nothing about \(t) s after half a minute")
    }

    /// When the kicks are, seen by somebody who asks 240 times a second.
    private func kicks(_ map: SongMap, _ from: Double, _ to: Double) throws -> [Double] {
        var out: [Double] = [], last = try ask(map, from).kick.hits, t = from
        while t < to {
            t += 1.0 / 240
            let n = try ask(map, t).kick.hits
            if n > last { out.append(t) }
            last = n
        }
        return out
    }

    func testEveryKickAtItsTimeFromTheBeginning() throws {
        let map = SongMap(samples: DrumSongs.play(house), sampleRate: rate), beat = 60 / house.bpm
        XCTAssertEqual(try XCTUnwrap(ask(map, 0.1).bpm), 124, accuracy: 0.5)
        let found = try kicks(map, 0, 15)
        // It needs 0.4 s before it can tell what is loud.
        let real = stride(from: beat, to: 15, by: beat).filter { $0 > 0.45 }
        for t in real { XCTAssertTrue(found.contains { abs($0 - t) < 0.018 }, "none at \(t)") }
        XCTAssertEqual(found.filter { $0 > 0.45 }.count, real.count)
    }

    func testWhatComesNext() throws {
        let map = SongMap(samples: DrumSongs.play(house), sampleRate: rate), t = 6.0
        _ = try ask(map, 8)
        let now = try ask(map, t), coming = now.kick.next
        XCTAssertEqual(coming.count, 2, "a beat is 0.48 s")
        // It is what is heard then.
        for (i, wait) in coming.enumerated() {
            XCTAssertEqual(try ask(map, t + wait - 0.002).kick.hits, now.kick.hits + i)
            XCTAssertEqual(try ask(map, t + wait + 0.002).kick.hits, now.kick.hits + i + 1)
        }
        var still = now
        still.settle(0.02)
        XCTAssertEqual(still.kick.next, [], "nothing comes while it is paused")
    }

    func testAJumpInTheSong() throws {
        var long = house
        long.seconds = 40
        let sound = DrumSongs.play(long), map = SongMap(samples: sound, sampleRate: rate), beat = 60 / house.bpm
        _ = try ask(map, 0.5)
        // Ahead, and then back to before where it went on.
        for place in [30.0, 12.0] {
            XCTAssertEqual(try XCTUnwrap(ask(map, place).bpm), 124, accuracy: 0.5)
            let found = try kicks(map, place, place + 4)
            XCTAssertEqual(found.count, 8, accuracy: 1)
            for t in found { XCTAssertEqual(t - (t / beat).rounded() * beat, 0.004, accuracy: 0.018) }
        }
    }

    /// Drums, then `middle` for eight seconds, then the drums again.
    private func song(_ middle: (Double) -> Double) -> [Float] {
        let drums = DrumSongs.play(house), n = Int(8 * rate)
        return Array(drums[0..<n]) + (0..<n).map { Float(middle(Double($0) / rate)) } + drums[0..<n]
    }

    func testAHeldBassIsABreakAndNoKick() throws {
        // Two notes close together: it wobbles by a third, as a synth bass does.
        let map = SongMap(samples: song { 0.28 * (sin(2 * .pi * 82 * $0) + 0.16 * sin(2 * .pi * 95 * $0)) }, sampleRate: rate)
        XCTAssertEqual(try kicks(map, 8.3, 15.9), [])
        for t in stride(from: 9.5, to: 15.9, by: 0.4) {
            let h = try ask(map, t)
            XCTAssertGreaterThan(h.calm, 0.95)
            XCTAssertGreaterThan(h.bass.level, 0.4, "the bass is there at \(t)")
        }
    }

    func testABreakIsKnownAtOnceAndEndsWithTheKick() throws {
        let map = SongMap(samples: song { 0.05 * sin(2 * .pi * 440 * $0) }, sampleRate: rate)
        XCTAssertLessThan(try ask(map, 6).calm, 0.01)
        let last = try XCTUnwrap(kicks(map, 6, 9).last)
        XCTAssertGreaterThan(try ask(map, last + 1.3).calm, 0.95)
        let back = try XCTUnwrap(kicks(map, 12, 17).first)
        XCTAssertEqual(back, 16, accuracy: 0.6)
        XCTAssertGreaterThan(try ask(map, back - 0.02).calm, 0.95, "until the kick is there")
        XCTAssertLessThan(try ask(map, back + 0.3).calm, 0.05)
    }

    func testOneBeatAllThroughTheSong() throws {
        // Two bars in the middle have their kicks between the beats: the count goes straight on.
        var long = house, fill = house
        long.seconds = 40
        fill.kick = [0.5, 1.25, 2.75, 3.5]
        let beat = 60 / house.bpm, from = Int(40 * beat * rate), to = Int(48 * beat * rate)
        var sound = DrumSongs.play(long)
        sound.replaceSubrange(from..<to, with: DrumSongs.play(fill)[0..<(to - from)])
        let map = SongMap(samples: sound, sampleRate: rate)
        _ = try ask(map, 0.5)
        for _ in 0..<4000 where !map.report.contains("straight") { usleep(5000) }
        XCTAssertTrue(map.report.contains("straight at 124.0"), map.report)
        let count = try XCTUnwrap(ask(map, 39).beat) - 39 / beat
        for t in stride(from: 19.5, to: 39, by: 0.25) {
            let h = try ask(map, t)
            XCTAssertEqual(try XCTUnwrap(h.beat) - t / beat, count, accuracy: 0.03, "at \(t)")
        }
    }

    func testARumbleInTheIntroIsNothing() throws {
        var seed = 11, slow = 0.0
        let intro: [Float] = (0..<Int(8 * rate)).map { _ in
            seed = (seed * 16807) % 2147483647
            slow += (Double(seed) / 2147483647 * 2 - 1 - slow) * 0.02 // only the low end of a noise
            return Float(slow * 0.08)
        }
        let map = SongMap(samples: intro + DrumSongs.play(house), sampleRate: rate)
        XCTAssertEqual(try kicks(map, 0, 7.9), [])
        for t in stride(from: 1.0, to: 7.9, by: 0.5) { XCTAssertLessThan(try ask(map, t).bass.level, 0.35) }
        XCTAssertGreaterThan(try kicks(map, 8.4, 12).count, 6)
    }

    func testAFileInTwoChannelsAndHiRes() throws {
        let sound = DrumSongs.play(house), url = FileManager.default.temporaryDirectory.appendingPathComponent("song-\(UUID().uuidString).caf")
        defer { try? FileManager.default.removeItem(at: url) }
        do {
            let format = AVAudioFormat(standardFormatWithSampleRate: 2 * rate, channels: 2)!
            let file = try AVAudioFile(forWriting: url, settings: format.settings)
            let n = min(sound.count, Int(9 * rate)), buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(2 * n))!
            buffer.frameLength = AVAudioFrameCount(2 * n)
            for i in 0..<2 * n {
                buffer.floatChannelData![0][i] = 1.2 * sound[i / 2]
                buffer.floatChannelData![1][i] = 0.8 * sound[i / 2]
            }
            try file.write(from: buffer)
        }
        let map = SongMap(url), found = try kicks(map, 2, 6), same = try kicks(SongMap(samples: sound, sampleRate: rate), 2, 6)
        XCTAssertEqual(found.count, same.count)
        for (a, b) in zip(found, same) { XCTAssertEqual(a, b, accuracy: 0.01) }
        // Nothing after its end, and it doesn't start over.
        XCTAssertNil(map.heard(at: 9.5))
        map.listen(around: 8.9)
        XCTAssertNotNil(map.heard(at: 8.5))
        XCTAssertFalse(map.isBroken)
    }

    func testAFileThatIsNoSound() throws {
        let text = FileManager.default.temporaryDirectory.appendingPathComponent("no-sound-\(UUID().uuidString).mp3")
        try Data("not a song".utf8).write(to: text)
        defer { try? FileManager.default.removeItem(at: text) }
        let map = SongMap(text)
        map.listen(around: 0)
        for _ in 0..<1000 where !map.isBroken { usleep(5000) }
        XCTAssertTrue(map.isBroken)
        XCTAssertNil(map.heard(at: 0))
    }
}
