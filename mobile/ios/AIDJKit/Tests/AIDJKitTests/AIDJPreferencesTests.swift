import XCTest
@testable import AIDJKit

final class AIDJPreferencesTests: XCTestCase {
    /// GET /api/preferences as the route answers it, with changes, and two fields this app doesn't
    /// know: `artistBlocklist` (artist-blocklist.ts keeps it in there) and one from a newer server.
    private let answer = """
    {"data":{"id":"p1","userId":"u1","recommendationSettings":{"aiEnabled":true,"frequency":"always",
      "styleBasedPlaylists":true,"useFeedbackForPersonalization":false,"enableSeasonalRecommendations":true,
      "syncFeedbackToNavidrome":true,"aiDJEnabled":true,"aiDJQueueThreshold":2,"aiDJBatchSize":3,
      "aiDJUseCurrentContext":true,"sourceMode":"library","mixRatio":70,"djMatchingEnabled":false,
      "djMatchingMinScore":0.5,"aiDJSeedQueueEnabled":false,"aiDJSeedDensity":4,"aiDJDripInterval":3,
      "autoplayEnabled":false,"artistBlocklist":["someone"],"fromANewerServer":{"a":[1,null]}},
     "playbackSettings":{"volume":0.5,"autoplayNext":true,"crossfadeDuration":6,"defaultQuality":"high","safeMode":true},
     "notificationSettings":{"browserNotifications":false},"onboardingStatus":null,"updatedAt":"2026-12-22T09:10:21.378Z"}}
    """

    private func prefs(_ json: String) throws -> AIDJPreferences { try AIDJPreferences(answer: Data(json.utf8)) }

    /// The server's answer after it took `body`: it merges field by field (preference-merge.ts).
    private func merged(_ p: AIDJPreferences, _ body: [String: Any]) throws -> AIDJPreferences {
        var o = try XCTUnwrap(JSONSerialization.jsonObject(with: p.kept) as? [String: Any])
        for (section, fields) in body {
            o[section] = (o[section] as? [String: Any] ?? [:]).merging(try XCTUnwrap(fields as? [String: Any])) { $1 }
        }
        return try AIDJPreferences(answer: JSONSerialization.data(withJSONObject: ["data": o]))
    }

    private func text(_ body: [String: Any]?) throws -> String {
        String(decoding: try JSONSerialization.data(withJSONObject: try XCTUnwrap(body), options: .sortedKeys), as: UTF8.self)
    }

    // MARK: Reading

    func testReadsTheServersAnswer() throws {
        let p = try prefs(answer)
        XCTAssertTrue(p[.aiDJ])
        XCTAssertTrue(p[.safeMode])
        XCTAssertFalse(p[.learn])
        XCTAssertFalse(p[.matchMix])
        XCTAssertEqual(p[.crossfade], 6)
        XCTAssertEqual(p[.seedDensity], 4)
        XCTAssertEqual(p[.countAfter], 50, "not in the answer: the web app's default")
    }

    func testAnythingElseIsAnError() {
        for bad in ["<html>", "[]", "{}", #"{"code":"UNAUTHORIZED","message":"Unauthorized"}"#] {
            XCTAssertThrowsError(try prefs(bad)) { XCTAssertEqual($0 as? SubsonicError, .notJSON) }
        }
        XCTAssertNil(AIDJPreferences(kept: Data()))
    }

