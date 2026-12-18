/**
 * device-request-tasks: device-change requests waiting on this officer become Tasks-tab entries, for
 * authorities where the officer holds 'vrg' only, and a read failure never fails the list. The loader is the shared
 * @votetorrent/workflows one; the label comes from the review's registrantName, as on a real review.
 */
const mockOpenSession = jest.fn();
const mockClose = jest.fn(async () => undefined);
jest.mock("../../registration/continuity-review", () => ({
	openPeerReviewSession: (...args: unknown[]) => mockOpenSession(...args),
	readOnlyReviewSign: jest.fn(),
	reassociationRegistrantLabel: (review: { name: string }) => review.name,
}));
jest.mock("../../../engines/device-user", () => ({
	getOrCreateDeviceUser: async () => ({ id: "me" }),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { loadDeviceRequestTasks } = require("../device-request-tasks");

const authorities = [
	{ id: "a-vrg", name: "County" },
	{ id: "a-noscope", name: "State" },
	{ id: "a-broken", name: "City" },
];
const officersOf: Record<string, Array<{ userId: string; scopes: string[] }>> = {
	"a-vrg": [{ userId: "me", scopes: ["vrg", "mel"] }],
	"a-noscope": [{ userId: "me", scopes: ["mel"] }],
};
const pendingOf: Record<string, Array<{ requestId: string; name: string; registrantName: string }>> = {
	"a-vrg": [{ requestId: "r1", name: "Lovelace, Ada", registrantName: "Lovelace, Ada" }],
	"a-noscope": [{ requestId: "r2", name: "Hidden", registrantName: "Hidden" }],
};

function deps(opts: { transports?: boolean; failQueue?: boolean } = {}) {
	const network = {
		getAuthoritiesByName: async () => ({ buffer: authorities }),
		openAuthority: async (id: string) => ({
			getAdminDetails: async () => {
				if (id === "a-broken") throw new Error("roster unreadable");
				return { admin: { officers: officersOf[id] ?? [] } };
			},
		}),
	};
	const association = {
		listPendingReassociations: jest.fn(async (authorityId: string) => {
			if (opts.failQueue) throw new Error("peer gone");
			return pendingOf[authorityId] ?? [];
		}),
	};
	return {
		association,
		deps: {
			getEngine: jest.fn(async (name: string) => (name === "network" ? network : association)),
			createPeerStagingTransports: opts.transports === false ? undefined : jest.fn(),
		},
	};
}

beforeEach(() => {
	mockOpenSession.mockReset();
	mockOpenSession.mockResolvedValue({ association: {}, opener: {}, close: mockClose });
	mockClose.mockClear();
});

describe("loadDeviceRequestTasks", () => {
	it("lists pending device changes only for authorities where this officer holds vrg, and closes every session", async () => {
		const { deps: d, association } = deps();
		const tasks = await loadDeviceRequestTasks(d);
		expect(tasks).toEqual([
			{ type: "device-request", requestId: "r1", authorityId: "a-vrg", authorityName: "County", registrantLabel: "Lovelace, Ada" },
		]);
		expect(association.listPendingReassociations).toHaveBeenCalledTimes(1);
		expect(mockClose).toHaveBeenCalledTimes(1);
	});

	it("lists nothing without a peer network", async () => {
		const { deps: d } = deps({ transports: false });
		expect(await loadDeviceRequestTasks(d)).toEqual([]);
		expect(mockOpenSession).not.toHaveBeenCalled();
	});

	it("a queue that cannot be read contributes nothing and does not throw", async () => {
		const { deps: d } = deps({ failQueue: true });
		expect(await loadDeviceRequestTasks(d)).toEqual([]);
		expect(mockClose).toHaveBeenCalledTimes(1);
	});
});
