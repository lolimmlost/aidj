import CoreText
import SwiftUI

/*
 * What the visualizer scenes share. A scene is a place in which every sound moves exactly
 * one thing (the kick the gates, a voice the light, ...) and the rest stays dark and still.
 * It hears `Heard` (AIDJKit, SceneEar) and draws itself into a SwiftUI Canvas each frame.
 *
 * Only SwiftUI in here and in the scenes: they can be drawn on a Mac as well.
 */

/// One drawn frame: the time, what is heard, and how long ago each sound hit.
struct VizMoment {
    /// Seconds since the scene opened, and since the frame before.
    var t = 0.0, dt = 0.0
    /// Seconds into the song.
    var place = 0.0
    var heard = Heard()
    /// Seconds since each sound's last hit.
    var kick = 9.0, snare = 9.0, hats = 9.0, bass = 9.0
    /// A bass that is held while no kick plays, as loud as it is, 0...1. What bass notes move
    /// goes on moving with it: in a break there is little else to follow.
    var held = 0.0
    /// It hit since the last frame.
    var kicked = false, snared = false, hatted = false, plucked = false
    /// The kick is back after a break.
    var dropped = false
    /// Where a finger holds the picture, in its points; nil without one. A tap doesn't count.
    var finger: CGPoint?
    /// The same as 0...1: there in a moment, gone a little slower.
    var touch = 0.0
    /// How much of the scene to draw: less than 1 on a phone that can't keep up.
    var detail = 1.0
}

/// Turns what is heard into moments.
struct VizClock {
    private var last: VizMoment?
    /// Where a finger went down, and when.
    private var down: (at: CGPoint, t: Double)?
    /// The finger moves or stays: it isn't a tap, that one is for the buttons.
    private(set) var isHeld = false

    /// `t` is the time of the picture, in seconds, and `place` where in the song that is.
    /// `finger`: where one touches it.
    mutating func moment(at t: Double, _ heard: Heard, place: Double = 0, finger: CGPoint? = nil) -> VizMoment {
        var m = VizMoment()
        m.t = t
        m.place = place
        m.heard = heard
        guard let l = last else { last = m; return m }
        m.dt = min(0.1, max(0, t - l.t))
        if let finger {
            let from = down ?? (finger, t)
            down = from
            isHeld = isHeld || abs(finger.x - from.at.x) + abs(finger.y - from.at.y) > 9 || t - from.t > 0.2
        } else {
            down = nil
            isHeld = false
        }
        m.finger = isHeld ? finger : nil
        m.touch = l.touch + ((isHeld ? 1 : 0) - l.touch) * (1 - exp(-m.dt / (isHeld ? 0.05 : 0.20)))
        // Many at once are a jump in the song, none that anybody hears.
        func new(_ now: Heard.Pulse, _ before: Heard.Pulse) -> Bool { now.hits > before.hits && now.hits < before.hits + 4 }
        m.kicked = new(heard.kick, l.heard.kick)
        m.snared = new(heard.snare, l.heard.snare)
        m.hatted = new(heard.hats, l.heard.hats)
        m.plucked = new(heard.bass, l.heard.bass)
        m.dropped = m.kicked && l.heard.calm > 0.6 && t > 6 // not the song's or the scene's own beginning
        // It hit somewhere since the last picture: this one shows it already.
        m.kick = m.kicked ? m.dt : l.kick + m.dt
        m.snare = m.snared ? m.dt : l.snare + m.dt
        m.hats = m.hatted ? m.dt : l.hats + m.dt
        m.bass = m.plucked ? m.dt : l.bass + m.dt
        let held = pow(heard.bass.level, 1.5) * heard.calm
        m.held = l.held + (held - l.held) * (1 - exp(-m.dt / (held > l.held ? 0.03 : 0.08)))
        last = m
        return m
    }
}

/// Two colours from the song's cover, or the scene's own where the cover has none.
struct VizColors: Equatable {
    struct RGB: Equatable {
        var r, g, b: Double

        init(_ r: Double, _ g: Double, _ b: Double) { self.r = r; self.g = g; self.b = b }

        /// `h` in turns, 0...1.
        init(h: Double, s: Double, v: Double) {
            let k = h - h.rounded(.down)
            func part(_ n: Double) -> Double {
                let x = (n + k * 6).truncatingRemainder(dividingBy: 6)
                return v - v * s * max(0, min(x, 4 - x, 1))
            }
            self.init(part(5), part(3), part(1))
        }

        func mix(_ o: RGB, _ x: Double) -> RGB {
            let x = min(1, max(0, x))
            return RGB(r + (o.r - r) * x, g + (o.g - g) * x, b + (o.b - b) * x)
        }

