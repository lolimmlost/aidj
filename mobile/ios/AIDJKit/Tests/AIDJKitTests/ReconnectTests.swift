import XCTest
@testable import AIDJKit

/// When the app looks for the server and its page again, and what it does when they are back.
final class ReconnectTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    private func at(_ s: TimeInterval) -> Date { t0.addingTimeInterval(s) }

    /// The seconds at which it looks, asked every half second, when nobody answers.
    private func looks(_ r: inout Reconnect, from: TimeInterval, to: TimeInterval) -> [TimeInterval] {
        stride(from: from, through: to, by: 0.5).filter { s in
            guard r.isTimeToLook(now: at(s)) else { return false }
            let found = r.looked(answered: false, now: at(s))
            XCTAssertFalse(found.load || found.after != nil)
            return true
        }
    }

    /// Opened, and its page couldn't be loaded.
    private func opened(network: Bool = true) -> Reconnect {
        var r = Reconnect(now: t0)
        r.network(up: network, now: t0)
        r.pageFailed()
        return r
    }

    /// Opened with the server there.
    private func running() -> Reconnect {
        var r = Reconnect(now: t0)
        r.pageLoaded()
        return r
    }

    func testAPageThatLoadsNeedsNothing() {
        var r = Reconnect(now: t0)
        XCTAssertTrue(r.isWatching)
        XCTAssertFalse(r.isTimeToLook(now: at(5)), "it is on its way")
        r.pageLoaded()
        XCTAssertFalse(r.isWatching)
        XCTAssertFalse(r.isAway)
    }

    func testLooksLessAndLessOftenWhileTheServerDoesNotAnswer() {
        var r = opened()
        XCTAssertFalse(r.isAway, "that isn't known yet")
        XCTAssertEqual(looks(&r, from: 0, to: 130), [0, 2, 5, 10, 20, 35, 65, 95, 125])
        XCTAssertTrue(r.isAway)
    }

    func testLoadsThePageOnceTheServerAnswers() {
        var r = opened()
        _ = looks(&r, from: 0, to: 12)
        let found = r.looked(answered: true, now: at(20))
        XCTAssertTrue(found.load)
        XCTAssertEqual(found.after, 20)
        XCTAssertFalse(r.isAway, "the native screens can load by now")
        r.pageStarted(now: at(20))
        XCTAssertFalse(r.isTimeToLook(now: at(60)), "not while it loads: another start would throw it away")
        r.pageLoaded()
        XCTAssertFalse(r.isWatching)
    }

    /// Flight mode off: iOS says so, and that is worth a look at once.
    func testLooksAtOnceWhenTheNetworkIsBack() {
        var r = opened(network: false)
        XCTAssertTrue(r.isAway)
        XCTAssertEqual(looks(&r, from: 0, to: 100), [0, 30, 60, 90], "without a network only in case iOS is wrong")
        r.network(up: true, now: at(100.2))
        XCTAssertEqual(looks(&r, from: 100.5, to: 111), [100.5, 102.5, 105.5, 110.5], "the first moments of a network often fail")
    }

    /// From a Wi-Fi without internet to mobile data.
    func testLooksAtOnceWithAnotherNetwork() {
        var r = opened()
        _ = looks(&r, from: 0, to: 100)
        XCTAssertFalse(r.isTimeToLook(now: at(101)))
        r.network(up: true, now: at(101))
        XCTAssertTrue(r.isTimeToLook(now: at(101)))
    }

    /// Away for an hour, most of it in a pocket: only what somebody had to wait for counts.
    func testLooksAtOnceWhenTheAppIsOpened() {
        var r = opened()
        _ = looks(&r, from: 0, to: 100)
        r.opened(now: at(3600))
        XCTAssertTrue(r.isTimeToLook(now: at(3600)))
        XCTAssertEqual(r.looked(answered: true, now: at(3600.5)).after, 0.5)
    }

    /// The page was there all along: only what the native screens couldn't load meanwhile.
    func testANetworkThatWasGoneForAMomentDoesNotLoadThePageAgain() {
        var r = running()
        r.network(up: false, now: at(10))
        XCTAssertTrue(r.isAway)
        r.network(up: true, now: at(12))
        XCTAssertTrue(r.isTimeToLook(now: at(12)))
        let found = r.looked(answered: true, now: at(12.5))
        XCTAssertFalse(found.load)
        XCTAssertEqual(found.after, 2.5)
        XCTAssertFalse(r.isWatching)
    }

    /// The server is started again: no word from the system, but a list doesn't load.
    func testAScreenThatGetsNoAnswerIsAReasonToLook() {
        var r = running()
        r.noAnswer()
        XCTAssertTrue(r.isTimeToLook(now: at(5)))
        XCTAssertFalse(r.isAway, "that isn't known yet")
        _ = r.looked(answered: false, now: at(5))
        XCTAssertTrue(r.isAway)
        r.noAnswer()
        XCTAssertFalse(r.isTimeToLook(now: at(6)), "one more changes nothing")
        XCTAssertEqual(r.looked(answered: true, now: at(12)).after, 7)
        XCTAssertFalse(r.isWatching)
    }

    /// It was only that one question: asked again by itself it could go round and round.
    func testAScreenThatFailsWhileTheServerAnswersIsNotLoadedAgain() {
        var r = running()
        r.noAnswer()
        let found = r.looked(answered: true, now: at(5))
        XCTAssertFalse(found.load)
        XCTAssertNil(found.after)
        XCTAssertFalse(r.isWatching)
    }

    /// The server answers, but its page fails time and again: that isn't offline.
    func testAPageThatKeepsFailingIsNotLoadedInALoop() {
        var r = opened()
        var starts: [TimeInterval] = []
        for s in stride(from: 0.0, through: 130, by: 0.5) where r.isTimeToLook(now: at(s)) {
            let found = r.looked(answered: true, now: at(s))
            XCTAssertTrue(found.load)
            XCTAssertNil(found.after)
            starts.append(s)
            r.pageStarted(now: at(s))
            r.pageFailed()
            XCTAssertFalse(r.isAway)
        }
        XCTAssertEqual(starts, [0, 2, 5, 10, 20, 35, 65, 95, 125])
    }

    /// Seen on 2026-12-23: on a bad connection the page never came, and nothing ever tried again.
    func testAPageThatHangsIsGivenUpAndASlowOneIsNot() {
        var r = Reconnect(now: t0)
        for s in 0..<300 { // a bit more every 20 s
            r.pageGot(to: 0.1 + Double(s / 20) * 0.05, now: at(Double(s)))
            XCTAssertFalse(r.givesUpPage(now: at(Double(s))))
        }
        for s in 300..<370 { r.pageGot(to: 0.8, now: at(Double(s))) }
        XCTAssertFalse(r.givesUpPage(now: at(370)))
        XCTAssertTrue(r.givesUpPage(now: at(391)))
        XCTAssertFalse(r.givesUpPage(now: at(500)), "once")
        XCTAssertTrue(r.isTimeToLook(now: at(391.5)))
    }

    /// The connection was lost half way: the page is there to look at, but nothing in it works.
    func testAPageThatLostAPartIsLoadedAgain() {
        var r = Reconnect(now: t0)
        var starts: [TimeInterval] = []
        for s in stride(from: 0.0, through: 400, by: 0.5) {
            r.pageGot(to: 1, now: at(s))
            guard r.givesUpPage(now: at(s)) else { continue }
            XCTAssertTrue(r.looked(answered: true, now: at(s)).load)
            r.pageStarted(now: at(s))
            starts.append(s)
        }
        XCTAssertEqual(starts, [10.5, 31.5, 72.5, 153.5, 314.5], "and hardly ever again if it is only taken for one")
        r.pageLoaded()
        XCTAssertFalse(r.isWatching)
    }

    /// iOS stops the app in the background, and the clock goes on.
    func testAPageGetsItsTimeAgainWhenTheAppIsOpened() {
        var r = Reconnect(now: t0)
        r.pageGot(to: 0.3, now: at(1))
        r.opened(now: at(3600))
        XCTAssertFalse(r.givesUpPage(now: at(3601)))
        XCTAssertTrue(r.givesUpPage(now: at(3691)))
    }

    /// The page came through although the system says there is no network.
    func testAPageThatComesIsAReasonToLook() {
        var r = opened(network: false)
        _ = looks(&r, from: 0, to: 1)
        r.pageStarted(now: at(5))
        r.pageLoaded()
        XCTAssertTrue(r.isAway)
        XCTAssertTrue(r.isTimeToLook(now: at(6)))
        XCTAssertFalse(r.looked(answered: true, now: at(6)).load)
        XCTAssertFalse(r.isWatching)
    }

    func testKnowsOurServerFromAHotelsSignInPage() {
        XCTAssertTrue(Reconnect.isServer(status: 200, Data(#"{"status":"ok","timestamp":"2026-12-25T21:42:40.444Z","checks":{"database":{"status":"ok","latencyMs":1}}}"#.utf8)))
        XCTAssertFalse(Reconnect.isServer(status: 503, Data(#"{"status":"unavailable"}"#.utf8)))
        XCTAssertFalse(Reconnect.isServer(status: 200, Data("<html><title>Welcome! Room number?</title></html>".utf8)))
        XCTAssertFalse(Reconnect.isServer(status: 200, Data(#"["ok"]"#.utf8)))
    }
}
