import SwiftUI

/// Record sleeves dealt out over a table, run after run, seen from above.
///
/// The snare starts a new run, every hat deals a few sleeves, the bass twists the run, the
/// kick takes you a step closer, and a voice pulls the song's title out of the paper, or the
/// line of the lyrics that is sung. The
/// top sleeve of each run is the cover of the song that plays: the only colour here. A finger
/// deals them itself, wherever it goes.
///
/// A run is many sheets on top of each other, each with its edge drawn, and one more line
/// around them all. That would be too much to draw anew every frame: only the run being
/// dealt is, a finished one becomes a picture. All of them come closer as you do, some
/// faster than others.
@available(iOS 15.0, macOS 12.0, *)
final class SleevesScene: VizScene {
    static let ownColors = VizColors(main: .init(1.0, 0.36, 0.22), other: .init(0.30, 0.70, 1.0))
    static let hasLooks = true
    /// Paint finished runs at once instead of on another thread (for pictures made on a Mac).
    static var paintsAtOnce = false

    /// Places are in points from the middle of the picture, as seen when the run began.
    private struct Sheet { var x, y, size, angle: Double }

    private final class Run {
        var sheets: [Sheet] = []
        var heading: Double, turn: Double, spin: Double, turnTo: Double, spinTo: Double
        let step, grow, size, tone, depth: Double
        /// The camera when it began.
        let zoom, roll: Double
        var owed = 1.0
        var finished = false
        var picture: Image?
        var painting = false

        init(at: CGPoint, heading: Double, size: Double, step: Double, turn: Double, spin: Double, grow: Double,
             angle: Double, tone: Double, depth: Double, zoom: Double, roll: Double) {
            self.heading = heading
            self.size = size
            self.step = step
            turnTo = turn
            spinTo = spin
            self.turn = turn
            self.spin = spin
            self.grow = grow
            self.tone = tone
            self.depth = depth
            self.zoom = zoom
            self.roll = roll
            sheets = [Sheet(x: Double(at.x), y: Double(at.y), size: size, angle: angle)]
        }

        /// Straight on to a place, one sleeve further.
        func deal(to x: Double, _ y: Double) {
            guard let last = sheets.last else { return }
            let far = ((x - last.x) * (x - last.x) + (y - last.y) * (y - last.y)).squareRoot(), way = min(step, far)
            if far > 1 { heading = atan2(y - last.y, x - last.x) }
            spin += (spinTo - spin) * 0.16
            sheets.append(Sheet(x: last.x + cos(heading) * way, y: last.y + sin(heading) * way, size: last.size * grow, angle: last.angle + spin))
        }

        func deal() {
            guard let last = sheets.last else { return }
            turn += (turnTo - turn) * 0.16
            spin += (spinTo - spin) * 0.16
            heading += turn
            sheets.append(Sheet(x: last.x + cos(heading) * step, y: last.y + sin(heading) * step, size: last.size * grow, angle: last.angle + spin))
        }
    }

    private static let longest = 46, most = 10
    private var runs: [Run] = []
    private var dice = VizDice(41)
    private var size = CGSize.zero
    /// The camera: how close (in powers of e) and how turned.
    private var zoom = 0.0, zoomSpeed = 0.0, roll = 0.0
    /// The kick's nudge: there at once, and most of it back again.
    private var nudge = 0.0
    private var sinceRun = 0.0
    private var light = true
    /// A finger was there at the last frame.
    private var wasHeld = false

    // The title.
    /// `sung`: when, in seconds of the song, for a word of the lyrics; nil for a letter of the title.
    private struct Word { let shape: Path; let home: CGPoint; let order: Int; var sung: Double? }
    private var letters: [Word] = []
    /// What they are: a line of the lyrics, or the title.
    private var lettersFor: (line: SungLine?, title: String, size: CGSize)?
    private let setter = VizSetter()
    /// What stood there before a line of the lyrics: until its first word lands.
    private var before: (letters: [Word], until: Double)?
    /// When the letters last flew in, and how far the voice pulls them.
    private var flewAt = 0.0
    private var pull = 0.0

    init() {}

    // MARK: One frame