    /// null, or a value of another kind, counts as missing.
    func testAValueOfTheWrongKindIsTheDefault() throws {
        let p = try prefs(#"{"data":{"recommendationSettings":{"aiDJBatchSize":"7","aiEnabled":null},"playbackSettings":null}}"#)
        XCTAssertEqual(p[.topUpSize], 3)
        XCTAssertTrue(p[.aiPicks])
        XCTAssertEqual(p[.crossfade], 0)
    }

    func testTheCopyKeptOnThePhoneIsWhole() throws {
        let p = try prefs(answer)
        XCTAssertEqual(AIDJPreferences(kept: p.kept), p)
    }

    // MARK: The same as the server and the web app

    /// A file of the web app, by its place in the repo. Skips when the package is on its own.
    private func webFile(_ path: String) throws -> String {
        var url = URL(fileURLWithPath: #filePath)
        for _ in 0..<6 { url.deleteLastPathComponent() } // <repo>/mobile/ios/AIDJKit/Tests/AIDJKitTests/<this file>
        guard let s = try? String(contentsOf: url.appendingPathComponent(path), encoding: .utf8) else { throw XCTSkip("no \(path) here") }
        return s
    }

    private func match(_ pattern: String, in s: String) throws -> [String]? {
        let r = try NSRegularExpression(pattern: pattern)
        guard let m = r.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) else { return nil }
        return (1..<m.numberOfRanges).map { Range(m.range(at: $0), in: s).map { String(s[$0]) } ?? "" }
    }

    /// Names, groups and limits, against the schema the server checks a save with.
    func testNamesAndLimitsAreTheSchemas() throws {
        let schema = try webFile("src/routes/api/preferences.ts")
        func fields(of section: String) throws -> String {
            let from = try XCTUnwrap(schema.range(of: "\(section): z.object({"), section)
            let to = try XCTUnwrap(schema.range(of: "}).optional()", range: from.upperBound..<schema.endIndex))
            return String(schema[from.upperBound..<to.lowerBound])
        }
        let sections = ["recommendationSettings": try fields(of: "recommendationSettings"),
                        "playbackSettings": try fields(of: "playbackSettings")]
        /// The group this app sends a change in.
        func section(_ change: (inout AIDJPreferences.Edits) -> Void) throws -> String {
            var e = AIDJPreferences.Edits(AIDJPreferences())
            change(&e)
            return try XCTUnwrap(sections[try XCTUnwrap(e.next()?.keys.first)])
        }
        for s in AIDJPreferences.Switch.allCases {
            let group = try section { $0.change(s, to: !s.standard) }
            XCTAssertNotNil(try match("\\b(\(s.rawValue)): z\\.boolean\\(\\)", in: group), s.rawValue)
        }
        var missing: [AIDJPreferences.Number] = []
        for n in AIDJPreferences.Number.allCases {
            let other = n.standard == n.limits.upperBound ? n.limits.lowerBound : n.limits.upperBound
            let group = try section { $0.change(n, to: other) }
            let rule = "\\b\(n.rawValue): z\\.number\\(\\)(?:\\.int\\(\\))?\\.min\\((\\d+)\\)\\.max\\((\\d+)\\)"
            guard let found = try match(rule, in: group) else { missing.append(n); continue }
            XCTAssertEqual(found.compactMap(Double.init), [n.limits.lowerBound, n.limits.upperBound], n.rawValue)
        }
        // The schema doesn't have it yet, so no save of it is kept. Its limits are the web page's.
        XCTAssertTrue(Set(missing).isSubset(of: [.dripEvery]), "\(missing)")
        let row = try match("aiDJDripInterval \\?\\? (\\d+)\\}\\s+min=\\{(\\d+)\\}\\s+max=\\{(\\d+)\\}", in: webFile("src/components/ai-dj-settings.tsx"))
        let drip = AIDJPreferences.Number.dripEvery
        XCTAssertEqual(row?.compactMap(Double.init), [drip.standard, drip.limits.lowerBound, drip.limits.upperBound])
    }

    /// What the web app takes when the server has no value.
    func testDefaultsAreTheWebApps() throws {
        let merge = try webFile("src/lib/utils/preference-merge.ts")
        // These have no line there: the page that shows them says it.
        let page = try webFile("src/routes/settings/playback.tsx")
        XCTAssertEqual(try match("scrobbleThreshold \\?\\? (\\d+)", in: page), ["50"])
        XCTAssertEqual(try match("safeMode \\?\\? (\\w+)", in: page), ["false"])
        let nudge = try match("NUDGE_DEFAULTS = \\{ count: (\\d+), spread: (\\d+) \\}", in: webFile("src/lib/utils/nudge-placement.ts"))
        XCTAssertEqual(nudge, ["5", "10"])
        let elsewhere = ["scrobbleThreshold": "50", "safeMode": "false", "moreLikeThisCount": "5", "moreLikeThisSpread": "10"]
        func standard(_ name: String) throws -> String? { try elsewhere[name] ?? match("\\n  \(name): ([^,]+),", in: merge)?.first }

        for s in AIDJPreferences.Switch.allCases { XCTAssertEqual(try standard(s.rawValue), "\(s.standard)", s.rawValue) }
        for n in AIDJPreferences.Number.allCases {
            XCTAssertEqual(try standard(n.rawValue).flatMap(Double.init), n.standard, n.rawValue)
            XCTAssertTrue(n.limits.contains(n.standard), n.rawValue)
        }
    }

    // MARK: Changing

    func testAChangeShowsAtOnceAndSendsItsOwnFieldOnly() throws {
        var e = AIDJPreferences.Edits(try prefs(answer))
        e.change(.topUpSize, to: 4)
        XCTAssertEqual(e.shown[.topUpSize], 4)
        XCTAssertEqual(e.saved[.topUpSize], 3)
        XCTAssertEqual(try text(e.next()), #"{"recommendationSettings":{"aiDJBatchSize":4}}"#)
        e = .init(try prefs(answer))
        e.change(.safeMode, to: false)
        XCTAssertEqual(try text(e.next()), #"{"playbackSettings":{"safeMode":false}}"#)
    }

    /// Fields this app doesn't know are never sent, and stay in what the page and the phone keep.
    func testAPartialUpdateKeepsUnknownFields() throws {
        let before = try prefs(answer)
        var e = AIDJPreferences.Edits(before)
        e.change(.matchMix, to: true)
        e.change(.crossfade, to: 0)
        func others(_ p: AIDJPreferences) throws -> NSDictionary {
            var q = p
            q[.matchMix] = false
            q[.crossfade] = 6
            return NSDictionary(dictionary: try XCTUnwrap(JSONSerialization.jsonObject(with: q.kept) as? [String: Any]))
        }
        XCTAssertEqual(try others(e.shown), try others(before))
        let body = try XCTUnwrap(e.next())
        XCTAssertEqual(try text(body), #"{"playbackSettings":{"crossfadeDuration":0},"recommendationSettings":{"djMatchingEnabled":true}}"#)
        e.answered(try merged(e.saved, body))
        XCTAssertEqual(try others(e.saved), try others(before))
        XCTAssertTrue(String(decoding: e.saved.kept, as: UTF8.self).contains("someone"))
    }

    func testNumbersAreWholeAndWithinTheLimits() throws {
        var e = AIDJPreferences.Edits(try prefs(answer))
        e.change(.countAfter, to: 66.6)
        XCTAssertEqual(e.shown[.countAfter], 67)
        e.change(.countAfter, to: 3)
        XCTAssertEqual(e.shown[.countAfter], 10)
        e.change(.crossfade, to: 12)
        XCTAssertEqual(try text(e.next()), #"{"playbackSettings":{"crossfadeDuration":10,"scrobbleThreshold":10}}"#)
    }

    func testTheValueItHasIsNotSent() throws {
        var e = AIDJPreferences.Edits(try prefs(answer))
        e.change(.crossfade, to: 6.2)
        e.change(.aiDJ, to: true)
        e.change(.countAfter, to: 50) // the default, and the server has none
        XCTAssertNil(e.next())
    }

    /// The server reads, merges and writes: of two saves at once, one can be lost.
    func testOneSaveAtATimeAndOnlyTheLastValue() throws {
        var e = AIDJPreferences.Edits(try prefs(answer))
        e.change(.topUpSize, to: 4)
        let first = try XCTUnwrap(e.next())
        for v in [5, 6, 7] { e.change(.topUpSize, to: Double(v)) }
        e.change(.star, to: false)
        XCTAssertNil(e.next(), "one is on its way")
        XCTAssertEqual(e.shown[.topUpSize], 7)
        e.answered(try merged(e.saved, first))
        XCTAssertEqual(e.saved[.topUpSize], 4)
        XCTAssertEqual(e.shown[.topUpSize], 7, "an older answer doesn't move the row back")
        XCTAssertNil(e.problem(.topUpSize))
        let second = try XCTUnwrap(e.next())
        XCTAssertEqual(try text(second), #"{"recommendationSettings":{"aiDJBatchSize":7,"syncFeedbackToNavidrome":false}}"#)
        e.answered(try merged(e.saved, second))
        XCTAssertNil(e.next())
        XCTAssertEqual(e.shown, e.saved)
    }

    /// Changed back while the change is on its way: that has to be sent too.
    func testChangedBackWhileSaving() throws {
        var e = AIDJPreferences.Edits(try prefs(answer))
        e.change(.safeMode, to: false)
        let first = try XCTUnwrap(e.next())
        e.change(.safeMode, to: true)
        e.answered(try merged(e.saved, first))
        XCTAssertTrue(e.shown[.safeMode])
        XCTAssertEqual(try text(e.next()), #"{"playbackSettings":{"safeMode":true}}"#)
    }

    // MARK: Not saved

    func testAFailedSaveGoesBackAndSaysSo() throws {
        var e = AIDJPreferences.Edits(try prefs(answer))
        e.change(.crossfade, to: 9)
        _ = e.next()
        e.change(.learn, to: true) // waits for the first: not saved either
        e.failed("server answered 500")
        XCTAssertEqual(e.shown[.crossfade], 6)
        XCTAssertFalse(e.shown[.learn])
        XCTAssertEqual(e.problem(.crossfade), "Not saved: server answered 500")
        XCTAssertEqual(e.problem(.learn), "Not saved: server answered 500")
        XCTAssertNil(e.problem(.safeMode))
        XCTAssertNil(e.next(), "it isn't tried again by itself")
        e.change(.crossfade, to: 8)
        XCTAssertNil(e.problem(.crossfade), "a new try clears it")
        XCTAssertEqual(try text(e.next()), #"{"playbackSettings":{"crossfadeDuration":8}}"#)
    }

    /// The server answers 200 and leaves out a field its schema doesn't have.
    func testAServerThatDoesntKnowASettingSaysSo() throws {
        var e = AIDJPreferences.Edits(try prefs(answer))
        e.change(.dripEvery, to: 5)
        XCTAssertNotNil(e.next())
        e.answered(try prefs(answer))
        XCTAssertEqual(e.shown[.dripEvery], 3)
        XCTAssertEqual(e.problem(.dripEvery), "Not saved: the server didn't take it")
    }

    /// The save got there but its answer didn't: reading again shows it was saved after all.
    func testASaveWhoseAnswerWasLost() throws {
        var e = AIDJPreferences.Edits(try prefs(answer))
        e.change(.topUpAt, to: 5)
        e.change(.safeMode, to: false)
        let body = try XCTUnwrap(e.next())
        e.failed("The request timed out.")
        var now = try merged(e.saved, body)
        now[.safeMode] = true // that one really isn't
        e.loaded(now)
        XCTAssertEqual(e.shown[.topUpAt], 5)
        XCTAssertNil(e.problem(.topUpAt))
        XCTAssertTrue(e.shown[.safeMode])
        XCTAssertEqual(e.problem(.safeMode), "Not saved: The request timed out.")
    }

    func testReadingAgainKeepsAChangeOnItsWay() throws {
        var e = AIDJPreferences.Edits(try prefs(answer)) // as the phone last knew them
        XCTAssertTrue(e.settled)
        e.change(.crossfade, to: 4)
        _ = e.next()
        e.change(.aiDJ, to: false)
        var server = try prefs(answer) // read before the change got there, and changed elsewhere
        server[.safeMode] = false
        e.loaded(server)
        XCTAssertEqual(e.shown[.crossfade], 4)
        XCTAssertFalse(e.shown[.aiDJ])
        XCTAssertFalse(e.shown[.safeMode], "the rest is the server's")
        XCTAssertFalse(e.settled)
    }
}