        func dimmed(_ x: Double) -> RGB { RGB(r * x, g * x, b * x) }
        var color: Color { opacity(1) }
        /// Never above 1: one colour "brighter than white" and the whole picture can come out black.
        func opacity(_ a: Double) -> Color {
            func within(_ x: Double) -> Double { min(1, max(0, x)) }
            return Color(.sRGB, red: within(r), green: within(g), blue: within(b), opacity: within(a))
        }

        static let white = RGB(1, 1, 1), black = RGB(0, 0, 0)

        func cg(_ a: Double = 1) -> CGColor {
            CGColor(srgbRed: min(1, max(0, r)), green: min(1, max(0, g)), blue: min(1, max(0, b)), alpha: a)
        }

        /// Hue in turns, saturation and value.
        var hsv: (h: Double, s: Double, v: Double) {
            let hi = max(r, g, b), lo = min(r, g, b), d = hi - lo
            guard d > 1e-6 else { return (0, 0, hi) }
            let h = hi == r ? (g - b) / d : hi == g ? 2 + (b - r) / d : 4 + (r - g) / d
            return ((h / 6) - (h / 6).rounded(.down), d / hi, hi)
        }
    }

    var main: RGB
    var other: RGB

    /// The same hue on the far side of the circle, for a second light.
    static func opposite(_ c: RGB) -> RGB {
        let x = c.hsv
        return RGB(h: x.h + 0.45, s: max(0.55, x.s), v: 1)
    }
}

/// The song as a scene shows it.
struct VizSong {
    var colors: VizColors
    /// Its cover, for scenes that have a place for it.
    var cover: Image?
    var title = ""
    /// Its lyrics, if they are to be shown.
    var lines: [SungLine] = []
    /// Dark on light, for scenes that have both looks.
    var light = false
}

/// A place that plays along.
@available(iOS 15.0, macOS 12.0, *)
protocol VizScene: AnyObject {
    /// Its colours when the cover doesn't give any.
    static var ownColors: VizColors { get }
    /// It can be drawn dark on light as well, like Paint. The others are always dark.
    static var hasLooks: Bool { get }
    init()
    /// Once per drawn frame, before `draw`: what moves by itself moves on.
    func move(_ now: VizMoment, size: CGSize)
    func draw(_ ctx: inout GraphicsContext, size: CGSize, now: VizMoment, song: VizSong)
    /// What each sound moves: a name, where it points and where the name stands, for this size.
    func names(size: CGSize) -> [VizName]
}

@available(iOS 15.0, macOS 12.0, *)
extension VizScene {
    static var hasLooks: Bool { false }
}

/// "KICK" and the thing the kick moves.
struct VizName: Identifiable {
    enum Sound: String { case kick = "KICK", bass = "BASS", snare = "SNARE", hats = "HATS", voice = "VOICE" }
    let sound: Sound
    let at: CGPoint
    let label: CGPoint
    var id: String { sound.rawValue }
}

/// The same "random" numbers every time, so a scene looks the same whenever it opens.
struct VizDice {
    private var seed: UInt64
    init(_ seed: UInt64) { self.seed = seed &* 0x9E3779B97F4A7C15 &+ 0x1234567 }

    mutating func roll() -> Double {
        seed ^= seed << 13
        seed ^= seed >> 7
        seed ^= seed << 17
        return Double(seed >> 11) / Double(1 << 53)
    }

    mutating func roll(_ lo: Double, _ hi: Double) -> Double { lo + (hi - lo) * roll() }
}

/// Things a scene shows many times are painted once and then only placed: a phone draws a
/// thousand small pictures a frame easily, but not a thousand shapes with details.
enum VizPaint {
    /// A picture of `size` points at two pixels a point. The drawing's origin is at the bottom left.
    static func image(_ size: CGSize, _ draw: (CGContext) -> Void) -> Image {
        let scale = 2.0
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let c = CGContext(data: nil, width: max(1, Int(size.width * scale)), height: max(1, Int(size.height * scale)), bitsPerComponent: 8,
                                bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return Image(systemName: "circle") }
        c.scaleBy(x: scale, y: scale)
        draw(c)
        guard let made = c.makeImage() else { return Image(systemName: "circle") }
        return Image(decorative: made, scale: scale)
    }
}

/// Watches how fast the pictures come. A second too slow, and a scene is drawn with fewer pixels,
/// which hardly shows in motion; still too slow, and with less in it: a plainer scene is better
/// than one that stutters. After half a minute at full speed it tries a little more again.
struct VizPace {
    /// How much of a scene is drawn, and with how many of the screen's pixels each way.
    private(set) var detail = 1.0, pixels = 1.0
    private var slow = 0.0, fast = 0.0, tries = 0, tooSlow = false
    private(set) var frames = 0
    private(set) var seconds = 0.0

