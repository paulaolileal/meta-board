import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { initProvider, getSheetProvider } from "@/shared/providers/providerFactory";
import { useAuthStore } from "@/store/authStore";
import { resolveSpreadsheetId, useSpreadsheetStore } from "@/store/spreadsheetStore";
import type { BoardConfig } from "@/modules/project/domain/types";
import { BoardPickerDialog } from "@/modules/board/ui/BoardPickerDialog";
import {
  EXTENSION_IMPORT_READY_EVENT,
  readPendingExtensionImport,
  clearPendingExtensionImport,
  formatExtensionImportAsText,
} from "@/modules/board/extensionImport";

export interface AiImportNavigationState {
  aiImportText: string;
  aiImportVideoUrl?: string;
}

/**
 * Watches for a post captured by the Chrome extension (from anywhere in the
 * app) and prompts the user to pick a board before opening the AI card
 * modal on that board's page.
 */
export function ExtensionImportGate() {
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const spreadsheetState = useSpreadsheetStore((s) => s);

  const [open, setOpen] = useState(false);
  const [boards, setBoards] = useState<BoardConfig[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    function checkPending() {
      if (readPendingExtensionImport()) setOpen(true);
    }
    checkPending();
    window.addEventListener(EXTENSION_IMPORT_READY_EVENT, checkPending);
    return () => window.removeEventListener(EXTENSION_IMPORT_READY_EVENT, checkPending);
  }, []);

  useEffect(() => {
    if (!open) return;

    const spreadsheetId = user ? resolveSpreadsheetId(spreadsheetState, user) : undefined;
    if (!spreadsheetId) {
      // App isn't set up yet (login/spreadsheet setup pending) — nothing to pick from.
      setOpen(false);
      return;
    }

    initProvider(spreadsheetId);
    setLoading(true);
    setError(null);
    getSheetProvider()
      .loadBoards()
      .then(setBoards)
      .catch((e) => setError(String(e?.message ?? e)))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  function handleSelect(boardId: string) {
    const payload = readPendingExtensionImport();
    clearPendingExtensionImport();
    setOpen(false);
    if (!payload) return;

    const state: AiImportNavigationState = {
      aiImportText: formatExtensionImportAsText(payload),
      aiImportVideoUrl: payload.videoUrl,
    };
    navigate(`/boards/${boardId}`, { state });
  }

  function handleClose() {
    clearPendingExtensionImport();
    setOpen(false);
  }

  return (
    <BoardPickerDialog
      open={open}
      title="Enviar para qual board?"
      description="Escolha o board onde o card extraído do Instagram será criado."
      boards={boards}
      loading={loading}
      error={error}
      onSelect={handleSelect}
      onClose={handleClose}
    />
  );
}
