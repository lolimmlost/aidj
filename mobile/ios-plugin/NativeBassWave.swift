import SwiftUI
import UIKit

/*
 * The bass wave: Now Playing's cover as a spinning record, with a filled purple wave
 * around it that swells out on each bass hit and falls back to a thin rim. The wave
 * turns slowly against the record, so the two read as separate layers. On and off from
 * the ⋯ menu; the full-screen Paint visualizer is separate.
 *
 * Built one element at a time. This is the first: bass only (sub and kick), as one
 * pump, measured by BassMeter (AIDJKit) from the same sound the visualizers get.
 *
 * No sound data over AirPlay or for HLS streams: the wave then rests at its rim, as it
 * does while paused. With Reduce Motion on, nothing moves.
 */

/// What the tuning sheet sets, kept on the phone.
enum WaveSettings {
    static let onKey = "aidj.wave.on"
    static let swellKey = "aidj.wave.swell", fallKey = "aidj.wave.fall", topKey = "aidj.wave.topHz"
    // Tuned on the phone by ear and eye (2026-12-21).
    /// How far a full swell reaches out from the record, as a part of the record's radius.
    static let swell = 0.31
    static let fall = 0.24
    static let topHz = 115.0
}

/// Sound in, the wave's level and the two rotations out. On the main thread.
@available(iOS 15.0, *)
final class WaveMotion: ObservableObject {
    private let meter = BassMeter()
    private let start = Date()
    private var lastDraw: Date?
    /// 0 stopped ... 1 at speed: the record starts and stops like one, not at once.
    private var speed = 0.0
    /// Degrees.
    private(set) var recordTurn = 0.0
    private(set) var waveTurn = 0.0
    var level: Double { meter.level }

    func tune(fall: Double, topHz: Double) {
        meter.fall = fall
        meter.topHz = topHz
    }

    func attach() {
        NativeAudioPlugin.shared?.setWaveFeed(self) { [weak self] samples, sampleRate in
            self?.hear(samples, sampleRate)
        }
    }

    func detach() {
        NativeAudioPlugin.shared?.setWaveFeed(self, nil)
        demoTimer?.invalidate()
        demoTimer = nil
    }

    private func hear(_ samples: [Float], _ sampleRate: Double) {
        let t = Date().timeIntervalSince(start)
        if sampleRate > 0 { meter.process(samples, sampleRate: sampleRate, at: t) } else { meter.rest(at: t) }
    }

    /// Turns both by the time since the last drawn frame. `barSec`: one turn of the record.
    func turn(to now: Date, playing: Bool, barSec: Double) {
        let dt = lastDraw.map { min(0.1, max(0, now.timeIntervalSince($0))) } ?? 0
        lastDraw = now
        speed += ((playing ? 1 : 0) - speed) * (1 - exp(-dt / 0.35))
        recordTurn = (recordTurn + 360 * dt / barSec * speed).truncatingRemainder(dividingBy: 360)
        waveTurn = (waveTurn - 360 * dt / 12 * speed).truncatingRemainder(dividingBy: 360)
    }

    private var demoTimer: Timer?

    /// Development only: kicks at 120 BPM under a voice and hats, so the wave can be
    /// checked (and seen to ignore the voice and hats) without anything playing.
    func attachDemo() {
        let sr = 44100.0
        demoTimer = Timer.scheduledTimer(withTimeInterval: 1 / 60, repeats: true) { [weak self] _ in
            guard let self else { return }
            let now = Date().timeIntervalSince(self.start)
            var x = [Float](repeating: 0, count: 2048)
            for i in 0..<2048 {
                let t: Double = now - Double(2047 - i) / sr
                let beat: Double = max(0, t).truncatingRemainder(dividingBy: 0.5)
                let turns: Double = 50 * beat + 2.4 * (1 - exp(-25 * beat))
                let kick: Double = 0.7 * exp(-14 * beat) * sin(2 * Double.pi * turns)
                let voice: Double = 0.2 * sin(2 * Double.pi * 440 * t)
                let hats: Double = 0.1 * sin(2 * Double.pi * 9000 * t)
                x[i] = Float(kick + voice + hats)
            }
            self.hear(x, sr)
        }
    }
}

