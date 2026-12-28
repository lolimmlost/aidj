import SwiftUI

/// A tunnel of glowing gates you fly through, with pearls of light that fall down it.
///
/// Every kick takes you one gate further. Each bass note drops a pearl and bends the tunnel another
/// way, the hats run through the gates, the snare tips them and is a soft flash, and a voice is
/// the light at the end. The colours are turned so that the song's cover sets the strongest one.
///
/// The end of the tunnel comes to a finger, and the gates bend after it. The words of a song
/// come up from there.
@available(iOS 15.0, macOS 12.0, *)
final class TunnelScene: VizScene {
    static let ownColors = VizColors(main: .init(0.16, 0.86, 0.78), other: .init(1.0, 0.62, 0.30))

    // What the sounds move.
    private var tilt = 0.0, tiltGoal = 0.0, tiltSpeed = 0.0
    private var step = 0, drift = 0.0, pearlAt = 0.0, pearlSpeed = 0.0
    private var gates = 0, gone = 0.0
    private var ripples: [Double] = []
    /// Pearls that fall through the tunnel, and when each is right in the first gate.
    private struct Fall { var at: Double; let number: Int }
    private var falls: [Fall] = []
    private var knewNext = -9.0
    /// The one that floats in the middle as long as none falls: how much of it is there.
    private var floating = 1.0
    /// The end of the tunnel, where a finger pulls it.
    private var end = VizPull()
    /// Where it was in the last moments: the gates bend after it one by one.
    private var ends: [(t: Double, x: Double, y: Double)] = []
    // The lyrics, and where the words come from.
    private let setter = VizSetter()
    private var source = CGPoint.zero

    init() {}

    // MARK: Colours

    /// Night to dawn, around one colour: from there the cold side always leads to deep blue,
    /// the short way round, and the warm side goes on the other way and gets lighter.
    private struct Tones: Equatable {
        var night, blue, violet, pink, red, peach: VizColors.RGB
        init(_ main: VizColors.RGB) {
            let h = main.hsv.h
            var cold = 0.69 - h
            cold -= cold.rounded()
            if abs(cold) < 0.07 { cold = -0.07 }
            let warm = cold > 0 ? -1.0 : 1.0
            night = .init(h: h + cold, s: 0.88, v: 0.17)
            blue = .init(h: h + cold * 0.86, s: 0.82, v: 0.80)
            violet = .init(h: h + cold * 0.50, s: 0.80, v: 0.92)
            pink = .init(h: h, s: 0.76, v: 1)
            red = .init(h: h + warm * 0.045, s: 0.78, v: 1)
            peach = .init(h: h + warm * 0.110, s: 0.42, v: 1)
        }
    }
    private var tones = Tones(TunnelScene.ownColors.main)
    private var tonesFor: VizColors.RGB?
    private var pearl: Image?

    // MARK: One frame

    func move(_ now: VizMoment, size: CGSize) {
        drop(now)
        feel(now, Double(size.width), Double(size.height))
        if now.snared { tiltGoal = tiltGoal == 0 ? 1 : 0 }
        if now.plucked { step += 1 }
        drift += 1.5 * now.held * now.dt // a held bass keeps it going
        if now.hatted { ripples.append(now.t); if ripples.count > 9 { ripples.removeFirst() } }
        ripples.removeAll { now.t - $0 > 0.7 }
        if now.kicked { gates += 1 }
        // Springs: there quickly, with a little too much of it.
        func spring(_ x: inout Double, _ v: inout Double, _ goal: Double, _ stiff: Double, _ damp: Double) {
            var left = now.dt
            while left > 0 { let d = min(left, 1.0 / 120); v += ((goal - x) * stiff - v * damp) * d; x += v * d; left -= d }
        }
        spring(&tilt, &tiltSpeed, tiltGoal, 260, 20)
        spring(&pearlAt, &pearlSpeed, Double(step) + drift, 320, 24)
        gone += (Double(gates) - gone) * (1 - exp(-now.dt / 0.075)) + 0.10 * now.dt
        if gone > Double(gates) { gone = Double(gates) }
    }

