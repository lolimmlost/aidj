#!/bin/bash
# tools/lab-parity/run.sh [out]: the iPhone app's mixer against what chrome.mjs has written there, band by band (on a Mac).
cd "$(dirname "$0")" || exit 1
K=../../mobile/ios/AIDJKit/Sources/AIDJKit; O=$(mktemp -d)
swiftc -O -o "$O/parity" main.swift $K/LabMixer.swift $K/LabSound.swift $K/LabPlan.swift $K/LabAnalysis.swift $K/LabLock.swift && "$O/parity" "${1:-out}"
rm -rf "$O"
