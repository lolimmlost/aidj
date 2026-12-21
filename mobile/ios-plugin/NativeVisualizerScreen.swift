import SwiftUI
import UIKit

/*
 * The native visualizer, drawn on the phone from what the native player plays.
 * Each frame of audio (60/s, from the same tap that feeds the web visualizers)
 * goes through BandMeter (AIDJKit) into five bands; Paint reads the levels every
 * drawn frame and reacts to hits as they come.
 *
 * No sound data over AirPlay or for HLS streams: the paint then settles and
 * holds still, as it does while paused. With Reduce Motion on it holds still too.
 */

/// Audio frames in, bands out, on the main thread.
@available(iOS 15.0, *)
final class VizFeed: ObservableObject {
    private let meter = BandMeter()
    let start = Date()
    private(set) var bands = Bands()
    /// Called for each audio frame with its bands and the time in seconds.
    var onFrame: ((Bands, Double) -> Void)?

    func attach() {
        NativeAudioPlugin.shared?.vizNative = { [weak self] samples, sampleRate in
            guard let self else { return }
            let t = Date().timeIntervalSince(self.start)
            self.bands = sampleRate > 0 ? self.meter.process(samples, sampleRate: sampleRate, at: t) : self.meter.decay()
            self.onFrame?(self.bands, t)
        }
    }

    func detach() {
        NativeAudioPlugin.shared?.vizNative = nil
        demoTimer?.invalidate()
        demoTimer = nil
    }

    private var demoTimer: Timer?

    /// Development only: a made-up beat at 120 BPM (kick on every beat, snare on 2
    /// and 4, hats on the eighths, a held voice), synthesised and run through the
    /// same BandMeter, so the scene can be checked without anything playing.
    func attachDemo() {
        let sr = 44100.0
        let t0 = Date()
        demoTimer = Timer.scheduledTimer(withTimeInterval: 1 / 60, repeats: true) { [weak self] _ in
            guard let self else { return }
            let now = Date().timeIntervalSince(t0)
            var x = [Float](repeating: 0, count: 2048)
            for i in 0..<2048 {
                let tt = now - Double(2047 - i) / sr
                let beat = tt.truncatingRemainder(dividingBy: 0.5)
                let bar = tt.truncatingRemainder(dividingBy: 2.0)
                let eighth = tt.truncatingRemainder(dividingBy: 0.25)
                var v = 0.0
                v += exp(-beat * 9) * sin(2 * .pi * 55 * tt) * 0.9                       // kick + sub
                let back = bar.truncatingRemainder(dividingBy: 1.0) - 0.5                  // beats 2 and 4
                if back >= 0 { v += exp(-back * 22) * sin(2 * .pi * 3100 * tt) * 0.5 }    // snare crack
                v += exp(-eighth * 60) * sin(2 * .pi * 9000 * tt) * 0.25                   // hats
                v += (0.5 + 0.5 * sin(tt * 0.9)) * sin(2 * .pi * 660 * tt) * 0.2           // a voice
                x[i] = Float(v)
            }
            self.bands = self.meter.process(x, sampleRate: sr, at: now)
            self.onFrame?(self.bands, Date().timeIntervalSince(self.start))
        }
    }
}

/// Paint on cream paper, or light on black: Auto follows the phone's Dark Mode.
enum VizLook: String, CaseIterable {
    case auto, light, dark
    var next: VizLook { self == .auto ? .light : self == .light ? .dark : .auto }
    var icon: String { self == .auto ? "circle.lefthalf.filled" : self == .light ? "sun.max" : "moon" }
    var label: String { self == .auto ? "Auto" : self == .light ? "Light" : "Dark" }
}

/// Full screen: the scene, close and light/dark at the top, the song and play/pause below.
@available(iOS 15.0, *)
struct VisualizerScreen: View {
    @ObservedObject var model: NowModel
    var onClose: () -> Void
    /// Development only: drive the scene with a made-up beat.
    var demo = false
    @StateObject private var feed = VizFeed()
    @AppStorage("aidj.vizLook") private var look = VizLook.auto.rawValue
    @State private var phoneIsDark = UIScreen.main.traitCollection.userInterfaceStyle == .dark

    private var currentLook: VizLook { VizLook(rawValue: look) ?? .auto }
    private var dark: Bool { currentLook == .dark || (currentLook == .auto && phoneIsDark) }
    @State private var paint = PaintScene()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            TimelineView(.animation(paused: reduceMotion)) { tl in
                let t = reduceMotion ? 0 : tl.date.timeIntervalSince(feed.start)
                Canvas { ctx, size in
                    paint.draw(&ctx, size: size, t: t, bands: feed.bands, dark: dark)
                }
            }
            .ignoresSafeArea()
            .accessibilityHidden(true)