    /// Each bass note has its pearl, on its way in time to be in the first gate just then. Where there
    /// is none for a while, and when nobody knows the next one (listening along), they come with
    /// the beat.
    private func drop(_ now: VizMoment) {
        let bass = now.heard.bass
        if !bass.next.isEmpty { knewNext = now.t }
        var coming = bass.next.enumerated().map { Fall(at: now.t + $1, number: bass.hits + $0 + 1) }
        if coming.isEmpty, now.bass > 0.8 || now.t - knewNext > 8, now.heard.calm < 0.5 {
            if let beat = now.heard.beat, let bpm = now.heard.bpm {
                coming = [1.0, 2.0].map { let next = beat.rounded(.down) + $0; return Fall(at: now.t + (next - beat) * 60 / bpm, number: Int(next)) }
            } else if now.kicked {
                coming = [Fall(at: now.t, number: now.heard.kick.hits)]
            }
        }
        // The clock of the sound and that of the pictures shake a little against each other.
        for i in coming.indices {
            guard let old = falls.first(where: { $0.number == coming[i].number && abs($0.at - coming[i].at) < 0.1 }) else { continue }
            coming[i].at = old.at + (coming[i].at - old.at) * 0.2
        }
        // One that is falling already falls on, whatever comes.
        falls = falls.filter { f in f.at < now.t + 0.5 && now.t - f.at < 1.4 && !coming.contains { abs($0.at - f.at) < 0.06 } } + coming
        let busy = falls.contains { $0.at - now.t < 0.45 && now.t - $0.at < 0.9 }
        floating += ((busy ? 0 : 1) - floating) * (1 - exp(-now.dt / (busy ? 0.05 : 0.30)))
    }

    /// The end of the tunnel goes where the finger is.
    private func feel(_ now: VizMoment, _ w: Double, _ h: Double) {
        // Not all the way into a corner: there the far gates would leave the near ones.
        func soft(_ x: Double, _ most: Double) -> Double { most * tanh(x / most) }
        end.pull(to: now.finger.map { CGPoint(x: soft(Double($0.x) - w / 2, w * 0.40), y: soft(Double($0.y) - h * 0.48, h * 0.34)) }, now.dt)
        ends.append((now.t, end.x, end.y))
        ends.removeAll { now.t - $0.t > 0.4 }
    }

    func draw(_ ctx: inout GraphicsContext, size: CGSize, now: VizMoment, song: VizSong) {
        let colors = song.colors
        if tonesFor != colors.main {
            tonesFor = colors.main
            tones = Tones(colors.main)
            pearl = Self.paintPearl(tones)
        }
        let w = Double(size.width), h = Double(size.height)
        ctx.fill(Path(CGRect(origin: .zero, size: size)), with: .color(.black))
        tunnel(&ctx, w, h, now, VizMath.push(now.kick, rise: 0.022, fall: 0.13))
        words(&ctx, w, h, now, song)
        // The snare's flash. A soft one: at most two a second, and never a white screen.
        let flash = 0.20 * VizMath.push(now.snare, rise: 0.012, fall: 0.07)
        if flash > 0.01 {
            var add = ctx
            add.blendMode = .plusLighter
            add.fill(Path(CGRect(origin: .zero, size: size)), with: .color(tones.peach.mix(.white, 0.5).opacity(flash)))
        }
    }

    // MARK: Pieces

    private func disc(_ c: CGPoint, _ r: Double) -> Path { Path(ellipseIn: CGRect(x: c.x - r, y: c.y - r, width: 2 * r, height: 2 * r)) }

