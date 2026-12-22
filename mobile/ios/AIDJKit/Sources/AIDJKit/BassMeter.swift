import Accelerate
import Foundation

/// How hard the bass pushes right now, for the wave around the record: 0 is the thin
/// rim between hits, 1 a full swell. Bass only: nothing above `topHz` moves it.
///
/// It goes by the song's own recent loudest bass, so a quiet song moves as much as a
/// loud one, and by what stands out from the bass already sounding, so a held note
/// eases off instead of keeping the wave open.
public final class BassMeter {
    /// The highest frequency that counts, in Hz (kick and sub sit below about 120).
    public var topHz: Double = 115
    /// How long a swell takes to fall back: after this many seconds a third of it is left.
    public var fall: Double = 0.24
    public private(set) var level: Double = 0

    private static let n = 2048
    private static let bins = 24
    /// Bass quieter than this (about -24 dBFS) counts as quiet, not as the song's loudest.
    private static let quietest = 0.06
    /// Seconds for the remembered loudest bass to halve (a breakdown, a quieter song).
    private static let forget = 12.0
    /// How fast the wave opens on a hit.
    private static let rise = 0.03

    /// A windowed cosine and sine per low bin: only the bass is measured, no full FFT.
    private let cosines: [[Float]]
    private let sines: [[Float]]
    private var loudest = BassMeter.quietest
    private var steady = 0.0
    private var lastTime: Double?

    public init() {
        let n = Self.n
        let turn: Double = 2 * Double.pi / Double(n)
        let window: [Double] = (0..<n).map { i in 0.5 - 0.5 * cos(turn * Double(i)) }
        func table(_ wave: (Double) -> Double) -> [[Float]] {
            (1...Self.bins).map { k -> [Float] in
                let step: Double = turn * Double(k)
                return (0..<n).map { i -> Float in Float(window[i] * wave(step * Double(i))) }
            }
        }
        cosines = table { cos($0) }
        sines = table { sin($0) }
    }

    /// Feed the newest window (the last 2048 samples are used) at time `t` in seconds.
    @discardableResult
    public func process(_ samples: [Float], sampleRate: Double, at t: Double) -> Double {
        guard samples.count >= Self.n, sampleRate > 0 else { return rest(at: t) }
        let dt = step(t)
        let amp = amplitude(samples, sampleRate)
        loudest = max(amp, loudest * pow(0.5, dt / Self.forget), Self.quietest)
        let now = amp / loudest
        steady += (now - steady) * (1 - exp(-dt / 0.6))
        move(to: (now - 0.6 * steady) * 1.4 - 0.05, dt)
        return level
    }

    /// No sound (paused, AirPlay, HLS): the wave settles to its rim.
    @discardableResult
    public func rest(at t: Double) -> Double {
        let dt = step(t)
        steady *= exp(-dt / 0.6)
        move(to: 0, dt)
        return level
    }

    private func step(_ t: Double) -> Double {
        defer { lastTime = t }
        return lastTime.map { min(0.1, max(0.001, t - $0)) } ?? 1.0 / 60
    }

    private func move(to target: Double, _ dt: Double) {
        let goal = min(1, max(0, target))
        level += (goal - level) * (1 - exp(-dt / (goal > level ? Self.rise : max(0.02, fall))))
        if level < 0.002 { level = 0 }
    }

    /// The level of everything up to `topHz`, as the amplitude of a sine that loud (0...1).
    private func amplitude(_ samples: [Float], _ sampleRate: Double) -> Double {
        let n = Self.n
        let top = topHz / (sampleRate / Double(n))
        var energy = 0.0
        samples.withUnsafeBufferPointer { all in
            let x = all.baseAddress! + (all.count - n)
            for k in 1...Self.bins {
                // The last bin counts in part, so moving `topHz` a little changes a little.
                let weight = min(1, max(0, top - Double(k) + 0.5))
                guard weight > 0 else { break }
                var re: Float = 0, im: Float = 0
                vDSP_dotpr(x, 1, cosines[k - 1], 1, &re, vDSP_Length(n))
                vDSP_dotpr(x, 1, sines[k - 1], 1, &im, vDSP_Length(n))
                energy += weight * Double(re * re + im * im)
            }
        }
        // A sine spreads over three bins of this window (1 + 1/4 + 1/4 of its energy).
        return (energy / 1.5).squareRoot() * 4 / Double(n)
    }
}