            VStack {
                HStack {
                    Button(action: onClose) {
                        Image(systemName: "xmark").font(.headline).padding(10)
                            .background(Circle().fill(.ultraThinMaterial))
                    }
                    .accessibilityLabel("Close visualizer")
                    Spacer()
                    Button { look = currentLook.next.rawValue } label: {
                        Image(systemName: currentLook.icon).font(.headline).padding(10)
                            .background(Circle().fill(.ultraThinMaterial))
                    }
                    .accessibilityLabel("Look: \(currentLook.label)")
                    .accessibilityHint("Switches between Auto, Light and Dark")
                }
                .padding(.horizontal)
                Spacer()
                HStack(spacing: 14) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(model.now.title).font(.headline).lineLimit(1)
                        Text(model.now.artist).font(.subheadline).foregroundColor(.secondary).lineLimit(1)
                    }
                    Spacer()
                    Button { model.player?.offlineToggle() } label: {
                        Image(systemName: model.playing ? "pause.fill" : "play.fill").font(.title2)
                    }
                    .accessibilityLabel(model.playing ? "Pause" : "Play")
                    Button { model.player?.offlineNext() } label: { Image(systemName: "forward.fill").font(.title2) }
                        .accessibilityLabel("Next")
                }
                .padding(14)
                .background(RoundedRectangle(cornerRadius: 16).fill(.ultraThinMaterial))
                .padding()
            }
        }
        .environment(\.colorScheme, dark ? .dark : .light)
        .preferredColorScheme(dark ? .dark : .light)
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            phoneIsDark = UIScreen.main.traitCollection.userInterfaceStyle == .dark
        }
        .onAppear {
            feed.onFrame = { [paint] bands, t in
                paint.react(bands, t: t)
            }
            if demo { feed.attachDemo() } else { feed.attach() }
        }
        .onDisappear { feed.detach() }
    }
}

// MARK: - Paint: blobs of 2D paint

/// Five soft blobs of paint, one per band, swell with their band. Kicks and snares
/// throw splats that spread and dry; hats flick fine specks.
///
/// Light: paint on cream paper, overlaps darken (multiply). Dark: light on black,
/// brighter colours whose overlaps glow toward white (screen), each blob with a
/// soft halo; splats fade instead of drying and the specks glow like sparks.
@available(iOS 15.0, *)
final class PaintScene {
    private struct Splat {
        var x, y, r: Double
        var color: Int
        var born: Double
        var lobes: [Double]
        var spin: Double
    }
    private var splats: [Splat] = []
    private var specks: [(x: Double, y: Double, born: Double, color: Int)] = []
    private var rng = SystemRandomNumberGenerator()

    /// Ultramarine, vermilion, cadmium yellow, viridian, magenta: sub, kick, snare, vocal, hats.
    static let colors: [Color] = [
        Color(red: 0.16, green: 0.25, blue: 0.75), Color(red: 0.89, green: 0.26, blue: 0.20),
        Color(red: 0.98, green: 0.76, blue: 0.15), Color(red: 0.10, green: 0.56, blue: 0.48),
        Color(red: 0.85, green: 0.24, blue: 0.62),
    ]
    /// The same five, brighter, for black: cobalt, coral, gold, teal, hot pink.
    static let darkColors: [Color] = [
        Color(red: 0.24, green: 0.42, blue: 1.00), Color(red: 1.00, green: 0.35, blue: 0.24),
        Color(red: 1.00, green: 0.77, blue: 0.24), Color(red: 0.12, green: 0.82, blue: 0.65),
        Color(red: 1.00, green: 0.31, blue: 0.69),
    ]
    /// Where each band's blob lives, as fractions of the screen.
    private let homes: [(Double, Double)] = [(0.30, 0.62), (0.55, 0.45), (0.72, 0.30), (0.40, 0.30), (0.70, 0.68)]

    func react(_ b: Bands, t: Double) {
        for band in [1, 2] where b.hit[band] {
            let (hx, hy) = homes[band]
            splats.append(Splat(x: hx + .random(in: -0.25...0.25, using: &rng), y: hy + .random(in: -0.2...0.2, using: &rng),
                                r: band == 1 ? 0.16 : 0.11, color: band, born: t,
                                lobes: (0..<11).map { _ in .random(in: 0.65...1.25, using: &rng) },
                                spin: .random(in: 0...(2 * .pi), using: &rng)))
        }
        if b.hit[4] || b.hats > 0.55 {
            for _ in 0..<3 {
                specks.append((.random(in: 0...1, using: &rng), .random(in: 0...1, using: &rng), t, .random(in: 0..<5, using: &rng)))
            }
        }
        splats.removeAll { t - $0.born > 2.4 }
        if splats.count > 36 { splats.removeFirst(splats.count - 36) }
        specks.removeAll { t - $0.born > 1.2 }
        if specks.count > 120 { specks.removeFirst(specks.count - 120) }
    }

