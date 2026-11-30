import { BodyTooLarge, readBodyWithinLimit } from "@/lib/bounded-body";
import {
	jobRequestHeaders,
	readInspectionLink,
	Unlinked,
} from "@/lib/inspection-events";
import { floorDraftSchema } from "@/lib/inspection-spatial";
import { authorizeSession, bearer } from "@/lib/livekit-session";

export const runtime = "nodejs";

const maxBytes = 1024 * 1024;
type Context = { params: Promise<{ sessionId: string }> };

export async function PUT(request: Request, context: Context) {
	const { sessionId } = await context.params;
	if (!authorizeSession(sessionId, bearer(request)))
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	if (
		!request.headers
			.get("content-type")
			?.toLowerCase()
			.startsWith("application/json")
	)
		return Response.json({ error: "Expected JSON" }, { status: 415 });

	let body: Buffer | null;
	try {
		body = await readBodyWithinLimit(request, maxBytes);
	} catch (error) {
		if (error instanceof BodyTooLarge)
			return Response.json({ error: "Draft is too large" }, { status: 413 });
		return Response.json({ error: "Invalid draft" }, { status: 400 });
	}
	if (!body) return Response.json({ error: "Invalid draft" }, { status: 400 });

	let draft: unknown;
	try {
		draft = JSON.parse(body.toString("utf8"));
	} catch {
		return Response.json({ error: "Invalid draft" }, { status: 400 });
	}
	const input = floorDraftSchema.safeParse(draft);
	if (!input.success)
		return Response.json({ error: "Invalid draft" }, { status: 400 });

	try {
		const link = await readInspectionLink(sessionId);
		const headers = await jobRequestHeaders(link);
		headers.set("Content-Type", "application/json");
		headers.set("X-Inspection-Session", sessionId);
		const response = await fetch(
			new URL(
				`/api/jobs/${link.job}/inspections/${link.visit}/floor/draft`,
				link.origin,
			),
			{
				method: "PUT",
				redirect: "error",
				headers,
				body: JSON.stringify(input.data),
				signal: AbortSignal.timeout(10_000),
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
		return Response.json({ error: "Floor draft unavailable" }, { status: 503 });
	}
}