    func move(_ now: VizMoment, size: CGSize) {
        if size != self.size { lay(size) }
        let energy = now.heard.energy, calm = now.heard.calm
        if now.kicked { zoomSpeed += 0.20 }
        nudge = 0.050 * VizMath.push(now.kick, rise: 0.025, fall: 0.11)
        zoomSpeed *= exp(-now.dt / 0.075)
        zoom += (zoomSpeed + 0.022 + 0.018 * energy + 0.10 * now.held) * now.dt
        roll += (0.030 * sin(now.t * 0.21) + 0.012) * now.dt
        sinceRun += now.dt
        if now.plucked, let run = runs.last {
            // Each bass note bends it another way, and never by nothing.
            let way = run.spinTo > 0 ? -1.0 : 1.0
            run.spinTo = way * dice.roll(0.03, 0.17)
            run.turnTo = (dice.roll() < 0.6 ? way : -way) * dice.roll(0.01, 0.09)
        }
        if now.dropped {
            for _ in 0..<2 { begin(); for _ in 0..<Self.longest / 2 { runs.last?.deal() } }
            flewAt = now.t
        }
        // A song without a snare still gets new runs, on its beat where it has one.
        let beatStarts = now.heard.beat.map { $0 - $0.rounded(.down) < 0.12 } ?? true
        let full = (runs.last?.sheets.count ?? 0) >= Self.longest
        if now.finger == nil, now.snared && sinceRun > 0.25 || full && (beatStarts || sinceRun > 1.6) || sinceRun > 6 { begin() }
        if let finger = now.finger { deal(to: finger) }
        wasHeld = now.finger != nil
        if let run = runs.last, run.sheets.count < Self.longest {
            run.owed += (10 + 18 * energy) * (1 - 0.7 * calm) * now.dt + (now.hatted ? 6 : 0) + 22 * now.held * now.dt
            // Quick, but one after the other. Under a finger that rests they pile up, each a little turned.
            for _ in 0..<min(3, Int(run.owed)) where run.sheets.count < Self.longest {
                if wasHeld, let last = run.sheets.last { run.deal(to: last.x, last.y) } else { run.deal() }
                run.owed -= 1
            }
        }
        let voice = now.heard.voice.level * now.heard.voice.level
        pull += (voice - pull) * (1 - exp(-now.dt / (voice > pull ? 0.045 : 0.16)))
    }

    /// Sleeves from the last one to the finger, a few at a time; the next run goes on where this one is full.
    private func deal(to finger: CGPoint) {
        let there = CGPoint(x: finger.x - size.width / 2, y: finger.y - size.height / 2)
        if !wasHeld { begin(at: there) }
        for _ in 0..<5 {
            guard let run = runs.last, let last = run.sheets.last else { return }
            let to = finger.applying(seen(run).inverted()), dx = Double(to.x) - last.x, dy = Double(to.y) - last.y
            guard dx * dx + dy * dy > run.step * run.step * 0.8 else { return }
            if run.sheets.count < Self.longest { run.deal(to: Double(to.x), Double(to.y)) } else {
                let end = CGPoint(x: last.x, y: last.y).applying(seen(run))
                begin(at: CGPoint(x: end.x - size.width / 2, y: end.y - size.height / 2))
            }
        }
    }

    private var unit: Double { min(Double(size.width), Double(size.height) * 0.62) }

    /// The table when the scene opens: full already.
    private func lay(_ size: CGSize) {
        self.size = size
        runs = []
        for _ in 0..<8 {
            begin()
            for _ in 0..<Self.longest { runs.last?.deal() }
        }
    }

    /// `at`: where, for a run that a finger deals; its sleeves are small.
    private func begin(at: CGPoint? = nil) {
        runs.last?.finished = true
        let w = Double(size.width), h = Double(size.height), from = dice.roll(0, 2 * Double.pi)
        // From outside, across the middle or near it.
        let start = at ?? CGPoint(x: cos(from) * w * 0.62, y: sin(from) * h * 0.56)
        let aim = CGPoint(x: dice.roll(-0.22, 0.22) * w, y: dice.roll(-0.24, 0.24) * h)
        let size = unit * (at == nil ? dice.roll(0.30, 0.66) : dice.roll(0.26, 0.34)), way = dice.roll() < 0.5 ? -1.0 : 1.0
        runs.append(Run(at: start, heading: atan2(Double(aim.y - start.y), Double(aim.x - start.x)), size: size, step: size * dice.roll(0.055, 0.105) + 3,
                        turn: way * dice.roll(0, 0.05), spin: way * dice.roll(0.01, 0.10), grow: dice.roll(0.990, 1.014), angle: dice.roll(0, Double.pi / 2),
                        tone: dice.roll(0, 1), depth: dice.roll(0.75, 1.30), zoom: zoom, roll: roll))
        sinceRun = 0
        if runs.count > Self.most { runs.removeFirst(runs.count - Self.most) }
    }