    private func glow(_ ctx: inout GraphicsContext, _ c: CGPoint, _ r: Double, _ color: VizColors.RGB, _ a: Double) {
        guard a > 0.004, r > 0.5 else { return }
        ctx.fill(disc(c, r), with: .radialGradient(Gradient(stops: [
            .init(color: color.opacity(a), location: 0), .init(color: color.opacity(a * 0.45), location: 0.35), .init(color: color.opacity(0), location: 1),
        ]), center: c, startRadius: 0, endRadius: r))
    }

    private func pearl(_ ctx: inout GraphicsContext, _ c: CGPoint, _ r: Double, squash: Double = 0, glow g: Double) {
        guard let pearl, r > 0.5 else { return }
        var add = ctx
        add.blendMode = .plusLighter
        glow(&add, c, r * (2.6 + 1.4 * g), tones.peach, 0.16 + 0.50 * g)
        ctx.draw(ctx.resolve(pearl), in: CGRect(x: c.x - r * (1 + squash * 0.35), y: c.y - r * (1 - squash * 0.35),
                                                width: 2 * r * (1 + squash * 0.35), height: 2 * r * (1 - squash * 0.35)))
        if g > 0.02 { add.fill(disc(c, r * 0.97), with: .color(tones.peach.mix(.white, 0.5).opacity(0.38 * g))) }
    }

    /// A pearl with a light inside it.
    private static func paintPearl(_ t: Tones) -> Image {
        let s = 140.0
        return VizPaint.image(CGSize(width: s, height: s)) { c in
            let all = CGRect(x: 1, y: 1, width: s - 2, height: s - 2)
            c.addEllipse(in: all)
            c.clip()
            let space = CGColorSpace(name: CGColorSpace.sRGB)!
            func light(_ colors: [(CGColor, CGFloat)], _ at: CGPoint, _ r: Double) {
                let g = CGGradient(colorsSpace: space, colors: colors.map(\.0) as CFArray, locations: colors.map(\.1))!
                c.drawRadialGradient(g, startCenter: at, startRadius: 0, endCenter: at, endRadius: r, options: [.drawsAfterEndLocation])
            }
            light([(t.peach.mix(.white, 0.55).cg(), 0), (t.peach.cg(), 0.30), (t.pink.cg(), 0.62), (t.violet.dimmed(0.75).cg(), 0.90), (t.night.cg(), 1)],
                  CGPoint(x: s * 0.44, y: s * 0.56), s * 0.60)
            // A second light from below, and the sheen on top.
            c.setBlendMode(.plusLighter)
            light([(t.blue.cg(0.75), 0), (t.blue.cg(0), 1)], CGPoint(x: s * 0.66, y: s * 0.08), s * 0.46)
            light([(VizColors.RGB.white.cg(0.95), 0), (VizColors.RGB.white.cg(0.25), 0.35), (VizColors.RGB.white.cg(0), 1)], CGPoint(x: s * 0.34, y: s * 0.74), s * 0.22)
            c.setStrokeColor(t.peach.mix(.white, 0.5).cg(0.45))
            c.setLineWidth(1.4)
            c.strokeEllipse(in: all.insetBy(dx: 0.8, dy: 0.8))
        }
    }

    // MARK: The tunnel

