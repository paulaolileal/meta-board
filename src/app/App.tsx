import { useEffect, type ReactNode } from "react";
import { Routes, Route, Navigate } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { HomePage } from "@/routes/HomePage";
import { SpreadsheetPage } from "@/routes/SpreadsheetPage";
import { SpreadsheetSetupPage } from "@/routes/SpreadsheetSetupPage";
import { BoardPage } from "@/routes/BoardPage";
import { ExtensionInstructionsPage } from "@/routes/ExtensionInstructionsPage";
import { ShareTargetPage } from "@/routes/ShareTargetPage";
import { ExtensionImportGate } from "@/modules/board/ui/ExtensionImportGate";
import { PendingImportGate } from "@/modules/board/ui/PendingImportGate";
import { Link } from "react-router-dom";
import { googleAuthService, initProvider } from "@/shared/providers/providerFactory";
import { useAuthStore } from "@/store/authStore";
import { resolveSpreadsheetId, useSpreadsheetStore } from "@/store/spreadsheetStore";

const REAUTH_TOAST_ID = "gis-reauth-required";

function useAuthSync() {
  const setUser = useAuthStore((s) => s.setUser);
  const clearUser = useAuthStore((s) => s.clearUser);
  const setInitializing = useAuthStore((s) => s.setInitializing);

  // Supabase Auth (GoTrue) owns sign-in/sign-out and its own JWT renewal —
  // this just mirrors its resolved session into the auth store. Fires once
  // immediately with whatever session supabase-js already restored (or
  // null), and again on every future sign-in/out, so there's no separate
  // silent-refresh dance to run here anymore.
  useEffect(() => {
    googleAuthService.onAuthStateChange((user) => {
      if (user) setUser(user);
      else clearUser();
      setInitializing(false);
    });
  }, [setUser, clearUser, setInitializing]);

  // lealtek-api reports a failed OAuth round-trip via ?auth_error= on the
  // return_to redirect (e.g. the user closed Google's consent screen).
  useEffect(() => {
    const url = new URL(window.location.href);
    const authError = url.searchParams.get("auth_error");
    if (!authError) return;
    toast.error(authError);
    url.searchParams.delete("auth_error");
    window.history.replaceState({}, "", url.toString());
  }, []);

  // The Google Drive access_token is tracked separately from the Supabase
  // session and can fail to renew on its own (e.g. the Drive refresh_token
  // was revoked) even while the user stays signed in. Surface a dismissible
  // prompt instead of yanking the user back to login mid-session — renewal
  // only happens on an explicit tap, which is a real user gesture and won't
  // get blocked as an unsolicited popup.
  useEffect(() => {
    googleAuthService.onReauthRequiredChange((required) => {
      if (!required) {
        toast.dismiss(REAUTH_TOAST_ID);
        return;
      }
      // Fixed id: both the proactive refresh scheduler and any API client
      // that hits a hard 401 mid-request report through this same handler —
      // dedupe them into one toast instead of stacking duplicates.
      toast.warning("Sua sessão com o Google expirou", {
        id: REAUTH_TOAST_ID,
        description: "Toque em Renovar para continuar sem perder o que você estava fazendo.",
        duration: Infinity,
        action: {
          label: "Renovar",
          onClick: () => void googleAuthService.signIn(),
        },
      });
    });
  }, []);
}

function AuthSplash() {
  return (
    <div className="flex h-screen items-center justify-center bg-background">
      <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
    </div>
  );
}

function ProtectedRoute({ children }: { children: ReactNode }) {
  const user = useAuthStore((s) => s.user);
  const isInitializing = useAuthStore((s) => s.isInitializing);
  if (isInitializing) return <AuthSplash />;
  if (!user) return <Navigate to="/" replace />;
  return <>{children}</>;
}

function SpreadsheetRoute({ children }: { children: ReactNode }) {
  const user = useAuthStore((s) => s.user);
  const isInitializing = useAuthStore((s) => s.isInitializing);
  const spreadsheetState = useSpreadsheetStore((s) => s);

  if (isInitializing) return <AuthSplash />;
  if (!user) return <Navigate to="/" replace />;

  const spreadsheetId = resolveSpreadsheetId(spreadsheetState, user);
  if (!spreadsheetId) {
    return <Navigate to="/setup" replace />;
  }

  initProvider(spreadsheetId);
  return <>{children}</>;
}

function NotFound() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-7xl font-bold text-foreground">404</h1>
        <p className="mt-4 text-muted-foreground">Página não encontrada.</p>
        <Link to="/" className="mt-6 inline-flex items-center gap-2 text-primary hover:underline">
          Voltar ao início
        </Link>
      </div>
    </div>
  );
}

export function AppRouter() {
  useAuthSync();

  return (
    <>
      <ExtensionImportGate />
      <PendingImportGate />
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/share-target" element={<ShareTargetPage />} />
        <Route
          path="/setup"
          element={
            <ProtectedRoute>
              <SpreadsheetSetupPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/extension"
          element={
            <ProtectedRoute>
              <ExtensionInstructionsPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/boards"
          element={
            <SpreadsheetRoute>
              <SpreadsheetPage />
            </SpreadsheetRoute>
          }
        />
        <Route
          path="/boards/:boardId"
          element={
            <SpreadsheetRoute>
              <BoardPage />
            </SpreadsheetRoute>
          }
        />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </>
  );
}
