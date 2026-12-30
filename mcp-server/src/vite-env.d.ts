// The type-check graph reaches the app's supabaseClient.ts through type-only
// imports of GoogleAuthService. Declaring `env` satisfies tsc without pulling
// Vite's types into this Node package.
interface ImportMeta {
  readonly env: Record<string, string | undefined>;
}
