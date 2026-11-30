// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	authorizeSession: vi.fn(),
	readInspectionLink: vi.fn(),
	jobRequestHeaders: vi.fn(),
}));

vi.mock("@/lib/livekit-session", () => ({
	authorizeSession: mocks.authorizeSession,
	bearer: (request: Request) =>
		/^Bearer ([^\s]+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ??
		"",
}));
vi.mock("@/lib/inspection-events", () => ({
	readInspectionLink: mocks.readInspectionLink,
	jobRequestHeaders: mocks.jobRequestHeaders,
	Unlinked: class Unlinked extends Error {},
}));

import { PUT } from "@/app/api/livekit/session/[sessionId]/inspection/floor/draft/route";

const sessionId = "session";
const link = {
	job: "1".repeat(32),
	visit: "2".repeat(32),
	token: "3".repeat(64),
	origin: "https://jobs.test",
};
const context = { params: Promise.resolve({ sessionId }) };
const draft = {
	capturedAt: 1_795_430_000_000,
	walls: [],
	doors: [],
	windows: [],
	rooms: [
		{
			id: "9C0B46D0-D753-42DD-BC30-4508204EB446",
			name: " Kitchen ",
			polygon: [
				{ x: 0, y: 0 },
				{ x: 1, y: 0 },
				{ x: 1, y: 1 },
			],
		},
	],
};

function request(body: BodyInit | null, headers: HeadersInit = {}) {
	return new Request("https://floorplan.test/", {
		method: "PUT",
		duplex: "half",
		headers: {
			authorization: "Bearer device-token",
			"content-type": "application/json",
			...headers,
		},
		body,
	} as RequestInit & { duplex: "half" });
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.authorizeSession.mockReturnValue(true);
	mocks.readInspectionLink.mockResolvedValue(link);
	mocks.jobRequestHeaders.mockResolvedValue(
		new Headers({ Authorization: `Bearer ${link.token}` }),
	);
});

it("requires the device session credential before reading a draft", async () => {
	mocks.authorizeSession.mockReturnValue(false);
	const response = await PUT(request(JSON.stringify(draft)), context);
	expect(response.status).toBe(401);
	expect(mocks.readInspectionLink).not.toHaveBeenCalled();
});

it("bounds JSON drafts without a declared length", async () => {
	const chunks = [new Uint8Array(1024 * 1024), new Uint8Array([1])];
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			const chunk = chunks.shift();
			if (chunk) controller.enqueue(chunk);
			else controller.close();
		},
	});
	const response = await PUT(request(stream), context);
	expect(response.status).toBe(413);
	expect(mocks.readInspectionLink).not.toHaveBeenCalled();
});

it("forwards the normalized geometry with visit and server authorization", async () => {
	const sent: { url?: URL; init?: RequestInit } = {};
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL, init?: RequestInit) => {
			sent.url = new URL(input);
			sent.init = init;
			return new Response(null, { status: 202 });
		}),
	);
	mocks.jobRequestHeaders.mockResolvedValue(
		new Headers({
			Authorization: `Bearer ${link.token}`,
			"X-Serverless-Authorization": "Bearer service-token",
		}),
	);

	const response = await PUT(request(JSON.stringify(draft)), context);
	expect(response.status).toBe(202);
	expect(sent.url?.toString()).toBe(
		`https://jobs.test/api/jobs/${link.job}/inspections/${link.visit}/floor/draft`,
	);
	expect(sent.init?.method).toBe("PUT");
	expect(new Headers(sent.init?.headers).get("authorization")).toBe(
		`Bearer ${link.token}`,
	);
	expect(
		new Headers(sent.init?.headers).get("x-serverless-authorization"),
	).toBe("Bearer service-token");
	expect(new Headers(sent.init?.headers).get("x-inspection-session")).toBe(
		sessionId,
	);
	expect(JSON.parse(String(sent.init?.body))).toEqual({
		...draft,
		rooms: [{ ...draft.rooms[0], name: "Kitchen" }],
	});
});

it("rejects snapshots containing device pose or an image", async () => {
	const response = await PUT(
		request(JSON.stringify({ ...draft, image: "not-permitted" })),
		context,
	);
	expect(response.status).toBe(400);
	expect(mocks.readInspectionLink).not.toHaveBeenCalled();
});
