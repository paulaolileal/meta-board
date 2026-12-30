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
