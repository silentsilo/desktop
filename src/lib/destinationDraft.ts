import { KDRIVE_DEFAULT_FOLDER, parseKdriveUrl } from "./kdrive";
import { detectPreset } from "./s3Presets";
import { isCloudView, type StoreConfigView } from "./types";
import type { StoreDraft } from "../views/StoreConfigForm";

/** A saved WebDAV connection back in the form, on the kDrive tab when it is one. */
function davFromStored(url: string, username: string): StoreDraft["dav"] {
  const kdrive = parseKdriveUrl(url);
  return {
    preset: kdrive ? "kdrive" : "any",
    url,
    username,
    // Secrets are never sent back; blank means "unchanged".
    password: "",
    kdriveId: kdrive?.id ?? "",
    kdriveFolder: kdrive ? kdrive.folder : KDRIVE_DEFAULT_FOLDER,
  };
}

/**
 * A saved destination back in the form, to edit it. Secrets are never sent
 * back, so they start blank, which the backend reads as "keep the stored
 * one" for the same server and account; a cloud one starts with no new
 * sign-in, which keeps the stored one for the same folder.
 */
export function draftFromStored(stored: StoreConfigView, base: StoreDraft): StoreDraft {
  if (stored.kind === "folder") return { ...base, kind: "folder", folder: stored.path };
  if (stored.kind === "web-dav") {
    return { ...base, kind: "web-dav", dav: davFromStored(stored.url, stored.username) };
  }
  if (stored.kind === "icloud") return { ...base, kind: "icloud", icloud: { folder: stored.folder } };
  if (isCloudView(stored)) {
    const kind = stored.kind;
    return {
      ...base,
      kind,
      cloud: {
        ...base.cloud,
        [kind]: { signIn: null, account: stored.account, freeBytes: null, folder: stored.folder },
      },
    };
  }
  if (stored.kind === "sftp") {
    return {
      ...base,
      kind: "sftp",
      sftp: {
        ...base.sftp,
        host: stored.host,
        port: String(stored.port),
        username: stored.username,
        path: stored.path,
        method: stored.auth_method === "key" ? "key" : "password",
        password: "",
        privateKey: "",
        passphrase: "",
        fingerprint: stored.host_fingerprint ?? "",
      },
    };
  }
  return {
    ...base,
    kind: "s3",
    preset: detectPreset(stored.endpoint),
    s3: {
      endpoint: stored.endpoint,
      region: stored.region,
      bucket: stored.bucket,
      prefix: stored.prefix,
      accessKeyId: stored.access_key_id,
      secretAccessKey: "",
      pathStyle: stored.path_style,
    },
  };
}