/// The record with the wave behind it, in the square the cover would take.
@available(iOS 15.0, *)
struct WaveRecord: View {
    let art: URL?
    let image: UIImage?
    let playing: Bool
    /// The song's tempo: the record turns once a bar, as on the web.
    let bpm: Double?
    let size: CGFloat
    /// Development only: drive it with a made-up beat.
    var demo = false

    @StateObject private var motion = WaveMotion()
    @AppStorage(WaveSettings.swellKey) private var swell = WaveSettings.swell
    @AppStorage(WaveSettings.fallKey) private var fall = WaveSettings.fall
    @AppStorage(WaveSettings.topKey) private var topHz = WaveSettings.topHz
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Paused and settled: nothing left to draw.
    @State private var resting = false

    /// Smaller than the cover: at the tuned swell only the biggest hits reach past its square.
    private var record: CGFloat { size * 0.8 }
    private var barSec: Double {
        guard let bpm, bpm > 0 else { return 1.8 } // the web record's speed without a tempo
        return 240 / min(200, max(60, bpm))
    }

    var body: some View {
        TimelineView(.animation(paused: reduceMotion || resting)) { tl in
            let level = frame(at: tl.date)
            ZStack {
                BassWaveShape(level: level, swell: swell)
                    .fill(gradient)
                    .frame(width: record, height: record)
                    .rotationEffect(.degrees(motion.waveTurn))
                    .accessibilityHidden(true)
                RecordDisc(art: art, image: image, size: record, turn: motion.recordTurn)
                    .scaleEffect(1 - 0.02 * level) // dips on the kick
            }
        }
        .frame(width: size, height: size)
        .onAppear {
            motion.tune(fall: fall, topHz: topHz)
            if demo { motion.attachDemo() } else { motion.attach() }
        }
        .onDisappear { motion.detach() }
        .onChange(of: fall) { motion.tune(fall: $0, topHz: topHz) }
        .onChange(of: topHz) { motion.tune(fall: fall, topHz: $0) }
        .task(id: playing) {
            resting = false
            guard !playing else { return }
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            if !Task.isCancelled { resting = true }
        }
    }

    private func frame(at now: Date) -> Double {
        guard !reduceMotion else { return 0 }
        motion.turn(to: now, playing: playing, barSec: barSec)
        return motion.level
    }

    /// Darkest at the record's edge, lighter outward.
    private var gradient: RadialGradient {
        let r = Double(record) / 2
        return RadialGradient(stops: [
            .init(color: Color(red: 0.18, green: 0.06, blue: 0.40), location: 0),
            .init(color: Color(red: 0.43, green: 0.16, blue: 0.85).opacity(0.85), location: 0.45),
            .init(color: Color(red: 0.77, green: 0.71, blue: 0.99).opacity(0.55), location: 1),
        ], center: .center, startRadius: r, endRadius: r * (1 + BassWaveShape.rim + max(0.05, swell) * 1.12))
    }
}

/// A filled, slightly uneven ring's outline around a circle that fills the frame: a thin
/// even rim at level 0, `swell` (a part of the radius) further out at level 1.
@available(iOS 15.0, *)
struct BassWaveShape: Shape {
    var level: Double
    var swell: Double
    static let rim = 0.045

    /// How uneven it is, by angle: a few slow bumps, the same every time.
    private static let bumps: [Double] = (0..<96).map { k in
        let a = Double(k) / 96 * 2 * Double.pi
        return 0.55 * sin(3 * a + 0.6) + 0.3 * sin(5 * a + 2.1) + 0.15 * sin(8 * a + 4)
    }

    func path(in rect: CGRect) -> Path {
        let r = Double(min(rect.width, rect.height)) / 2
        let reach = Self.rim + swell * min(1, max(0, level))
        let pts: [CGPoint] = Self.bumps.enumerated().map { k, bump in
            let a = Double(k) / Double(Self.bumps.count) * 2 * Double.pi
            // The bumps grow with the swell: the rim at rest is nearly round.
            let d = r * (1 + reach * (1 + 0.14 * bump))
            return CGPoint(x: Double(rect.midX) + d * cos(a), y: Double(rect.midY) + d * sin(a))
        }
        var p = Path()
        for k in pts.indices {
            let a = pts[k], b = pts[(k + 1) % pts.count]
            let mid = CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2)
            if k == 0 {
                let z = pts[pts.count - 1]
                p.move(to: CGPoint(x: (z.x + a.x) / 2, y: (z.y + a.y) / 2))
            }
            p.addQuadCurve(to: mid, control: a)
        }
        p.closeSubpath()
        return p
    }
}

