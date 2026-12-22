import Foundation
import AVFoundation
import MediaToolbox
import QuartzCore
import os

/**
 * Sound for the web visualizers while the native player plays (proof of concept).
 *
 * The visualizers analyse a Web Audio AnalyserNode, which native playback never
 * feeds. This listens in on each deck's AVPlayerItem with an MTAudioProcessingTap
 * (it reads the decoded samples and passes them through untouched), keeps the
 * last ~1.4 s per deck in a ring, and hands JS a mono window of the mix: both
 * decks weighted by their volume, so a crossfade looks like one.
 *
 * Limits: no samples over AirPlay (the audio is rendered on the receiver), and
 * none for HLS streams; the visualizers then just sit still.
 */
final class VizRing {
    /// ~1.4 s at 48 kHz: room for the window plus Bluetooth latency and the offset.
    static let capacity = 65536
    private var buf = [Float](repeating: 0, count: VizRing.capacity)
    /// Frames written so far.
    private var written = 0
    private var lastWriteAt: CFTimeInterval = 0
    private(set) var sampleRate: Double = 44100
    private var lock = os_unfair_lock()
    /// A visualizer is open. A song's tap stays on after it closes, but then only passes the
    /// sound through. (Set on the main thread, read on the audio thread: a late read is harmless.)
    var wanted = false
    private var firstWriteAt: CFTimeInterval?
    /// When this song's tap first got sound.
    var firstSound: CFTimeInterval? {
        os_unfair_lock_lock(&lock)
        defer { os_unfair_lock_unlock(&lock) }
        return firstWriteAt
    }

    func reset(sampleRate: Double) {
        os_unfair_lock_lock(&lock)
        self.sampleRate = sampleRate
        written = 0
        lastWriteAt = 0
        firstWriteAt = nil
        for i in 0..<buf.count { buf[i] = 0 }
        os_unfair_lock_unlock(&lock)
    }

    /// Append `frames` of audio from an AudioBufferList (float32, 1–2 channels,
    /// interleaved or not), mixed down to mono. On the audio thread: it must not wait, so
    /// when the screen is reading right now this block is left out of the picture instead.
    func append(_ abl: UnsafeMutableAudioBufferListPointer, frames: Int, interleaved: Bool) {
        guard wanted, frames > 0, frames <= VizRing.capacity, abl.count > 0, let l = abl[0].mData?.assumingMemoryBound(to: Float.self),
              os_unfair_lock_trylock(&lock) else { return }
        defer { os_unfair_lock_unlock(&lock) }
        let cap = VizRing.capacity
        var at = written % cap
        buf.withUnsafeMutableBufferPointer { out in
            if interleaved {
                let ch = max(1, Int(abl[0].mNumberChannels))
                for f in 0..<frames {
                    var s: Float = 0
                    for c in 0..<ch { s += l[f * ch + c] }
                    out[at] = s / Float(ch)
                    at += 1
                    if at == cap { at = 0 }
                }
            } else if abl.count > 1, let r = abl[1].mData?.assumingMemoryBound(to: Float.self) {
                for f in 0..<frames {
                    out[at] = (l[f] + r[f]) * 0.5
                    at += 1
                    if at == cap { at = 0 }
                }
            } else {
                for f in 0..<frames {
                    out[at] = l[f]
                    at += 1
                    if at == cap { at = 0 }
                }
            }
        }
        written += frames
        lastWriteAt = CACurrentMediaTime()
        if firstWriteAt == nil { firstWriteAt = lastWriteAt }
    }

    /// Adds `gain` × the `n` frames that end `delaySec` before "now" into `out`.
    /// False when nothing fresh was written (deck silent or paused).
    func mix(into out: inout [Float], gain: Float, delaySec: Double) -> Bool {
        os_unfair_lock_lock(&lock)
        defer { os_unfair_lock_unlock(&lock) }
        let now = CACurrentMediaTime()
        guard written > 0, now - lastWriteAt < 0.3, gain > 0.001 else { return false }
        let n = out.count
        let cap = VizRing.capacity
        // The tap runs ahead of the speaker: step back by the output delay, but
        // count the time since the last block so the window glides between blocks.
        let maxDelay = Double(cap - n) / sampleRate
        let ahead = Int(((now - lastWriteAt) - min(delaySec, maxDelay)) * sampleRate)
        let end = min(written, max(n, written + ahead))
        let start = end - n
        for i in 0..<n {
            let idx = start + i
            if idx >= 0, idx >= written - cap { out[i] += buf[idx % cap] * gain }
        }
        return true
    }
}

/// One ring per item; the tap's C callbacks find it through the tap storage.
private final class VizTapContext {
    let ring: VizRing
    var interleaved = false
    init(ring: VizRing) { self.ring = ring }
}

enum VizTap {
    /// An audio mix that passes `item`'s audio through a tap writing to `ring`.
    /// Nil when the item has no audio track yet (call again once it's ready).
    static func audioMix(for item: AVPlayerItem, ring: VizRing) -> AVAudioMix? {
        guard let track = item.tracks.compactMap({ $0.assetTrack }).first(where: { $0.mediaType == .audio }) else {
            return nil
        }
        let ctx = Unmanaged.passRetained(VizTapContext(ring: ring)).toOpaque()
        var callbacks = MTAudioProcessingTapCallbacks(
            version: kMTAudioProcessingTapCallbacksVersion_0,
            clientInfo: ctx,
            init: { _, clientInfo, storageOut in
                storageOut.pointee = clientInfo
            },
            finalize: { tap in
                Unmanaged<VizTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).release()
            },
            prepare: { tap, _, format in
                let c = Unmanaged<VizTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue()
                let f = format.pointee
                c.interleaved = f.mFormatFlags & kAudioFormatFlagIsNonInterleaved == 0
                c.ring.reset(sampleRate: f.mSampleRate)
            },
            unprepare: nil,
            process: { tap, frames, _, abl, framesOut, flagsOut in
                guard MTAudioProcessingTapGetSourceAudio(tap, frames, abl, flagsOut, nil, framesOut) == noErr else { return }
                let c = Unmanaged<VizTapContext>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue()
                c.ring.append(UnsafeMutableAudioBufferListPointer(abl), frames: Int(framesOut.pointee),
                              interleaved: c.interleaved)
            })
        var tapOut: MTAudioProcessingTap?
        guard MTAudioProcessingTapCreate(kCFAllocatorDefault, &callbacks,
                                         kMTAudioProcessingTapCreationFlag_PostEffects, &tapOut) == noErr,
              let tap = tapOut else {
            Unmanaged<VizTapContext>.fromOpaque(ctx).release()
            return nil
        }
        let params = AVMutableAudioMixInputParameters(track: track)
        params.audioTapProcessor = tap
        let mix = AVMutableAudioMix()
        mix.inputParameters = [params]
        return mix
    }

    /// Int16 little-endian, base64: a 2048-sample window is ~5.5 KB per frame.
    static func encode(_ samples: [Float]) -> String {
        var data = Data(count: samples.count * 2)
        data.withUnsafeMutableBytes { raw in
            let p = raw.bindMemory(to: Int16.self)
            for (i, s) in samples.enumerated() {
                p[i] = Int16(max(-1, min(1, s)) * 32767).littleEndian
            }
        }
        return data.base64EncodedString()
    }
}