    /// Where a run is seen now: it has come closer since it began.
    private func seen(_ run: Run) -> CGAffineTransform {
        let close = exp((zoom + nudge - run.zoom) * run.depth), turned = (roll - run.roll) * run.depth
        return CGAffineTransform(translationX: size.width / 2, y: size.height / 2).rotated(by: turned).scaledBy(x: close, y: close)
    }

    func draw(_ ctx: inout GraphicsContext, size: CGSize, now: VizMoment, song: VizSong) {
        if song.light != light {
            light = song.light
            for r in runs { r.picture = nil; r.painting = false }
        }
        ctx.fill(Path(CGRect(origin: .zero, size: size)), with: .color(Self.paper(0.2, light).color))
        let cover = song.cover.map { ctx.resolve($0) }
        for (i, run) in runs.enumerated() {
            var one = ctx
            one.concatenate(seen(run))
            if run.finished, run.picture == nil, !run.painting { paint(run) }
            if let picture = run.picture {
                one.draw(one.resolve(picture), in: CGRect(x: -size.width / 2 * Self.margin, y: -size.height / 2 * Self.margin,
                                                          width: size.width * Self.margin, height: size.height * Self.margin))
            } else {
                Self.drawSheets(run.sheets, tone: run.tone, light: light, fill: { one.fill($0, with: .color($1.color)) }, line: { one.stroke($0, with: .color($1.color), lineWidth: $2) })
            }
            guard let top = run.sheets.last else { continue }
            drawCover(&one, top, cover, song.colors, hit: i == runs.count - 1 ? VizMath.push(now.kick, rise: 0.02, fall: 0.10) : 0)
        }
        drawTitle(&ctx, size, now, song)
    }

    // MARK: The sheets

    /// A finished picture covers a little more than the screen, for when the table turns.
    private static let margin = 1.16

    private static func paper(_ tone: Double, _ light: Bool) -> VizColors.RGB {
        light ? VizColors.RGB(0.985, 0.98, 0.965).dimmed(1 - 0.045 * tone) : VizColors.RGB(0.055, 0.056, 0.068).mix(.white, 0.045 * tone)
    }

    private static func ink(_ light: Bool) -> VizColors.RGB { light ? VizColors.RGB(0.09, 0.09, 0.10) : VizColors.RGB(0.80, 0.81, 0.86) }

    private static func square(_ s: Sheet, _ more: Double) -> Path {
        let r = s.size / 2 + more
        return Path(CGRect(x: -r, y: -r, width: 2 * r, height: 2 * r)).applying(CGAffineTransform(translationX: s.x, y: s.y).rotated(by: s.angle))
    }

    /// First the outer line around all of them, then the sheets themselves on top.
    private static func drawSheets(_ sheets: [Sheet], tone: Double, light: Bool, fill: (Path, VizColors.RGB) -> Void, line: (Path, VizColors.RGB, Double) -> Void) {
        let paper = paper(tone, light), ink = ink(light)
        for s in sheets { let p = square(s, 3.2); fill(p, paper); line(p, ink, 0.9) }
        for s in sheets { let p = square(s, 0); fill(p, paper); line(p, ink, 0.6) }
    }

    /// A finished run as one picture, painted on another thread; until then it is drawn as it was.
    private func paint(_ run: Run) {
        run.painting = true
        let sheets = run.sheets, tone = run.tone, light = light, all = CGSize(width: size.width * Self.margin, height: size.height * Self.margin)
        let work = { () -> Image in
            VizPaint.image(all) { c in
                c.translateBy(x: all.width / 2, y: all.height / 2)
                c.scaleBy(x: 1, y: -1)
                Self.drawSheets(sheets, tone: tone, light: light, fill: { c.setFillColor($1.cg()); c.addPath($0.cgPath); c.fillPath() },
                                line: { c.setStrokeColor($1.cg()); c.setLineWidth($2); c.addPath($0.cgPath); c.strokePath() })
            }
        }
        if Self.paintsAtOnce { run.picture = work(); return }
        DispatchQueue.global(qos: .userInitiated).async { [weak self, weak run] in
            let picture = work()
            DispatchQueue.main.async {
                // The look may have changed meanwhile: then it is asked for again.
                guard let self, let run, run.painting, self.light == light else { return }
                run.picture = picture
            }
        }
    }

