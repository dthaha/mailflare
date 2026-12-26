import { NextResponse } from "next/server";
import { sendTestDelivery } from "@/lib/email/webhooks";
import { loadOwnedWebhook } from "../utils";
import type { WebhookRouteParams } from "../types";
import { requireSameOrigin } from "@/lib/auth/origin";

export async function POST(request: Request, { params }: WebhookRouteParams) {
	const originError = requireSameOrigin(request);
	if (originError) return originError;
	const { id } = await params;
	const loaded = await loadOwnedWebhook(request, id);
	if (loaded.error) return loaded.error;

	const result = await sendTestDelivery(loaded.env, loaded.hook);
	return NextResponse.json(result);
}
