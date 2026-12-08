import { create } from "zustand";
import { persist } from "zustand/middleware";

interface SpreadsheetUser {
  id: string;
  email: string;
}

interface SpreadsheetState {
  byEmail: Record<string, string>;
  byUserId: Record<string, string>;
  setSpreadsheetId: (user: SpreadsheetUser, id: string) => void;
  clearSpreadsheetId: (user: SpreadsheetUser) => void;
}

export const useSpreadsheetStore = create<SpreadsheetState>()(
  persist(
    (set) => ({
      byEmail: {},
      byUserId: {},
      setSpreadsheetId: (user, id) =>
        set((s) => ({
          byEmail: { ...s.byEmail, [user.email]: id },
          byUserId: { ...s.byUserId, [user.id]: id },
        })),
      clearSpreadsheetId: (user) =>
        set((s) => {
          const nextByEmail = { ...s.byEmail };
          const nextByUserId = { ...s.byUserId };
          delete nextByEmail[user.email];
          delete nextByUserId[user.id];
          return { byEmail: nextByEmail, byUserId: nextByUserId };
        }),
    }),
    { name: "metaboard:spreadsheets" },
  ),
);

/**
 * Resolves a user's spreadsheet id, preferring the uuid-keyed entry (set on
 * every sign-in since the Supabase Auth migration) and falling back to the
 * email-keyed entry recorded before that user had a Supabase uid — so an
 * already-onboarded user keeps working without re-running /setup.
 */
export function resolveSpreadsheetId(
  state: Pick<SpreadsheetState, "byEmail" | "byUserId">,
  user: SpreadsheetUser,
): string | undefined {
  return state.byUserId[user.id] ?? state.byEmail[user.email];
}