    /// Gates you fly through: every kick takes you one further.
    private func tunnel(_ ctx: inout GraphicsContext, _ w: Double, _ h: Double, _ now: VizMoment, _ kick: Double) {
        let voice = now.heard.voice.level * now.heard.voice.level
        // Each bass note bends it another way.
        let a = pearlAt * 2.4, shown = 11
        let bend = CGPoint(x: cos(a) * min(w, h) * 0.20, y: sin(a) * min(w, h) * 0.20)
        func middle(_ d: Double) -> CGPoint {
            let k = d / Double(shown), own = (1 - 0.8 * now.touch) * k * k
            // The finger has its end. What is nearer follows later, and what is right here goes a
            // little the other way: you look around a bend.
            let then = now.t - 0.14 * max(0, 1 - k), to = ends.last { $0.t <= then } ?? ends.first ?? (0, 0, 0), much = 1.24 * pow(k, 0.95) - 0.24
            return CGPoint(x: w / 2 + bend.x * own + to.x * much, y: h * 0.48 + bend.y * own + to.y * much)
        }
        source = middle(Double(shown))
        let part = gone - gone.rounded(.down), first = Int(gone.rounded(.down))
        let wheel = [tones.pink, tones.violet, tones.blue, tones.violet, tones.pink, tones.red]
        struct Gate { let d, scale, line, light, passing, hat: Double; let path, edge: Path; let color: VizColors.RGB; let high: Double; let k: Int }
        var all: [Gate] = []
        // The pearls fall through all of them, into the light at the end: with the note one is in
        // the first gate. Each lights the gates it passes.
        let pearls = falls.compactMap { f -> (d: Double, light: Double)? in
            let s = now.t - f.at
            return s > -0.16 ? (1 + 5.6 * s + 2 * s * s, s < 0 ? 0 : exp(-s / 0.30)) : nil
        }.sorted { $0.d > $1.d }
        for k in stride(from: shown, through: 0, by: -1) {
            let d = Double(k) + 1 - part // 0 is right in front of your eyes
            guard d > 0.05 else { continue }
            let s = 1 / (0.12 + 0.30 * d), c = middle(d)
            let wide = w * 0.46 * s, high = (h > w ? h * 0.33 : h * 0.50) * s, line = w * 0.034 * s
            let place = CGAffineTransform(translationX: c.x, y: c.y).rotated(by: (tilt - 0.5) * 0.10 * d)
            func gate(_ inset: Double) -> Path {
                Path(roundedRect: CGRect(x: -wide / 2 + inset, y: -high / 2 + inset, width: wide - 2 * inset, height: high - 2 * inset),
                     cornerRadius: max(0, min(wide, high) * 0.26 - inset)).applying(place)
            }
            var hat = 0.0
            for born in ripples { let at = Double(shown) * (1 - (now.t - born) / 0.36); hat += exp(-pow(at - d, 2) / 0.8) }
            let lit = pearls.reduce(0.0) { max($0, exp(-pow($1.d - d, 2) / 0.5)) }
            all.append(Gate(d: d, scale: s, line: line, light: min(1, 0.55 + 0.45 * kick * exp(-d / 5) + 0.6 * hat + 0.40 * lit), passing: VizMath.smooth(d / 1.0), hat: min(1, hat),
                            path: gate(0), edge: gate(line / 2), color: wheel[((first + k) % wheel.count + wheel.count) % wheel.count], high: high, k: k))
        }
        var add = ctx
        add.blendMode = .plusLighter
        // The voice is the light at the end.
        glow(&add, middle(Double(shown)), min(w, h) * (0.40 + 0.60 * voice), tones.peach, 0.30 + 0.70 * voice)
        if now.detail > 0.7 { add.drawLayer { soft in
            soft.addFilter(.blur(radius: w * 0.040))
            for g in all { soft.stroke(g.path, with: .color(g.color.opacity(0.75 * g.light * g.passing)), lineWidth: g.line * 1.9) }
        } }
        var waiting = pearls[...]
        func fall(to d: Double) { // those that are farther away than `d`
            while let p = waiting.first, p.d > d {
                waiting.removeFirst()
                guard p.d < Double(shown) + 1 else { continue }
                let z = 1 / (0.12 + 0.30 * max(0.05, p.d)), c = middle(p.d), over = max(0, 1.5 - p.d) // in over your head
                var one = ctx
                one.opacity = VizMath.smooth((Double(shown) + 1 - p.d) / 3)
                pearl(&one, CGPoint(x: c.x, y: c.y - over * over * h * 0.24 * z), min(w, h) * 0.058 * z, glow: 0.25 + 0.75 * p.light)
            }
        }
        for g in all {
            fall(to: g.d)
            let c = middle(g.d)
            ctx.stroke(g.path, with: .linearGradient(Gradient(colors: [g.color.mix(tones.peach, 0.55), g.color, g.color.mix(tones.night, 0.35)].map { $0.dimmed(g.light).opacity(g.passing) }),
                                                     startPoint: CGPoint(x: c.x, y: c.y - g.high / 2), endPoint: CGPoint(x: c.x, y: c.y + g.high / 2)), lineWidth: g.line)
            ctx.stroke(g.edge, with: .color(.white.opacity((0.35 + 0.65 * g.hat) * g.passing)), lineWidth: max(0.6, min(1.8, g.scale)))
            if g.k == 4, floating > 0.02 {
                var one = ctx
                one.opacity = floating
                pearl(&one, c, min(w, h) * 0.058 * (1 + 0.30 * now.held), glow: now.held)
            }
        }
        fall(to: -1)
    }