/// The cover as a record, like the web player's: the art fills the disc, with grooves, a
/// dark edge and a spindle hole. The shine stays put while the disc turns.
@available(iOS 15.0, *)
struct RecordDisc: View {
    let art: URL?
    let image: UIImage?
    let size: CGFloat
    let turn: Double

    var body: some View {
        ZStack {
            NowArt(url: art, image: image, size: size, round: true)
                .overlay(RecordGrooves(size: size))
                .rotationEffect(.degrees(turn))
            Circle().fill(AngularGradient(stops: [
                .init(color: .clear, location: 0.08), .init(color: .white.opacity(0.2), location: 0.125),
                .init(color: .clear, location: 0.17), .init(color: .clear, location: 0.57),
                .init(color: .white.opacity(0.12), location: 0.61), .init(color: .clear, location: 0.66),
            ], center: .center, angle: .degrees(-70)))
            Circle().fill(Color(red: 0.05, green: 0.06, blue: 0.09)).frame(width: 14, height: 14)
                .overlay(Circle().stroke(Color.white.opacity(0.35), lineWidth: 3))
        }
        .frame(width: size, height: size)
    }
}

/// Fine dark rings over the art and a dark edge. Its own view: drawn once, then only turned.
@available(iOS 15.0, *)
private struct RecordGrooves: View {
    let size: CGFloat

    var body: some View {
        Canvas { ctx, s in
            var r = s.width / 2 - 9
            while r > 10 {
                let ring = CGRect(x: s.width / 2 - r, y: s.height / 2 - r, width: 2 * r, height: 2 * r)
                ctx.stroke(Path(ellipseIn: ring), with: .color(.black.opacity(0.16)), lineWidth: 1)
                r -= 3
            }
        }
        .overlay(Circle().strokeBorder(Color(red: 0.04, green: 0.04, blue: 0.055).opacity(0.85), lineWidth: 8))
        .overlay(Circle().inset(by: 8).stroke(Color.white.opacity(0.08), lineWidth: 1))
        .frame(width: size, height: size)
    }
}

/// While the wave is being tuned: how far it swells, how fast it falls back and how much
/// of the bass counts, live on what plays. The numbers are there to be read out.
@available(iOS 15.0, *)
struct WaveTuner: View {
    @AppStorage(WaveSettings.swellKey) private var swell = WaveSettings.swell
    @AppStorage(WaveSettings.fallKey) private var fall = WaveSettings.fall
    @AppStorage(WaveSettings.topKey) private var topHz = WaveSettings.topHz

    var body: some View {
        VStack(spacing: 14) {
            row("Swell", "\(Int((swell * 100).rounded()))%", $swell, 0.04...0.5, 0.01)
            row("Falls back in", String(format: "%.2f s", fall), $fall, 0.08...0.6, 0.01)
            row("Bass up to", "\(Int(topHz)) Hz", $topHz, 50...200, 5)
            HStack {
                Text("Swell \(Int((swell * 100).rounded())) · \(String(format: "%.2f", fall)) s · \(Int(topHz)) Hz")
                    .font(.footnote.monospacedDigit()).foregroundColor(.secondary).textSelection(.enabled)
                Spacer()
                Button("Reset") { swell = WaveSettings.swell; fall = WaveSettings.fall; topHz = WaveSettings.topHz }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal)
    }

    private func row(_ name: String, _ value: String, _ v: Binding<Double>, _ range: ClosedRange<Double>, _ step: Double) -> some View {
        VStack(spacing: 2) {
            HStack {
                Text(name)
                Spacer()
                Text(value).foregroundColor(.secondary).font(.body.monospacedDigit())
            }
            Slider(value: v, in: range, step: step).accessibilityLabel(name).accessibilityValue(value)
        }
    }
}