    private func drawCover(_ ctx: inout GraphicsContext, _ s: Sheet, _ cover: GraphicsContext.ResolvedImage?, _ colors: VizColors, hit: Double) {
        var one = ctx
        one.translateBy(x: s.x, y: s.y)
        one.rotate(by: .radians(s.angle))
        let r = s.size / 2 * (1 + 0.07 * hit), box = CGRect(x: -r, y: -r, width: 2 * r, height: 2 * r)
        one.fill(Path(box.offsetBy(dx: 2.5, dy: 3.5)), with: .color(.black.opacity(light ? 0.16 : 0.5)))
        if let cover {
            one.draw(cover, in: box)
        } else {
            // No cover: a plain sleeve in the song's colours.
            one.fill(Path(box), with: .linearGradient(Gradient(colors: [colors.main.color, colors.other.color]), startPoint: CGPoint(x: -r, y: -r), endPoint: CGPoint(x: r, y: r)))
            one.stroke(Path(ellipseIn: box.insetBy(dx: r * 0.34, dy: r * 0.34)), with: .color(.white.opacity(0.85)), lineWidth: max(1, r * 0.05))
        }
        one.stroke(Path(box), with: .color(Self.ink(light).color), lineWidth: 0.9)
    }

    // MARK: The title

    private func setTitle(_ title: String, _ size: CGSize) {
        lettersFor = (nil, title, size)
        letters = []
        let words = title.uppercased().split(separator: " ").map(String.init)
        guard !words.isEmpty else { return }
        // Up to four lines of about the same length, as large as they fit.
        let whole = words.joined(separator: " ").count, w = Double(size.width), h = Double(size.height)
        let wanted = max(1, min(4, Int((Double(whole) / 11).rounded(.up))))
        var lines: [String] = [""]
        for word in words {
            if lines[lines.count - 1].isEmpty { lines[lines.count - 1] = word }
            else if lines.count < wanted, lines[lines.count - 1].count + 1 + word.count > max(words.map(\.count).max() ?? 0, whole / wanted + 1) { lines.append(word) }
            else { lines[lines.count - 1] += " " + word }
        }
        let font = "Futura-CondensedExtraBold", longest = lines.map { VizType.letters($0, font: font, size: 100).width }.max() ?? 1
        let room = h > w ? w * 0.84 : w * 0.42
        let point = min(100 * room / max(1, longest), h * (h > w ? 0.115 : 0.22), h * 0.34 / Double(lines.count))
        let high = point * 0.92, bottom = h * (h > w ? 0.845 : 0.80) - high * Double(lines.count - 1)
        for (row, line) in lines.enumerated() {
            for l in VizType.letters(line, font: font, size: point).letters {
                letters.append(Word(shape: l.shape, home: CGPoint(x: w * (h > w ? 0.08 : 0.07) + l.x, y: bottom + high * Double(row) + l.y), order: letters.count))
            }
        }
    }

    /// The line that is sung, in the title's place.
    private func setLine(_ sung: SungLine, _ size: CGSize) {
        let w = Double(size.width), h = Double(size.height), tall = h > w
        let line = setter.set(sung, font: "Futura-CondensedExtraBold", width: w * (tall ? 0.86 : 0.50), height: h * (tall ? 0.22 : 0.34), rows: 4)
        let middle = CGPoint(x: w * (tall ? 0.5 : 0.33), y: h * (tall ? 0.80 : 0.74))
        letters = line.words.enumerated().map { Word(shape: $1.shape, home: CGPoint(x: middle.x + $1.x, y: middle.y + $1.y), order: $0, sung: $1.at) }
    }

