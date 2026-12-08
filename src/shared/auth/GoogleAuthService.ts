import { supabase } from "./supabaseClient";

export interface UserInfo {
  id: string;
  name: string;
  email: string;
  picture: string;
}

// Thrown by ensureValidToken()/ensureValidSupabaseToken() (and the fetch
// wrappers built on them) when no valid token could be obtained without user
// interaction. Distinguishable via `instanceof` so callers (API clients,
// mutation hooks, the global query cache) can route it to the
// non-destructive "Renovar" prompt instead of a generic failure toast.
export class GoogleAuthError extends Error {
  constructor(message = "Sua sessão com o Google expirou. Toque em Renovar para continuar.") {
    super(message);
    this.name = "GoogleAuthError";
  }
}

const DRIVE_TOKEN_SESSION_KEY = "mb:auth:driveToken";
// Tracks, per Supabase user id, whether we already have a Drive
// provider_refresh_token persisted server-side — mirrors the conditional
// `prompt=consent` rule in lealtek-api's old /api/auth/login: Google only
// reliably re-issues a refresh_token when consent is re-prompted, so we only
// force that prompt the first time, before we know we have one.
const DRIVE_CONSENT_STORAGE_KEY = "lealtek:driveConsentGranted";
const DRIVE_EXPIRY_BUFFER_MS = 30_000;
const DRIVE_PROACTIVE_REFRESH_BEFORE_MS = 5 * 60 * 1000;
// Backoff schedule for retrying a failed silent proactive refresh before
// giving up and asking the user to re-authenticate interactively.
const DRIVE_PROACTIVE_RETRY_DELAYS_MS = [30_000, 60_000, 120_000];

interface StoredDriveToken {
  token: string;
  expiresAt: number;
}

function userInfoFromSupabaseUser(user: {
  id: string;
  email?: string;
  user_metadata?: Record<string, unknown>;
}): UserInfo {
  const meta = user.user_metadata ?? {};
  return {
    id: user.id,
    name: (meta.full_name as string) ?? (meta.name as string) ?? user.email ?? "",
    email: user.email ?? "",
    picture: (meta.avatar_url as string) ?? (meta.picture as string) ?? "",
  };
}

// Talks to Supabase Auth (GoTrue), the stack's native self-hosted identity
// provider shared with agent-board/syncr/pokemon-world/dice-n-tales/home-stock.
// GoTrue owns sign-in/sign-out and its own JWT renewal, but it never hands out
// a long-lived Google access token by itself — the Drive access_token (needed
// to call googleapis.com directly) is tracked separately here and refreshed
// through lealtek-api's /api/auth/drive-access-token, which reads the
// provider_refresh_token persisted at sign-in time via /api/auth/drive-token.
export class GoogleAuthService {
  private apiBaseUrl: string;
  private _reauthRequiredHandler: ((required: boolean) => void) | null = null;
  private _authStateHandlers: Array<(user: UserInfo | null) => void> = [];
  private _currentUser: UserInfo | null = null;
  private _sessionResolved = false;

  private _driveAccessToken: string | null = null;
  private _driveExpiresAt = 0;
  private _driveRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private _driveRetryCount = 0;
  private _inFlightDriveRefresh: Promise<string | null> | null = null;

