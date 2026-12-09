import { describe, expect, it } from "vitest";
import { draftFromStored } from "./destinationDraft";
import { storeDraftFor, storeDraftPayload } from "../views/StoreConfigForm";

const base = storeDraftFor("Personal");

describe("draftFromStored", () => {
  it("brings an SFTP destination back with every secret blank, so the stored ones are kept", () => {
    const draft = draftFromStored(
      {
        kind: "sftp",
        host: "nas.local",
        port: 2222,
        username: "alex",
        path: "/backups/test",
        auth_method: "key",
        host_fingerprint: "SHA256:abc",
      },
      base,
    );
    expect(draft.kind).toBe("sftp");
    expect(draft.sftp).toMatchObject({
      host: "nas.local",
      port: "2222",
      method: "key",
      password: "",
      privateKey: "",
      passphrase: "",
      fingerprint: "SHA256:abc",
    });
    expect(storeDraftPayload(draft)).toMatchObject({ kind: "sftp", port: 2222, path: "/backups/test" });
  });

  it("brings a cloud destination back with no new sign-in, which keeps the stored one", () => {
    const draft = draftFromStored({ kind: "onedrive", account: "a@b.c", folder: "Silo" }, base);
    expect(draft.kind).toBe("onedrive");
    expect(storeDraftPayload(draft)).toEqual({ kind: "onedrive", signIn: null, folder: "Silo" });
  });

  it("brings S3 and a folder back as they were saved", () => {
    const s3 = draftFromStored(
      {
        kind: "s3",
        endpoint: "https://s3.example.com",
        region: "eu",
        bucket: "b",
        prefix: "p",
        access_key_id: "AK",
        path_style: true,
      },
      base,
    );
    expect(s3.s3).toMatchObject({ bucket: "b", prefix: "p", accessKeyId: "AK", secretAccessKey: "" });
    expect(draftFromStored({ kind: "folder", path: "D:/Copie" }, base).folder).toBe("D:/Copie");
  });
});