    // MARK: Lyrics

    /// The line that is sung, in the lower part of the picture. A word comes up from the end of
    /// the tunnel, is in its place when it is sung, and goes on past you.
    private func words(_ ctx: inout GraphicsContext, _ w: Double, _ h: Double, _ now: VizMoment, _ song: VizSong) {
        let tall = h > w, middle = CGPoint(x: w / 2, y: h * (tall ? 0.765 : 0.80))
        for sung in song.lines(at: now.place, ahead: 0.55, after: 0.05) {
            let line = setter.set(sung, font: "Futura-CondensedExtraBold", width: w * (tall ? 0.88 : 0.66), height: h * (tall ? 0.18 : 0.27), rows: 3)
            let over = line.gone(now.place)
            for word in line.words {
                let s = now.place - word.at, home = CGPoint(x: middle.x + word.x, y: middle.y + word.y)
                let far = min(1, max(0, -s / 0.52)), scale = 1 / (1 + 22 * far * far) + 1.7 * over * over
                let at = CGPoint(x: source.x + (home.x - source.x) * scale, y: source.y + (home.y - source.y) * scale)
                let seen = (1 - over) * VizMath.smooth((1 - far) / 0.30)
                guard seen > 0.02 else { continue }
                let fresh = s < 0 ? 0 : exp(-s / 0.17)
                shine(&ctx, word.path(at, scale: scale * (1 + 0.10 * fresh)), at, line.capital * scale, fresh, seen)
            }
        }
    }

    /// One word in light, with a dark edge that keeps it apart from whatever is behind it.
    private func shine(_ ctx: inout GraphicsContext, _ word: Path, _ at: CGPoint, _ capital: Double, _ fresh: Double, _ seen: Double) {
        var one = ctx
        one.opacity = seen
        one.stroke(word, with: .color(tones.night.dimmed(0.45).opacity(0.92)), style: StrokeStyle(lineWidth: capital * 0.24, lineJoin: .round))
        let colors = [VizColors.RGB.white, tones.peach, tones.pink].map { $0.mix(.white, 0.85 * fresh).color }
        one.fill(word, with: .linearGradient(Gradient(colors: colors), startPoint: CGPoint(x: at.x, y: at.y - capital * 0.5), endPoint: CGPoint(x: at.x, y: at.y + capital * 0.62)))
    }

    // MARK: Names

    func names(size: CGSize) -> [VizName] {
        let w = Double(size.width), h = Double(size.height)
        func n(_ s: VizName.Sound, _ x: Double, _ y: Double, _ lx: Double, _ ly: Double) -> VizName {
            VizName(sound: s, at: CGPoint(x: w * x, y: h * y), label: CGPoint(x: w * lx, y: h * ly))
        }
        return [n(.kick, 0.24, 0.62, 0.13, 0.70), n(.bass, 0.52, 0.49, 0.86, 0.56), n(.hats, 0.72, 0.36, 0.87, 0.28), n(.voice, 0.48, 0.46, 0.13, 0.34)]
    }
}
