import Accelerate
import Foundation

/// What the native visualizer reacts to, one frame at a time: a level (0...1) per
/// band and whether the band was just hit. Bands: sub, kick, snare, vocal, hats.
public struct Bands: Equatable {
    public static let names = ["sub", "kick", "snare", "vocal", "hats"]
    public var level: [Float] = Array(repeating: 0, count: 5)
    public var hit: [Bool] = Array(repeating: false, count: 5)
    public init() {}

    public var sub: Float { level[0] }
    public var kick: Float { level[1] }
    public var snare: Float { level[2] }
    public var vocal: Float { level[3] }
    public var hats: Float { level[4] }
}

/// Splits a mono window of what plays into five bands with an FFT. A simple split
/// for drawing, not the web's tuned detector (components/visualizer/bands.ts):
/// a hit is a band jumping well above its own recent average.
public final class BandMeter {
    /// Hz ranges: sub, kick, snare crack, vocal, hats.
    public static let ranges: [(Double, Double)] = [(20, 60), (60, 130), (2000, 4000), (300, 2000), (6000, 14000)]

    private let n = 2048
    private let log2n: vDSP_Length = 11
    private let setup: FFTSetup
    private var window: [Float]
    private var average: [Float] = Array(repeating: 0, count: 5)
    private var lastHit: [Double] = Array(repeating: -1, count: 5)
    public private(set) var bands = Bands()

    public init() {
        setup = vDSP_create_fftsetup(log2n, FFTRadix(kFFTRadix2))!
        window = [Float](repeating: 0, count: n)
        vDSP_hann_window(&window, vDSP_Length(n), Int32(vDSP_HANN_NORM))
    }

    deinit { vDSP_destroy_fftsetup(setup) }

    /// Feed the newest window (the last 2048 samples are used) at time `t` in seconds.
    @discardableResult
    public func process(_ samples: [Float], sampleRate: Double, at t: Double) -> Bands {
        guard samples.count >= n, sampleRate > 0 else { return decay() }
        let half = n / 2
        var input = Array(samples.suffix(n))
        vDSP_vmul(input, 1, window, 1, &input, 1, vDSP_Length(n))
        var real = [Float](repeating: 0, count: half)
        var imag = [Float](repeating: 0, count: half)
        var mags = [Float](repeating: 0, count: half)
        real.withUnsafeMutableBufferPointer { rp in
            imag.withUnsafeMutableBufferPointer { ip in
                var split = DSPSplitComplex(realp: rp.baseAddress!, imagp: ip.baseAddress!)
                input.withUnsafeBufferPointer { wp in
                    wp.baseAddress!.withMemoryRebound(to: DSPComplex.self, capacity: half) {
                        vDSP_ctoz($0, 2, &split, 1, vDSP_Length(half))
                    }
                }
                vDSP_fft_zrip(setup, &split, 1, log2n, FFTDirection(FFT_FORWARD))
                vDSP_zvmags(&split, 1, &mags, 1, vDSP_Length(half))
            }
        }
        let binHz = sampleRate / Double(n)
        for (b, r) in Self.ranges.enumerated() {
            let lo = max(1, Int(r.0 / binHz)), hi = min(half - 1, max(lo, Int(r.1 / binHz)))
            var peak: Float = 0
            for i in lo...hi { peak = max(peak, mags[i]) }
            // A full-scale sine peaks near (n/2)^2 * 4 here; map -70...0 dB to 0...1.
            let db = 10 * log10(max(peak, 1e-12) / Float(n * n))
            let target = max(0, min(1, (db + 70) / 70))
            // Quick to rise, slower to fall, so shapes swell on a hit and settle.
            let prev = bands.level[b]
            bands.level[b] = target > prev ? prev + (target - prev) * 0.6 : prev + (target - prev) * 0.15
            // A hit: well above the band's recent average, and not right after the last one.
            let jumped = target > 0.25 && target > average[b] * 1.25 + 0.06
            bands.hit[b] = jumped && t - lastHit[b] > 0.12
            if bands.hit[b] { lastHit[b] = t }
            average[b] = average[b] * 0.9 + target * 0.1
        }
        return bands
    }

    /// No sound (paused, AirPlay, HLS): everything settles to still.
    @discardableResult
    public func decay() -> Bands {
        for b in 0..<5 { bands.level[b] *= 0.85; bands.hit[b] = false; average[b] *= 0.9 }
        return bands
    }
}