    /// Black letters on the table. A voice pulls them up toward you and they leave a trail; when
    /// the song starts or the kick is back they come flying out of a spiral.
    private func drawTitle(_ ctx: inout GraphicsContext, _ size: CGSize, _ now: VizMoment, _ song: VizSong) {
        // Between two lines the last one stays a while, then the title is back.
        let sung = song.lines(at: now.place, ahead: 0.45, after: 2.5).last
        if lettersFor?.size != size || lettersFor?.line != sung || sung == nil && lettersFor?.title != song.title {
            before = sung.map { (letters, $0.start - 0.03) }
            if let sung { setLine(sung, size); lettersFor = (sung, song.title, size) } else { setTitle(song.title, size) }
            flewAt = now.t
        }
        guard !letters.isEmpty else { return }
        let w = Double(size.width), h = Double(size.height), eye = CGPoint(x: w * 0.52, y: h * 0.40)
        let ink = Self.ink(light), paper = Self.paper(0, light)
        /// Where a letter is, `u` of the way in: round the middle, wider and wider, to its place.
        func place(_ l: Word, _ u: Double) -> (at: CGPoint, scale: Double, angle: Double) {
            let k = VizMath.smooth(u), away = pow(1 - k, 1.35)
            let dx = Double(l.home.x - eye.x), dy = Double(l.home.y - eye.y), far = (dx * dx + dy * dy).squareRoot()
            let a = atan2(dy, dx) - away * 5.6
            return (CGPoint(x: eye.x + cos(a) * far * k, y: eye.y + sin(a) * far * k), 0.12 + 0.88 * k, -away * 5.6)
        }
        // A long title gets a shorter trail: it is the number of shapes that costs.
        let copies = max(5, min(now.detail > 0.7 ? 15 : 8, 210 / letters.count)), since = now.t - flewAt
        /// How far in a letter is `ago` seconds before now; the first ones start first.
        func way(_ l: Word, _ ago: Double) -> Double {
            // A word is there when it is sung.
            if let sung = l.sung { return (now.place - sung + 0.42 - ago * 0.5) / 0.42 }
            return (since - Double(l.order) * 0.035 - ago) / 1.25
        }
        func shape(_ l: Word, _ back: Double) -> Path? {
            // The trail: where it was a moment ago while it flies; at home, how far the voice pulls it.
            let u = min(1, way(l, 0.42 * back))
            guard u > 0 else { return nil }
            if back > 0, u >= 1, pull < 0.02 { return nil }
            var p = place(l, u)
            let deep = 0.42 * pull * back
            p.at = CGPoint(x: p.at.x + (eye.x - p.at.x) * deep, y: p.at.y + (eye.y - p.at.y) * deep)
            p.scale *= 1 - deep
            return l.shape.applying(CGAffineTransform(translationX: p.at.x, y: p.at.y).rotated(by: p.angle).scaledBy(x: p.scale, y: p.scale))
        }
        // All trails from the far end on, then the letters: no line of the title hides another.
        for k in stride(from: copies, to: 0, by: -1) {
            for l in letters {
                guard let one = shape(l, Double(k) / Double(copies)) else { continue }
                ctx.fill(one, with: .color(ink.color))
                ctx.stroke(one, with: .color(paper.opacity(0.75)), style: StrokeStyle(lineWidth: 0.7, lineJoin: .round))
            }
        }
        // Not longer than that, also after a jump in the song.
        let old = before.map { now.place < $0.until && $0.until - now.place < 0.6 ? $0.letters : [] } ?? []
        let fronts = old.map { $0.shape.applying(CGAffineTransform(translationX: $0.home.x, y: $0.home.y)) } + letters.compactMap { shape($0, 0) }
        for one in fronts { ctx.stroke(one, with: .color(ink.color), style: StrokeStyle(lineWidth: 6.5, lineJoin: .round)) }
        for one in fronts { ctx.stroke(one, with: .color(paper.color), style: StrokeStyle(lineWidth: 4.5, lineJoin: .round)) }
        for one in fronts { ctx.fill(one, with: .color(ink.color)) }
    }

    // MARK: Names

    func names(size: CGSize) -> [VizName] {
        let w = Double(size.width), h = Double(size.height)
        guard let run = runs.last, let top = run.sheets.last else { return [] }
        let t = seen(run)
        func inside(_ p: CGPoint) -> CGPoint { CGPoint(x: min(w * 0.93, max(w * 0.07, p.x)), y: min(h * 0.68, max(h * 0.20, p.y))) }
        let at = inside(CGPoint(x: top.x, y: top.y).applying(t)), middle = run.sheets[run.sheets.count / 2], early = run.sheets[run.sheets.count / 4]
        return [
            VizName(sound: .kick, at: at, label: CGPoint(x: w * 0.86, y: h * 0.52)),
            VizName(sound: .bass, at: inside(CGPoint(x: middle.x, y: middle.y).applying(t)), label: CGPoint(x: w * 0.86, y: h * 0.30)),
            VizName(sound: .hats, at: inside(CGPoint(x: early.x, y: early.y).applying(t)), label: CGPoint(x: w * 0.14, y: h * 0.27)),
            VizName(sound: .snare, at: at, label: CGPoint(x: w * 0.14, y: h * 0.47)),
            VizName(sound: .voice, at: letters.first?.home ?? CGPoint(x: w * 0.2, y: h * 0.8), label: CGPoint(x: w * 0.14, y: h * 0.62)),
        ]
    }
}
