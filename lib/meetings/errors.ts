import { NextResponse } from 'next/server';
import type { z } from 'zod';
import { MeetingConfigError } from './config';

const GATEWAY_AUTH_ERROR_NAME = 'GatewayAuthenticationError';

/** A request the caller can fix; answered with 400 and its Korean message. */
export class MeetingRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MeetingRequestError';
  }
}

export async function parseMeetingBody<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new MeetingRequestError('요청 본문을 읽지 못했어요.');
  }

  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new MeetingRequestError('요청 값이 올바르지 않아요.');
  }
  return parsed.data;
}

export function meetingOk<T>(data: T): NextResponse {
  return NextResponse.json({ success: true, data });
}

export function meetingErrorResponse(error: unknown, fallbackMessage: string): NextResponse {
  if (error instanceof MeetingConfigError) {
    return NextResponse.json({ success: false, error: error.message, missing: error.missing }, { status: 503 });
  }
  if (error instanceof MeetingRequestError) {
    return NextResponse.json({ success: false, error: error.message }, { status: 400 });
  }
  if (error instanceof Error && error.name === GATEWAY_AUTH_ERROR_NAME) {
    return NextResponse.json(
      { success: false, error: 'AI Gateway 인증이 없어요. 로컬은 AI_GATEWAY_API_KEY, Vercel은 OIDC 설정을 확인해 주세요.' },
      { status: 503 },
    );
  }

  console.error(`[meetings] ${fallbackMessage}`, describeError(error));
  return NextResponse.json({ success: false, error: fallbackMessage }, { status: 500 });
}

// Name and message only: SDK errors can carry the base64 audio request body.
function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.slice(0, 500);
}
