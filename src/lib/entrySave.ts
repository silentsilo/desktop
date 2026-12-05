import { decodeAppError } from "./errors";

/** Writes an entry, and when the backend holds a protected one back
 * (`err.entry_save_needs_key`: its key check ran out while it was edited),
 * asks for the key once and writes it again. Any other failure, or a key
 * check that does not happen, is the caller's to report. */
export async function savedWithKey<T>(
  write: () => Promise<T>,
  confirm: () => Promise<unknown>,
): Promise<T> {
  try {
    return await write();
  } catch (e) {
    if (decodeAppError(e).code !== "err.entry_save_needs_key") throw e;
    await confirm();
    return write();
  }
}