    /// `saving`: the phone is in Low Power Mode or hot, and has less to give in any case.
    mutating func frame(_ dt: Double, saving: Bool = false) {
        pixels = saving || tooSlow ? 2.0 / 3 : 1
        guard dt > 0, dt < 0.25 else { return } // opened, turned, or back from another app
        frames += 1
        seconds += dt
        guard seconds > 1.5 else { return } // the first pictures are always slow
        slow = max(0, slow + (dt > 1.0 / 42 ? dt : -dt * 0.5))
        fast = dt > 1.0 / 42 ? 0 : fast + dt
        if slow > 1 {
            if pixels == 1 { tooSlow = true } else if detail > 0.45 { detail -= 0.2 }
            slow = 0
            fast = 0
        }
        if fast > 30, detail < 1, tries < 6 {
            detail = min(1, detail + 0.2)
            tries += 1
            fast = 0
        }
    }

    var perSecond: Double { seconds > 0 ? Double(frames) / seconds : 0 }
}

/// Words as shapes: letters a scene can move one by one.
enum VizType {
    struct Letter {
        /// Around its own middle.
        let shape: Path
        /// Where that middle is in the line, from its left end, and how wide the letter is.
        let x, y, width: Double
    }

    /// Any script: a font that lacks a letter hands over to one that has it.
    static func letters(_ text: String, font: String, size: Double) -> (letters: [Letter], width: Double) {
        let attributes = [kCTFontAttributeName: CTFontCreateWithName(font as CFString, size, nil)] as CFDictionary
        guard let string = CFAttributedStringCreate(nil, text as CFString, attributes) else { return ([], 0) }
        let line = CTLineCreateWithAttributedString(string)
        var out: [Letter] = []
        for run in CTLineGetGlyphRuns(line) as? [CTRun] ?? [] {
            let n = CTRunGetGlyphCount(run), look = CTRunGetAttributes(run) as NSDictionary
            guard n > 0, let used = look[kCTFontAttributeName] else { continue }
            let face = used as! CTFont // CoreText always puts one there
            var glyphs = [CGGlyph](repeating: 0, count: n), places = [CGPoint](repeating: .zero, count: n)
            CTRunGetGlyphs(run, CFRange(location: 0, length: 0), &glyphs)
            CTRunGetPositions(run, CFRange(location: 0, length: 0), &places)
            for i in 0..<n {
                // Spaces have no shape, and neither have emoji.
                guard let shape = CTFontCreatePathForGlyph(face, glyphs[i], nil) else { continue }
                let box = shape.boundingBoxOfPath
                guard box.width > 0.1 || box.height > 0.1 else { continue }
                var turned = CGAffineTransform(scaleX: 1, y: -1).translatedBy(x: -box.midX, y: -box.midY)
                guard let centred = shape.copy(using: &turned) else { continue }
                out.append(Letter(shape: Path(centred), x: Double(places[i].x + box.midX), y: Double(-box.midY), width: Double(box.width)))
            }
        }
        return (out, CTLineGetTypographicBounds(line, nil, nil, nil))
    }
}

/// Something a finger can pull out of its place. Held, it stays close behind the finger; let
/// go, it swings back, a little too far and back again.
struct VizPull {
    /// How far it is from its place, in points.
    private(set) var x = 0.0, y = 0.0
    private var vx = 0.0, vy = 0.0

    /// Goes to `goal`, measured from its place; nil: back there.
    mutating func pull(to goal: CGPoint?, _ dt: Double) {
        let stiff = goal == nil ? 120.0 : 520, damp = goal == nil ? 8.0 : 40
        var left = dt
        while left > 0 {
            let d = min(left, 1.0 / 120)
            vx += ((Double(goal?.x ?? 0) - x) * stiff - vx * damp) * d
            vy += ((Double(goal?.y ?? 0) - y) * stiff - vy * damp) * d
            x += vx * d
            y += vy * d
            left -= d
        }
    }
}

enum VizMath {
    static func smooth(_ x: Double) -> Double { let c = min(1, max(0, x)); return c * c * (3 - 2 * c) }

    /// A push: there in `rise` seconds, then falling back, a third left after `fall`.
    static func push(_ since: Double, rise: Double, fall: Double) -> Double {
        guard since >= 0 else { return 0 }
        return since < rise ? smooth(since / rise) : exp(-(since - rise) / fall)
    }
}

