import { NextResponse } from "next/server";
import { requireSameOrigin } from "@/lib/auth/origin";

const accountsRemovedResponse = () =>
	NextResponse.json({ error: "Multiple accounts are not available in this build" }, { status: 410 });

export async function GET() {
	return accountsRemovedResponse();
}

export async function POST(request: Request) {
	const originError = requireSameOrigin(request);
	if (originError) return originError;
	return accountsRemovedResponse();
}

export async function DELETE(request: Request) {
	const originError = requireSameOrigin(request);
	if (originError) return originError;
	return accountsRemovedResponse();
}
