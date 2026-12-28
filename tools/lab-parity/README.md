# Does the DJ Lab sound the same in the iPhone app?

The web Lab mixes with Web Audio (`src/lib/dj-lab/graph.ts`), the app with its own mixer
(`mobile/ios/AIDJKit`, `LabMixer.swift`). Both play the same made-up transitions here, and one is
subtracted from the other. What is left is 46 to 85 dB below the music (-40 was the goal, #562).

```sh
npx playwright install chromium-headless-shell   # once
node tools/lab-parity/chrome.mjs                 # Chrome plays cases.json
tools/lab-parity/run.sh                          # the app's mixer, band by band (on a Mac)
```

`chrome.mjs` also writes `mobile/ios/fixtures/lab-mix.json`: every 331st sample of two of them, which
`swift test` compares with (LabMixTests). Run it again after a change to `graph.ts` or `plan.ts` on
purpose, and make `LabMixer.swift` agree.

What the app has to do as Chrome does: a song starts on a whole sample of its own, a playback rate is a
32-bit number, and a filter that is turned while it plays remembers what went in and came out (direct
form I). Above 14 kHz the two differ: Chrome's soft clip is oversampled and takes the very top off.
