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

import { PUT } from "@/app/api/livekit/session/[sessionId]/inspection/floor/route";

const sessionId = "session";
const link = {
	job: "1".repeat(32),
	visit: "2".repeat(32),
	token: "3".repeat(64),
	origin: "https://jobs.test",
};
const context = { params: Promise.resolve({ sessionId }) };

function request(body: BodyInit | null, headers: HeadersInit = {}) {
	return new Request("https://floorplan.test/", {
		method: "PUT",
		duplex: "half",
		headers: {
			authorization: "Bearer device-token",
			"content-type": "multipart/form-data; boundary=upload",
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

it("requires the device session credential before touching the upload", async () => {
	mocks.authorizeSession.mockReturnValue(false);
	const response = await PUT(request("floor"), context);
	expect(response.status).toBe(401);
	expect(mocks.readInspectionLink).not.toHaveBeenCalled();
});

it("bounds multipart uploads even when they do not declare a length", async () => {
	const chunks = [new Uint8Array(27 * 1024 * 1024), new Uint8Array([1])];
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

it("forwards the exact multipart asset with visit and server authorization", async () => {
	const upload = new Uint8Array([45, 45, 117, 112, 108, 111, 97, 100]);
	const sent: { url?: URL; init?: RequestInit } = {};
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: string | URL, init?: RequestInit) => {
			sent.url = new URL(input);
			sent.init = init;
			return new Response(null, { status: 409 });
		}),
	);
	mocks.jobRequestHeaders.mockResolvedValue(
		new Headers({
			Authorization: `Bearer ${link.token}`,
			"X-Serverless-Authorization": "Bearer service-token",
		}),
	);

	const response = await PUT(request(upload), context);
	expect(response.status).toBe(409);
	expect(sent.url?.toString()).toBe(
		`https://jobs.test/api/jobs/${link.job}/inspections/${link.visit}/floor`,
	);
	expect(sent.init?.method).toBe("PUT");
	expect(sent.init?.redirect).toBe("error");
	expect(new Headers(sent.init?.headers).get("authorization")).toBe(
		`Bearer ${link.token}`,
	);
	expect(
		new Headers(sent.init?.headers).get("x-serverless-authorization"),
	).toBe("Bearer service-token");
	expect(new Headers(sent.init?.headers).get("x-inspection-session")).toBe(
		sessionId,
	);
	expect(new Uint8Array(sent.init?.body as Buffer)).toEqual(upload);
});
