import { BodyTooLarge, readBodyWithinLimit } from "@/lib/bounded-body";
import {
	jobRequestHeaders,
	readInspectionLink,
	Unlinked,
} from "@/lib/inspection-events";
import { authorizeSession, bearer } from "@/lib/livekit-session";

export const runtime = "nodejs";

const maxBytes = 27 * 1024 * 1024;
type Context = { params: Promise<{ sessionId: string }> };

export async function PUT(request: Request, context: Context) {
	const { sessionId } = await context.params;
	if (!authorizeSession(sessionId, bearer(request)))
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	const contentType = request.headers.get("content-type");
	if (!contentType?.toLowerCase().startsWith("multipart/form-data"))
		return Response.json(
			{ error: "Expected multipart form data" },
			{ status: 415 },
		);

	let body: Buffer | null;
	try {
		body = await readBodyWithinLimit(request, maxBytes);
	} catch (error) {
		if (error instanceof BodyTooLarge)
			return Response.json(
				{ error: "Floorplan is too large" },
				{ status: 413 },
			);
		return Response.json({ error: "Invalid floorplan" }, { status: 400 });
	}
	if (!body)
		return Response.json({ error: "Invalid floorplan" }, { status: 400 });

	try {
		const link = await readInspectionLink(sessionId);
		const headers = await jobRequestHeaders(link);
		headers.set("Content-Type", contentType);
		headers.set("X-Inspection-Session", sessionId);
		const response = await fetch(
			new URL(
				`/api/jobs/${link.job}/inspections/${link.visit}/floor`,
				link.origin,
			),
			{
				method: "PUT",
				redirect: "error",
				headers,
				body: new Uint8Array(body),
				signal: AbortSignal.timeout(60_000),
			},
		);
		await response.body?.cancel();
		return new Response(null, { status: response.status });
	} catch (error) {
		if (error instanceof Unlinked)
			return Response.json(
				{ error: "Inspection is not linked" },
				{ status: 404 },
			);
		return Response.json(
			{ error: "Floorplan upload unavailable" },
			{ status: 503 },
		);
	}
}
