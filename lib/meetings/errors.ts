import { MeetingConfigError } from './config';

const GATEWAY_AUTH_ERROR_NAME = 'GatewayAuthenticationError';

/** A failure whose message is written for the person who ran the command. */
export class MeetingUserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MeetingUserError';
  }
}

export function userMessageFor(error: unknown): string {
  if (error instanceof MeetingUserError || error instanceof MeetingConfigError) {
    return error.message;
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return '처리 시간이 한도를 넘어서 멈췄어요. 잠시 뒤 다시 해 주세요.';
  }
  if (error instanceof Error && error.name === GATEWAY_AUTH_ERROR_NAME) {
    return 'AI Gateway 인증이 없어요. 로컬은 AI_GATEWAY_API_KEY, Vercel은 OIDC 설정을 확인해 주세요.';
  }
  return '처리 중 문제가 생겼어요. 잠시 뒤 다시 해 주세요.';
}

// Name and message only: SDK errors can carry the base64 audio request body.
export function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.slice(0, 500);
}
