import XCTest
@testable import AIDJKit

final class CoverColorsTests: XCTestCase {
    /// A cover of 32 by 32, from the shares of its colours.
    private func cover(_ parts: [(share: Double, rgb: [UInt8])]) -> [UInt8] {
        var out: [UInt8] = []
        for p in parts { for _ in 0..<Int(1024 * p.share) { out += p.rgb + [255] } }
        while out.count < 4096 { out += [0, 0, 0, 255] }
        return out
    }

    func testASmallBrightThingWinsOverALargeGreyOne() throws {
        let c = try XCTUnwrap(CoverColors.pick(rgba: cover([(0.85, [120, 118, 116]), (0.15, [220, 30, 40])])))
        XCTAssertGreaterThan(c.main[0], 0.95)
        XCTAssertLessThan(c.main[1], 0.4)
        XCTAssertNil(c.other)
    }

    func testBlackAndWhiteHasNoColour() {
        XCTAssertNil(CoverColors.pick(rgba: cover([(0.5, [250, 250, 250]), (0.3, [90, 90, 90])])))
        XCTAssertNil(CoverColors.pick(rgba: []))
    }

    func testASecondColourHasToBeAnotherOne() throws {
        let orangeAndRed = try XCTUnwrap(CoverColors.pick(rgba: cover([(0.5, [240, 120, 20]), (0.5, [230, 70, 20])])))
        XCTAssertNil(orangeAndRed.other)
        let blueToo = try XCTUnwrap(CoverColors.pick(rgba: cover([(0.6, [240, 120, 20]), (0.4, [20, 60, 230])])))
        let other = try XCTUnwrap(blueToo.other)
        XCTAssertGreaterThan(other[2], 0.95)
        XCTAssertLessThan(other[0], 0.5)
    }

    func testADarkCoverStillGivesABrightColour() throws {
        let c = try XCTUnwrap(CoverColors.pick(rgba: cover([(1, [20, 45, 20])])))
        XCTAssertEqual(c.main.max() ?? 0, 1, accuracy: 0.001)
        XCTAssertEqual(c.main[1], 1, accuracy: 0.001)
    }

    func testRedsOnBothSidesOfTheCircleAreOneRed() throws {
        // Hue 0.98 and 0.02: their mean is red, not the cyan between the two numbers.
        let c = try XCTUnwrap(CoverColors.pick(rgba: cover([(0.5, [220, 30, 52]), (0.5, [220, 52, 30])])))
        XCTAssertGreaterThan(c.main[0], 0.95)
        XCTAssertLessThan(max(c.main[1], c.main[2]), 0.45)
    }
}
