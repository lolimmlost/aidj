import AVFoundation
import Foundation
import QuartzCore

/// What the player has for a scene, 60 times a second.
struct SceneSound {
    /// A scene shows what is heard this many seconds later: that long a picture takes to get
    /// to the screen, and a moment early feels right where a moment late doesn't. Measured
    /// with screen recordings on an iPhone against films cut to the beat.
    static let lead = 0.060
    /// Listening in on the player, a hit is only found a moment after it began.
    static let leadLive = lead + 0.015

    /// The song that is heard, one for each time it is loaded.
    var song: ObjectIdentifier?
    /// Seconds into it, as heard.
    var position = 0.0
    var playing = false
    /// It is the one the app shows. While two songs blend it is still the old one at first.
    var isShown = true
    /// Its file, when it is on the phone. Looks on the disk: not every time.
    var file: () -> URL? = { nil }
    /// The newest 2048 samples and those since the last time, from the player itself; nil when
    /// it can't be listened in on.
    var tap: () -> (window: [Float], fresh: [Float], sampleRate: Double)? = { nil }
}

/// The ears of an open scene. A song that is on the phone is listened through ahead of the
/// player (`SongMap`), so a scene knows every hit before it is heard, also over AirPlay, where
/// the sound is only made in the speaker. One that isn't there yet it hears by listening in
/// on the player, a little less exactly. On the main thread.
@available(iOS 15.0, *)
final class SceneListener: ObservableObject {
    /// It plays, but there is nothing to listen to: say why the scene holds still.
    @Published private(set) var deaf = false
    /// For the log: how the last sound was heard.
    var source: String { lastMap.map { "the stored file (\($0.report))" } ?? (live ? "the player" : "nothing") }

    private var song: ObjectIdentifier?
    /// Where in it the player was, and when.
    private var place = 0.0, placeAt: CFTimeInterval = 0, playing = false
    /// It is the song the app shows: then its lyrics fit.
    private(set) var isShown = true
    private var map: SongMap?, lastMap: SongMap?
    /// When the song's file was last looked for: it may still be on its way to the phone.
    private var lookedAt: CFTimeInterval = -10
    /// For a song that isn't stored.
    private let ear = SceneEar()
    private var live = false
    private var heardAt: CFTimeInterval = 0
    private var shown = Heard(), shownAt: CFTimeInterval = 0

    /// Where in the song that is, in seconds.
    var songTime: Double { playing ? place + min(0.1, CACurrentMediaTime() - placeAt) + SceneSound.lead : place }
    /// The song's one beat, once it is known: the words of the lyrics land on it.
    var beat: (period: Double, at: Double)? { map?.beat }

    /// What a picture that is made now has to show.
    var heard: Heard {
        guard let map else { return ear.heard }
        let now = CACurrentMediaTime()
        if playing, let new = map.heard(at: place + min(0.1, now - placeAt) + SceneSound.lead) {
            shown = new
        } else {
            shown.settle(now - shownAt)
        }
        shownAt = now
        return shown
    }

    func attach() {
        heardAt = CACurrentMediaTime()
        NativeAudioPlugin.shared?.setSceneFeed(self) { [weak self] in self?.hear($0) }
    }

    func detach() {
        NativeAudioPlugin.shared?.setSceneFeed(self, nil)
        #if DEBUG
        demoTimer?.invalidate()
        demoTimer = nil
        #endif
    }

    private func hear(_ s: SceneSound) {
        let now = CACurrentMediaTime(), dt = min(0.1, max(0.001, now - placeAt))
        // Listening in on the player, a jump makes the beat it knows wrong. So does time in another app.
        let jumped = now - placeAt > 1 || abs(s.position - place - (playing ? now - placeAt : 0)) > 0.3
        place = s.position
        placeAt = now
        playing = s.playing
        isShown = s.isShown
        if s.song != song {
            song = s.song
            if map == nil { shown = ear.heard }
            map = nil
            ear.newSong()
            lookedAt = -10
            heardAt = now
        } else if jumped, map == nil {
            ear.newSong()
        }
        guard s.playing else {
            ear.rest(dt: dt)
            heardAt = now
            if deaf { deaf = false }
            return
        }
        if map == nil, now - lookedAt > 2 {
            lookedAt = now
            map = s.file().map { SongMap($0) }
        }
        if let m = map, m.isBroken { // this phone can't read it: not again for this song
            map = nil
            lookedAt = .infinity
        }
        if let map {
            map.listen(around: s.position)
            lastMap = map
        } else if let got = s.tap() {
            ear.hear(window: got.window, fresh: got.fresh, sampleRate: got.sampleRate, dt: dt)
            live = true
            lastMap = nil
        } else {
            ear.rest(dt: dt)
            if now - heardAt > 3, !deaf { deaf = true }
            return
        }
        heardAt = now
        if deaf { deaf = false }
    }

    #if DEBUG
    private var demoTimer: Timer?

    /// Development only: a made-up song (kick, clap, hats, bass, a voice; a break and a drop)
    /// through the same ears, for simulator screenshots.
    func attachDemo() {
        let rate = 44100.0, song = Self.demoSong(rate), length = Double(song.count) / rate
        let start = CACurrentMediaTime(), demo = SongMap(samples: song, sampleRate: rate)
        map = demo
        playing = true
        demoTimer = Timer.scheduledTimer(withTimeInterval: 1 / 60, repeats: true) { [weak self] _ in
            guard let self else { return }
            self.placeAt = CACurrentMediaTime()
            self.place = (self.placeAt - start).truncatingRemainder(dividingBy: length)
            demo.listen(around: self.place)
        }
    }

    private static func demoSong(_ rate: Double) -> [Float] {
        let beat: Double = 60.0 / 124, turn: Double = 2 * Double.pi
        let notes: [Double] = [55, 55, 65.41, 49]
        var noise = VizDice(3)
        var out: [Float] = []
        let bars = 12, n = Int(Double(bars * 4) * beat * rate)
        out.reserveCapacity(n)
        for i in 0..<n {
            let t: Double = Double(i) / rate
            let b = Int(t / beat), bar = b / 4
            let into: Double = t - Double(b) * beat
            let off: Double = (t + beat / 2).truncatingRemainder(dividingBy: beat)
            let hiss: Double = noise.roll(-1, 1)
            var v: Double = 0
            if bar != 8 && bar != 9 { // two bars without the kick
                let sweep: Double = 52 * into + 3.2 * (1 - exp(-into * 28))
                v += 0.75 * exp(-into * 11) * sin(turn * sweep)
                if into < 0.004 { v += 0.35 * hiss }
            }
            if b % 2 == 1 {
                let body: Double = sin(turn * 240 * into)
                v += 0.30 * exp(-into * 26) * (hiss + 0.8 * body)
            }
            v += 0.12 * exp(-off * 70) * hiss
            if bar % 8 != 7 {
                let rise: Double = min(1, off / 0.01)
                v += 0.30 * rise * exp(-off * 5) * sin(turn * notes[bar % 4] * t)
            }
            let sung: Double = max(0, sin(t * 0.8)), vibrato: Double = 2 * sin(turn * 5 * t)
            v += 0.10 * sung * sin(turn * 660 * t + vibrato)
            out.append(Float(max(-1, min(1, v))))
        }
        return out
    }
    #endif
}