  constructor(apiBaseUrl: string) {
    this.apiBaseUrl = apiBaseUrl;
    this.loadDriveTokenFromSession();

    supabase.auth.onAuthStateChange((event, session) => {
      this._sessionResolved = true;
      this._currentUser = session?.user ? userInfoFromSupabaseUser(session.user) : null;

      if (event === "SIGNED_IN" && session?.provider_refresh_token) {
        void this.persistDriveRefreshToken(
          session.access_token,
          session.provider_refresh_token,
          session.user.id,
        );
      }
      if (event === "SIGNED_OUT") {
        this.clearDriveTokenState();
        this._reauthRequiredHandler?.(false);
      }

      this._authStateHandlers.forEach((handler) => handler(this._currentUser));
    });

    if (this._driveAccessToken) this.scheduleProactiveDriveRefresh();
    // setTimeout is throttled/suspended for backgrounded tabs and sleeping
    // laptops, so the scheduled refresh above can simply never fire while
    // away. Re-check the moment the tab is usable again instead of waiting
    // for the next API call to discover the token is dead.
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => this.revalidateOnResume());
      window.addEventListener("focus", () => this.revalidateOnResume());
    }
  }

  // Fires once immediately with whatever session supabase-js already
  // restored (or null) once that's resolved, and again on every future
  // sign-in/out — lets callers mirror the Supabase session into app state
  // without polling isAuthenticated().
  onAuthStateChange(handler: (user: UserInfo | null) => void): void {
    this._authStateHandlers.push(handler);
    if (this._sessionResolved) handler(this._currentUser);
  }

  isAuthenticated(): boolean {
    return this._currentUser !== null;
  }

  // Lets callers show a non-blocking "session expiring" prompt instead of a
  // hard sign-out when background silent refresh can't recover a token.
  onReauthRequiredChange(handler: (required: boolean) => void): void {
    this._reauthRequiredHandler = handler;
  }

  // Lets a request wrapper report a hard auth failure discovered mid-flight
  // (e.g. a 401 from the API despite a locally "valid" token) through the
  // same non-destructive prompt used by the proactive refresh scheduler.
  notifyReauthRequired(): void {
    this._reauthRequiredHandler?.(true);
  }

  // Interactive sign-in: full-page redirect through Supabase Auth (GoTrue) to
  // Google — same navigation shape as the old lealtek-api redirect (not a
  // popup), more robust in installed PWAs and mobile browsers, and in-app
  // browsers are still screened out before ever reaching this call (see
  // isInAppBrowser). `prompt=consent` is only forced when we don't yet know
  // we have a Drive provider_refresh_token persisted for this user.
  async signIn(): Promise<void> {
    const uid = this._currentUser?.id;
    const needsConsent = !uid || !this.hasDriveConsentRecorded(uid);
    await supabase.auth.signInWithOAuth({
      provider: "google",
      options: {
        scopes: "https://www.googleapis.com/auth/drive.file openid email profile",
        queryParams: {
          access_type: "offline",
          ...(needsConsent ? { prompt: "consent" } : {}),
        },
      },
    });
  }

  async signOut(): Promise<void> {
    this.cancelProactiveDriveRefresh();
    this.clearDriveTokenState();
    this._reauthRequiredHandler?.(false);
    await supabase.auth.signOut();
  }

  // Supabase session JWT — authenticates against lealtek-api routes that
  // aren't talking to googleapis.com directly (e.g. /api/ai/*,
  // /api/tools/*). GoTrue's own client renews this automatically in the
  // background; forceRefresh only matters when the server just rejected a
  // token we believed was still valid.
  async ensureValidSupabaseToken(opts?: { forceRefresh?: boolean }): Promise<string> {
    if (opts?.forceRefresh) {
      const { data, error } = await supabase.auth.refreshSession();
      if (error || !data.session) {
        this._reauthRequiredHandler?.(true);
        throw new GoogleAuthError();
      }
      return data.session.access_token;
    }
    const { data } = await supabase.auth.getSession();
    if (!data.session) {
      this._reauthRequiredHandler?.(true);
      throw new GoogleAuthError();
    }
    return data.session.access_token;
  }

  // Google Drive access_token — used for direct googleapis.com calls
  // (Sheets/Drive). Deliberately never falls back to an interactive
  // signIn(): that would navigate the whole tab away from inside a
  // background fetch/mutation with no user gesture behind it. Throws
  // GoogleAuthError when no valid token could be obtained silently.
  async ensureValidToken(opts?: { forceRefresh?: boolean }): Promise<string> {
    const token = await this.ensureFreshDriveToken(opts);
    if (!token) {
      this._reauthRequiredHandler?.(true);
      throw new GoogleAuthError();
    }
    return token;
  }

  private hasDriveConsentRecorded(uid: string): boolean {
    try {
      const raw = localStorage.getItem(DRIVE_CONSENT_STORAGE_KEY);
      if (!raw) return false;
      const map = JSON.parse(raw) as Record<string, boolean>;
      return !!map[uid];
    } catch {
      return false;
    }
  }

  private recordDriveConsent(uid: string): void {
    try {
      const raw = localStorage.getItem(DRIVE_CONSENT_STORAGE_KEY);
      const map = raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
      map[uid] = true;
      localStorage.setItem(DRIVE_CONSENT_STORAGE_KEY, JSON.stringify(map));
    } catch {
      // ignore — worst case, next sign-in forces prompt=consent again
    }
  }

  // Sends the Google provider_refresh_token (only present right after an
  // interactive sign-in with prompt=consent) to lealtek-api so it can mint
  // Drive access tokens on our behalf later via /api/auth/drive-access-token.
  private async persistDriveRefreshToken(
    supabaseAccessToken: string,
    providerRefreshToken: string,
    uid: string,
  ): Promise<void> {
    try {
      const res = await fetch(`${this.apiBaseUrl}/api/auth/drive-token`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${supabaseAccessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ refresh_token: providerRefreshToken }),
      });
      if (res.ok) this.recordDriveConsent(uid);
    } catch {
      // best-effort — recordDriveConsent didn't run, so the next sign-in
      // will force prompt=consent again and get another chance to persist it
    }
  }

  private async fetchDriveAccessToken(): Promise<{
    access_token: string;
    expires_in: number;
  } | null> {
    const { data } = await supabase.auth.getSession();
    const supabaseToken = data.session?.access_token;
    if (!supabaseToken) return null;
    try {
      const res = await fetch(`${this.apiBaseUrl}/api/auth/drive-access-token`, {
        method: "POST",
        headers: { Authorization: `Bearer ${supabaseToken}` },
      });
      if (!res.ok) return null;
      return (await res.json()) as { access_token: string; expires_in: number };
    } catch {
      return null;
    }
  }

  private async ensureFreshDriveToken(opts?: { forceRefresh?: boolean }): Promise<string | null> {
    if (this._inFlightDriveRefresh) return this._inFlightDriveRefresh;

    if (!opts?.forceRefresh) {
      const cached = this.getCachedDriveToken();
      if (cached) return cached;
    }

    this._inFlightDriveRefresh = this.fetchDriveAccessToken()
      .then((result) => {
        if (!result) return null;
        this.setDriveToken(result.access_token, result.expires_in);
        return result.access_token;
      })
      .finally(() => {
        this._inFlightDriveRefresh = null;
      });
    return this._inFlightDriveRefresh;
  }

  private getCachedDriveToken(): string | null {
    if (this._driveAccessToken && Date.now() < this._driveExpiresAt - DRIVE_EXPIRY_BUFFER_MS) {
      return this._driveAccessToken;
    }
    return this.loadDriveTokenFromSession() ? this._driveAccessToken : null;
  }

  private setDriveToken(token: string, expiresIn: number): void {
    const expiresAt = Date.now() + expiresIn * 1000;
    this._driveAccessToken = token;
    this._driveExpiresAt = expiresAt;
    try {
      sessionStorage.setItem(DRIVE_TOKEN_SESSION_KEY, JSON.stringify({ token, expiresAt }));
    } catch {
      // sessionStorage unavailable (private mode) — token stays in memory
    }
    this._driveRetryCount = 0;
    this._reauthRequiredHandler?.(false);
    this.scheduleProactiveDriveRefresh();
  }

  private loadDriveTokenFromSession(): boolean {
    try {
      const raw = sessionStorage.getItem(DRIVE_TOKEN_SESSION_KEY);
      if (!raw) return false;
      const stored = JSON.parse(raw) as StoredDriveToken;
      if (Date.now() >= stored.expiresAt - DRIVE_EXPIRY_BUFFER_MS) return false;
      this._driveAccessToken = stored.token;
      this._driveExpiresAt = stored.expiresAt;
      return true;
    } catch {
      return false;
    }
  }

  private clearDriveTokenState(): void {
    this.cancelProactiveDriveRefresh();
    this._driveAccessToken = null;
    this._driveExpiresAt = 0;
    this._inFlightDriveRefresh = null;
    try {
      sessionStorage.removeItem(DRIVE_TOKEN_SESSION_KEY);
    } catch {
      // ignore
    }
  }

  private scheduleProactiveDriveRefresh(): void {
    this.cancelProactiveDriveRefresh();
    this._driveRetryCount = 0;
    const msUntilRefresh = this._driveExpiresAt - Date.now() - DRIVE_PROACTIVE_REFRESH_BEFORE_MS;
    if (msUntilRefresh > 0) {
      this._driveRefreshTimer = setTimeout(() => this.attemptProactiveDriveRefresh(), msUntilRefresh);
    }
  }

  // Background renewal must stay silent — signIn() navigates the whole tab
  // away, which would be a jarring "flash" if triggered automatically every
  // ~55 min. On failure, retry a few times with backoff before asking for
  // interaction.
  private attemptProactiveDriveRefresh(): void {
    this.ensureFreshDriveToken({ forceRefresh: true }).then((token) => {
      if (token) return;
      const delay = DRIVE_PROACTIVE_RETRY_DELAYS_MS[this._driveRetryCount];
      if (delay !== undefined) {
        this._driveRetryCount += 1;
        this._driveRefreshTimer = setTimeout(() => this.attemptProactiveDriveRefresh(), delay);
        return;
      }
      this._driveRetryCount = 0;
      this._reauthRequiredHandler?.(true);
    });
  }

  // Runs on visibilitychange/focus. If the Drive token is still locally
  // valid, this just re-arms the timer against the real remaining time (a
  // suspended tab can leave the old setTimeout wildly late). If it already
  // expired outright while we were away, recover immediately. Only bothers
  // retrying for a signed-in user — no point silently refreshing for a
  // visitor on the login screen.
  private revalidateOnResume(): void {
    if (typeof document === "undefined" || document.visibilityState === "hidden") return;
    if (!this._currentUser) return;
    if (this.getCachedDriveToken()) {
      this.scheduleProactiveDriveRefresh();
    } else {
      this.attemptProactiveDriveRefresh();
    }
  }

  private cancelProactiveDriveRefresh(): void {
    if (this._driveRefreshTimer !== null) {
      clearTimeout(this._driveRefreshTimer);
      this._driveRefreshTimer = null;
    }
  }
}