    func draw(_ ctx: inout GraphicsContext, size: CGSize, t: Double, bands b: Bands, dark: Bool) {
        let w = Double(size.width), h = Double(size.height)
        let unit: Double = min(w, h)
        let colors = dark ? Self.darkColors : Self.colors
        let strength: Double = dark ? 0.7 : 1   // a little less on black, so overlaps don't blow out
        let ground = dark ? Color(red: 0.055, green: 0.06, blue: 0.075) : Color(red: 0.96, green: 0.93, blue: 0.87)
        ctx.fill(Path(CGRect(origin: .zero, size: size)), with: .color(ground))
        // Each look paints in layers of its own, blurred as a whole: a blend mode on a
        // blurred context drew streaks across the screen.
        if dark {
            // A wide soft copy of every blob first, for the halo.
            ctx.drawLayer { layer in
                layer.addFilter(.blur(radius: 28))
                layer.blendMode = .screen
                drawBlobs(&layer, w: w, h: h, unit: unit, t: t, bands: b, colors: colors, strength: 0.45, halo: true)
            }
        }
        ctx.drawLayer { layer in
            layer.addFilter(.blur(radius: 6))
            layer.blendMode = dark ? .screen : .multiply
            drawBlobs(&layer, w: w, h: h, unit: unit, t: t, bands: b, colors: colors, strength: strength, halo: false)
        }
    }

    private func drawBlobs(_ paint: inout GraphicsContext, w: Double, h: Double, unit: Double, t: Double,
                           bands b: Bands, colors: [Color], strength: Double, halo: Bool) {
        // Splats first: they dry and fade under the live blobs.
        for s in splats {
            let age = t - s.born
            let grow = min(1, age / 0.25)
            let fade = max(0, 1 - age / 2.4)
            let r = s.r * unit * (0.4 + 0.6 * grow)
            paint.fill(blobPath(cx: s.x * w, cy: s.y * h, r: r, lobes: s.lobes, spin: s.spin, wobble: 0),
                       with: .color(colors[s.color].opacity(0.55 * fade * strength)))
        }
        for i in 0..<5 {
            let level = Double(b.level[i])
            let fi = Double(i)
            let (hx, hy) = homes[i]
            let drift: Double = 0.05 + 0.04 * level
            let ax: Double = t * (0.3 + 0.07 * fi) + fi * 1.7
            let ay: Double = t * (0.25 + 0.05 * fi) + fi
            let cx: Double = (hx + drift * sin(ax)) * w
            let cy: Double = (hy + drift * cos(ay)) * h
            let r: Double = unit * (0.09 + 0.17 * level)
            var lobes: [Double] = []
            for k in 0..<9 {
                let fk = Double(k)
                let a: Double = t * (1.1 + 0.2 * fk) + fk * (fi + 2)
                lobes.append(1 + 0.18 * sin(a))
            }
            let spin: Double = t * 0.1 * (i % 2 == 0 ? 1 : -1)
            paint.fill(blobPath(cx: cx, cy: cy, r: r, lobes: lobes, spin: spin, wobble: level),
                       with: .color(colors[i].opacity((halo ? 0.6 + 0.4 * level : 0.75) * strength)))
        }
        for s in specks {
            let fade = max(0, 1 - (t - s.born) / 1.2)
            let r = 2.5 + 3 * fade
            paint.fill(Path(ellipseIn: CGRect(x: s.x * w - r, y: s.y * h - r, width: 2 * r, height: 2 * r)),
                       with: .color(colors[s.color].opacity((halo ? 1.6 : 0.8) * fade * strength)))
        }
    }

    /// A round blob with uneven edges: a smooth curve through points at each lobe's radius.
    private func blobPath(cx: Double, cy: Double, r: Double, lobes: [Double], spin: Double, wobble: Double) -> Path {
        let n = lobes.count
        let pts: [CGPoint] = (0..<n).map { k in
            let a = spin + Double(k) / Double(n) * 2 * .pi
            let rr = r * (lobes[k] + 0.12 * wobble * sin(Double(k) * 2.3))
            return CGPoint(x: cx + rr * cos(a), y: cy + rr * sin(a))
        }
        var p = Path()
        for k in 0..<n {
            let a = pts[k], b = pts[(k + 1) % n]
            let mid = CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2)
            if k == 0 { p.move(to: CGPoint(x: (pts[n - 1].x + a.x) / 2, y: (pts[n - 1].y + a.y) / 2)) }
            p.addQuadCurve(to: mid, control: a)
        }
        p.closeSubpath()
        return p
    }
}
