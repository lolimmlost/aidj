import AVFoundation
import Foundation

/// A whole song in memory, two channels of 16 bits: 10 MB a minute. The audio thread reads it, so nothing in it changes
/// once it is there.
public final class LabSound: @unchecked Sendable {
    public let sampleRate: Double
    /// In samples of one channel.
    public let count: Int
    /// Left, right, left, right.
    let samples: UnsafeMutablePointer<Int16>
    public var seconds: Double { Double(count) / sampleRate }

    /// `fill` writes the samples and says how many there really were.
    init(sampleRate: Double, atMost: Int, fill: (UnsafeMutablePointer<Int16>) throws -> Int) rethrows {
        self.sampleRate = sampleRate
        let room = max(1, atMost) * 2, p = UnsafeMutablePointer<Int16>.allocate(capacity: room)
        p.initialize(repeating: 0, count: room)
        do { count = min(atMost, try fill(p)) } catch { p.deallocate(); throw error }
        samples = p
    }

    /// Two channels as they are, for tests.
    convenience init(sampleRate: Double, left: [Int16], right: [Int16]) {
        self.init(sampleRate: sampleRate, atMost: left.count) { p in
            for i in left.indices { p[2 * i] = left[i]; p[2 * i + 1] = right[i] }
            return left.count
        }
    }

    deinit { samples.deallocate() }

    public struct Unreadable: Error {}

    /// The song in a file. Hi-res songs come out at 48 or 44.1 kHz.
    public convenience init(_ url: URL, isCancelled: () -> Bool = { false }) throws {
        let file = try AVAudioFile(forReading: url), from = file.processingFormat
        guard file.length > 0, from.sampleRate > 0, from.channelCount > 0 else { throw Unreadable() }
        let by = max(1, (from.sampleRate / 48000).rounded(.up)), rate = from.sampleRate / by
        let piece: AVAudioFrameCount = 1 << 16
        guard let to = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: from.channelCount, interleaved: false),
              let raw = AVAudioPCMBuffer(pcmFormat: from, frameCapacity: piece), let out = AVAudioPCMBuffer(pcmFormat: to, frameCapacity: piece) else { throw Unreadable() }
        let convert = by > 1 ? AVAudioConverter(from: from, to: to) : nil
        if by > 1, convert == nil { throw Unreadable() }
        // MP3s may turn out a little longer than they say.
        let room = Int(Double(file.length) / by) + 48000
        try self.init(sampleRate: rate, atMost: room) { p in
            var n = 0
            func keep(_ b: AVAudioPCMBuffer) {
                guard let data = b.floatChannelData else { return }
                let l = data[0], r = data[b.format.channelCount > 1 ? 1 : 0], some = min(Int(b.frameLength), room - n)
                for i in 0..<max(0, some) {
                    p[2 * (n + i)] = Int16(max(-32768, min(32767, (l[i] * 32768).rounded())))
                    p[2 * (n + i) + 1] = Int16(max(-32768, min(32767, (r[i] * 32768).rounded())))
                }
                n += max(0, some)
            }
            func more() -> Bool { // false at the end
                raw.frameLength = 0
                return file.framePosition < file.length && (try? file.read(into: raw, frameCount: piece)) != nil && raw.frameLength > 0
            }
            if let convert {
                var ended = false
                while !ended {
                    if isCancelled() { throw CancellationError() }
                    var failure: NSError?
                    let status = convert.convert(to: out, error: &failure) { _, state in
                        guard more() else { state.pointee = .endOfStream; return nil }
                        state.pointee = .haveData
                        return raw
                    }
                    keep(out)
                    if status == .error { throw failure ?? Unreadable() }
                    ended = status == .endOfStream || out.frameLength == 0
                }
            } else {
                while more() {
                    if isCancelled() { throw CancellationError() }
                    keep(raw)
                }
            }
            guard n > 0 else { throw Unreadable() }
            return n
        }
    }

    /// Both channels as one, from `t0` to `t1` seconds, and when that part really begins.
    func mono(from t0: Double, to t1: Double) -> (x: [Float], from: Double) {
        let a = max(0, min(count, Int((t0 * sampleRate).rounded(.down)))), b = max(a, min(count, Int((t1 * sampleRate).rounded(.up))))
        return ((a..<b).map { (Float(samples[2 * $0]) + Float(samples[2 * $0 + 1])) / 65536 }, Double(a) / sampleRate)
    }
}
