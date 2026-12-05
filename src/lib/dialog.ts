import { invoke } from "@tauri-apps/api/core";
import { open as openNative } from "@tauri-apps/plugin-dialog";

/// The open dialog, with one way in for the end-to-end tests of the real
/// app (`e2e-app/`): a runner cannot press a native dialog, so it queues
/// answers on `window.__silentsiloDialogAnswers`, and each call takes the
/// next one. Nothing in the app sets it, and what an open dialog returns is
/// only read from.
function nextAnswer(): { answer: unknown } | undefined {
  const queue = (window as unknown as { __silentsiloDialogAnswers?: unknown[] })
    .__silentsiloDialogAnswers;
  return queue && queue.length > 0 ? { answer: queue.shift() } : undefined;
}

export const open = (async (options?: Parameters<typeof openNative>[0]) => {
  const queued = nextAnswer();
  return queued ? queued.answer : openNative(options);
}) as typeof openNative;

export type SaveOptions = {
  title?: string;
  defaultPath?: string;
  filters?: { name: string; extensions: string[] }[];
};

/// The save dialog, opened by the backend: an export writes only to a path
/// chosen there, so a script in the window cannot pick one itself. `null`
/// when cancelled.
export const save = (options?: SaveOptions): Promise<string | null> =>
  invoke<string | null>("pick_save_path", { options: options ?? null });
