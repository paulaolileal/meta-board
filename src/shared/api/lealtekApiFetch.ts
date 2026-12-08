import { GoogleAuthError, type GoogleAuthService } from "@/shared/auth/GoogleAuthService";

/**
 * fetch() wrapper for lealtek-api routes that aren't talking to
 * googleapis.com directly (/api/ai/*, /api/tools/*) — authenticated with the
 * Supabase session JWT, distinct from the Google Drive access_token
 * googleApiFetch.ts uses for the Sheets/Drive REST APIs. Centralizes the
 * "attach a fresh token, retry once on a surprise 401" dance, same contract
 * as googleApiFetch.
 */
export async function lealtekApiFetch(
  auth: GoogleAuthService,
  input: string,
  init: RequestInit = {},
): Promise<Response> {
  const token = await auth.ensureValidSupabaseToken();
  const res = await fetch(input, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
  });

  if (res.status !== 401) return res;

  const freshToken = await auth.ensureValidSupabaseToken({ forceRefresh: true });
  const retryRes = await fetch(input, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${freshToken}` },
  });

  if (retryRes.status === 401) {
    auth.notifyReauthRequired();
    throw new GoogleAuthError();
  }

  return retryRes;
}
