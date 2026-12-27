import AVFoundation
import Foundation

/// The voice of a stored song without the music, by the system's own sound isolation. That is
/// made for speech and good enough for singing: every syllable stands out. It takes a tenth of
/// the song's length on an old Mac, and only has to be done once a song (`WordTimes`).
public enum SongVoice {
    /// 'vois', kAudioUnitSubType_AUSoundIsolation: iOS 16.
    private static let unit = AudioComponentDescription(componentType: kAudioUnitType_Effect, componentSubType: 0x766f_6973,
                                                        componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)

    /// One channel at half the song's sample rate; nil when this system can't, or it was stopped.
    /// `from` and `seconds`: only a part of the song.
    public static func of(_ url: URL, from start: Double = 0, seconds: Double = .infinity, isCancelled: () -> Bool = { false }) -> (samples: [Float], sampleRate: Double)? {
        var wanted = unit
        guard AudioComponentFindNext(nil, &wanted) != nil, let file = try? AVAudioFile(forReading: url), file.length > 0 else { return nil }
        let from = file.processingFormat, frames: AVAudioFrameCount = 4096
        // A mix of an hour isn't worth it.
        guard Double(file.length) / from.sampleRate < 900, let format = AVAudioFormat(standardFormatWithSampleRate: from.sampleRate, channels: from.channelCount) else { return nil }
        let engine = AVAudioEngine(), player = AVAudioPlayerNode(), isolation = AVAudioUnitEffect(audioComponentDescription: unit)
        // Before anything else: this engine never comes near the phone's speaker.
        guard (try? engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: frames)) != nil else { return nil }
        engine.attach(player)
        engine.attach(isolation)
        engine.connect(player, to: isolation, format: format)
        engine.connect(isolation, to: engine.mainMixerNode, format: format)
        AudioUnitSetParameter(isolation.audioUnit, 0, kAudioUnitScope_Global, 0, 100, 0) // only what it isolates
        AudioUnitSetParameter(isolation.audioUnit, 1, kAudioUnitScope_Global, 0, 1, 0) // a voice
        guard (try? engine.start()) != nil, let buffer = AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: frames) else { return nil }
        defer { engine.stop() }
        let first = max(0, min(Int(file.length) - 1, Int(start * from.sampleRate))), length = Int(min(Double(Int(file.length) - first), seconds * from.sampleRate))
        player.scheduleSegment(file, startingFrame: AVAudioFramePosition(first), frameCount: AVAudioFrameCount(length), at: nil)
        player.play()
        let late = Int((isolation.latency * from.sampleRate).rounded()), channels = Int(format.channelCount)
        var out = Halved(length / 2 + 1), done = 0
        while done < length + late {
            if isCancelled() { return nil }
            guard (try? engine.renderOffline(min(frames, AVAudioFrameCount(length + late - done)), to: buffer)) == .success, buffer.frameLength > 0, let data = buffer.floatChannelData else { return nil }
            // It comes out a little later than it goes in.
            let count = Int(buffer.frameLength)
            for i in min(count, max(0, late - done))..<count {
                var sum: Float = 0
                for c in 0..<channels { sum += data[c][i] }
                out.add(sum / Float(channels))
            }
            done += count
        }
        return (out.samples, from.sampleRate / 2)
    }

    /// Every two samples become one, also where one piece of sound ends and the next begins. A sample
    /// lost there, and the words come 0.03 s earlier with every minute of the song.
    struct Halved {
        private(set) var samples: [Float] = []
        private var waiting: Float?

        init(_ count: Int) { samples.reserveCapacity(count) }

        @inline(__always) mutating func add(_ x: Float) {
            guard let first = waiting else { waiting = x; return }
            samples.append((first + x) / 2)
            waiting = nil
        }
    }
}
