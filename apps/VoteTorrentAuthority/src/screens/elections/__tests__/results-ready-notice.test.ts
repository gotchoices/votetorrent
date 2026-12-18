/**
 * results-ready-notice.test.ts — the background "results ready to publish" reminder (user decision 2026-12-08:
 * publishing stays manual, with a reminder): Android only, only off screen, at most once per election per launch.
 */
import { Platform } from "react-native";

let mockForeground = false;
const mockPostAppNotice = jest.fn(async (_notice: unknown) => true);
jest.mock("@votetorrent/attestation-native", () => ({
	isAppInForeground: () => mockForeground,
	postAppNotice: (notice: unknown) => mockPostAppNotice(notice),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { noticeResultsReady, __resetResultsReadyNoticesForTests } = require("../results-ready-notice") as typeof import("../results-ready-notice");

const t = (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key);
const originalOS = Platform.OS;
const setOS = (os: string) => Object.defineProperty(Platform, "OS", { value: os, configurable: true });

beforeEach(() => {
	__resetResultsReadyNoticesForTests();
	mockForeground = false;
	mockPostAppNotice.mockReset();
	mockPostAppNotice.mockImplementation(async () => true);
	setOS("android");
});

afterAll(() => setOS(originalOS));

describe("noticeResultsReady", () => {
	it("posts one tap-to-open notice naming the election when the app is in the background on Android", async () => {
		await expect(noticeResultsReady({ electionId: "e1", electionTitle: "Fruit poll", t })).resolves.toBe(true);
		expect(mockPostAppNotice).toHaveBeenCalledTimes(1);
		expect(mockPostAppNotice).toHaveBeenCalledWith({
			channelName: "resultsReadyNoticeChannel",
			title: 'resultsReadyNoticeTitle:{"election":"Fruit poll"}',
			text: "resultsReadyNoticeText",
		});
	});

	it("posts at most once per election per launch, and still posts for another election", async () => {
		await noticeResultsReady({ electionId: "e1", electionTitle: "Fruit poll", t });
		await expect(noticeResultsReady({ electionId: "e1", electionTitle: "Fruit poll", t })).resolves.toBe(false);
		expect(mockPostAppNotice).toHaveBeenCalledTimes(1);
		await noticeResultsReady({ electionId: "e2", t });
		expect(mockPostAppNotice).toHaveBeenCalledTimes(2);
		expect((mockPostAppNotice.mock.calls[1]![0] as { title: string }).title).toBe("resultsReadyNoticeTitleNoName");
	});

	it("posts nothing while the app is on screen (the screen shows its own reminder), and may post later off screen", async () => {
		mockForeground = true;
		await expect(noticeResultsReady({ electionId: "e1", t })).resolves.toBe(false);
		expect(mockPostAppNotice).not.toHaveBeenCalled();
		mockForeground = false;
		await expect(noticeResultsReady({ electionId: "e1", t })).resolves.toBe(true);
	});

	it("is a no-op on iOS", async () => {
		setOS("ios");
		await expect(noticeResultsReady({ electionId: "e1", electionTitle: "Fruit poll", t })).resolves.toBe(false);
		expect(mockPostAppNotice).not.toHaveBeenCalled();
	});

	it("never throws: a refused or failing post resolves false and is not retried in this launch", async () => {
		mockPostAppNotice.mockImplementation(async () => {
			throw new Error("notice-failed");
		});
		await expect(noticeResultsReady({ electionId: "e1", t })).resolves.toBe(false);
		await expect(noticeResultsReady({ electionId: "e1", t })).resolves.toBe(false);
		expect(mockPostAppNotice).toHaveBeenCalledTimes(1);
	});
});