/// Title, artist, tempo and the four beats of the bar, over the scene.
@available(iOS 15.0, macOS 12.0, *)
struct VizHeader: View {
    let title: String
    let artist: String
    let heard: Heard
    let color: Color
    /// Black, for a light scene.
    var onLight = false
    /// On a label of its own, for a scene that is busy everywhere.
    var sticker = false

    private var ink: Color { onLight ? .black : .white }
    /// What matters less is fainter on a label, but not right on top of a picture that can be bright.
    private func ink(_ faint: Double) -> Color { ink.opacity(sticker ? faint : 0.5 + 0.7 * faint) }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title.uppercased()).font(.system(size: 15, weight: .heavy)).kerning(1.5).lineLimit(2)
                Text(artist.uppercased()).font(.system(size: 11, weight: .medium)).kerning(1.2)
                    .foregroundColor(ink(0.55)).lineLimit(1)
            }
            Spacer(minLength: 0)
            if let bpm = heard.bpm {
                VStack(alignment: .trailing, spacing: 5) {
                    HStack(alignment: .firstTextBaseline, spacing: 3) {
                        Text("\(Int(bpm.rounded()))").font(.system(size: 22, weight: .heavy).monospacedDigit())
                        Text("BPM").font(.system(size: 9, weight: .bold)).foregroundColor(ink(0.45))
                    }
                    HStack(spacing: 4) {
                        ForEach(0..<4, id: \.self) { i in
                            RoundedRectangle(cornerRadius: 1)
                                .fill(heard.beatOfBar == i ? color : ink.opacity(sticker ? 0.16 : 0.4))
                                .frame(width: 13, height: 4)
                        }
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(Int(bpm.rounded())) beats per minute")
            }
        }
        .foregroundColor(ink)
        .modifier(Readable(ink: ink, paper: onLight ? Color(white: 0.985) : Color(white: 0.06), sticker: sticker))
    }

    /// Whatever is behind it, it can be read.
    private struct Readable: ViewModifier {
        let ink: Color, paper: Color, sticker: Bool

        func body(content: Content) -> some View {
            if sticker {
                content.padding(.horizontal, 11).padding(.vertical, 8)
                    .background(Rectangle().fill(paper))
                    .overlay(Rectangle().stroke(ink.opacity(0.85), lineWidth: 1))
                    .padding(3)
                    .background(Rectangle().fill(paper))
                    .overlay(Rectangle().stroke(ink.opacity(0.85), lineWidth: 1))
            } else {
                content.shadow(color: paper, radius: 1.5).shadow(color: paper.opacity(0.8), radius: 6)
            }
        }
    }
}

/// The names of the sounds, each with a thin line to what it moves. A name lights up with
/// its sound, so it's easy to see what the phone hears.
@available(iOS 15.0, macOS 12.0, *)
struct VizNames: View {
    let names: [VizName]
    let now: VizMoment
    let color: Color
    var onLight = false

    var body: some View {
        let ink: Color = onLight ? .black : .white
        ZStack {
            Canvas { ctx, _ in
                for n in names {
                    var line = Path()
                    line.move(to: n.label)
                    line.addLine(to: n.at)
                    ctx.stroke(line, with: .color(ink.opacity(onLight ? 0.8 : 0.45)), lineWidth: onLight ? 1.2 : 0.75)
                    ctx.stroke(Path(ellipseIn: CGRect(x: n.at.x - 2.5, y: n.at.y - 2.5, width: 5, height: 5)),
                               with: .color(ink.opacity(0.8)), lineWidth: onLight ? 1.6 : 1)
                }
            }
            ForEach(names) { n in
                let lit = lights(n.sound)
                Text(n.sound.rawValue).font(.system(size: 10, weight: .heavy)).kerning(1.2)
                    .foregroundColor(.white)
                    .padding(.horizontal, 6).padding(.vertical, 3)
                    .background(Rectangle().fill(Color.black.opacity(0.75)))
                    .overlay(Rectangle().fill(color.opacity(0.8 * lit)))
                    .overlay(Text(n.sound.rawValue).font(.system(size: 10, weight: .heavy)).kerning(1.2).foregroundColor(.white))
                    .overlay(Rectangle().stroke(Color.white.opacity(0.5 + 0.5 * lit), lineWidth: 1))
                    .position(n.label)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func lights(_ s: VizName.Sound) -> Double {
        switch s {
        case .kick: return exp(-now.kick / 0.12)
        case .bass: return exp(-now.bass / 0.15)
        case .snare: return exp(-now.snare / 0.15)
        case .hats: return exp(-now.hats / 0.08)
        case .voice: return now.heard.voice.level * now.heard.voice.level
        }
    }
}
