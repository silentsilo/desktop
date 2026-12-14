# Changelog

Notable changes are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). From this release
onward the version follows semver, and anything that could stop an existing
silo from opening needs a major version rather than a note.

## [1.9.0] - Earlier versions of files and backup destinations

### Added

- Earlier versions of files. When a file's content is replaced, the silo
  keeps the version it had: in backup storage, or on this computer for a
  silo without it. They are listed under the file's details with the date
  and the device that wrote them; each can be saved as a copy or restored,
  and restoring keeps the content it replaces among the earlier versions.
  Settings, Backup chooses how many are kept per file (3, 5, 10, 20 or 50,
  10 by default) and an optional age limit, for the whole silo, and shows
  what versions take on each copy. Older releases leave the versions alone.
  Restoring a version and changing what is kept are in the activity log.

### Changed

- A computer whose silo key was replaced on another device is set up again
  where it is, with a current key or the recovery code, and keeps the
  changes and the files it had not sent yet. Before, it had to remove the
  silo and add it again, which lost them.
- Backup destinations replace "the backup" and "copies". Every place the
  silo backs up to is listed the same way on the Backup screen and is
  added, changed and removed on its own, with its own never-delete setting;
  there is no main one and no "disconnect everything". Existing setups keep
  every destination and its setting. Never-delete now applies on every
  device: one that joined from such a destination deletes nothing there.
  Phones on an older release still follow only their own setting.
- The screen warns when devices of the silo share no destination with all
  the others, and asks before removing the destination that would leave one
  of them without it.
- This computer passes on content another device added to the destinations
  that lack it, instead of leaving it to the next day.
- The release carries no `.sig` beside each file and no `latest.json`:
  nothing installs updates any more. `SHA256SUMS` and its signature
  (`SECURITY.md`, "Verifying a download") cover every file, as since 1.6.0.

### Security

- Core v1.15.1. With `p521` 0.14.1 (RUSTSEC-2026-0662): an SFTP storage
  signed in with a P-521 SSH key could leak that key through the signing
  code. The app and the extraction tool both carry the fixed crate.
- A recovery code turned off, or an unlock password removed, now reaches
  devices that back up to other destinations than the one that did it; they
  kept their copy and put it back. Reading the recovery code from storage
  tries every destination and refuses a code turned off on any of them.

- A key removal another device made without proof of the silo key is no
  longer written back by this computer as if it had made it. A forged
  removal for a phone's only key could otherwise reach a phone that opens
  with the unlock password, which then dropped its key.
- Decrypting a file no longer follows a link planted at the name of its
  temporary file.
- Removing a key or the unlock password, or turning the recovery code off,
  now deletes it from every destination this computer uses as ordinary,
  whatever another device keeps never-delete there. Older releases could
  still open the silo with it from such a destination.
- Removing a destination asks for the security key, as adding or changing
  one does.

### Fixed

- After a power cut, files the app had reported added could be gone, and a
  file just downloaded could fail to open on that computer. The silo now
  writes through to disk, and a downloaded file is fetched again when it
  does not decrypt.
- A change sent just before another device compacted a shared destination
  could be lost on a computer that also backed up to a destination with no
  snapshot.
- A file restored out of a folder in the trash went back to the trash on a
  computer set up again from a snapshot.
- A storage that failed just after a key change elsewhere could make the
  new records read as unreadable instead of asking to set the silo up
  again.
- After rebuilding a damaged silo from its destination with the recovery
  code, the code screen stayed up over the rebuilt silo; it now opens.
- A destination emptied at the provider, or removed and added back at the
  same place, gets its files back on the next sync instead of the next day.
- Unlocking with the password changed on another device, or the recovery
  code made on one, read only the first destination.
- A file dragged onto the window was uploaded twice: once as the drag
  entered the window and again on the drop. A file dragged across the
  window and back out was uploaded without being dropped.
- A moved file keeps its earlier versions, and emptying the trash after a
  move no longer deletes them.
- Choosing several files in Explorer and "Add to SilentSilo" kept only the
  last of them, and a file sent while an upload ran was dropped.
- Two drops in quick succession, or Ctrl+V held down, imported everything
  twice. Nothing can be dropped while the Explorer upload dialog is open, and
  a batch from "Add files" stays in the silo it started in.
- Two files of the same name in one drop or paste are two files, not one
  with an earlier version.
- On Linux, the browser extension could not reach the app in 1.8.0: the
  browser host made itself unreadable, and the app, which checks which
  program is on the other end of the socket, refused it. The host still
  writes no core dump.
- Adding a file whose name the folder already has asks first: replace it
  (what it held stays as an earlier version) or skip it. Several such files
  are one list, each with its own box, with Replace all and Skip all. No new
  name is made up. The "Add to SilentSilo" window asks the same after the
  folder is chosen. Auto-import folders replace, as before.
- Emptying the trash deletes only what the question listed, not what
  another device trashed while it was open.
- Locking stops a running import from auto-import folders.
- Changing a destination accepts only a place that already holds this silo.
  An empty place is added as a new destination and filled, then the old one
  is removed: moved by editing, the new place read as complete while only
  this computer's files had gone there.
- A destination missing files reads as behind until they are back, and
  fills within a few syncs rather than 100 files a day.
- Filling one silo's destination no longer stops sync for the other silos.
- An import that could not be recorded no longer leaves its encrypted
  content behind to upload.

## [1.8.0] - Protection against future quantum computers

### Security

- Touch ID keys added from this release use a secret kept on the Mac besides
  the Secure Enclave agreement, so a copy of your storage is not enough even
  for a future quantum computer. A Touch ID key added earlier still works;
  unlocking with it asks you to add Touch ID again and remove the old entry,
  which the key list marks.
- The personal activity log moves to X-Wing (ML-KEM-768 with X25519) at the
  first sync. Devices still on an older release keep writing to the old key
  until they update, and show the new records as not opening with the log's
  key.
- Connections to S3, WebDAV, OneDrive, Dropbox and Google Drive ask for the
  hybrid post-quantum key exchange first, as before, now on purpose.
- Exports and saved copies are refused on a silo with neither a key nor an
  unlock password, which the window never offers anyway. CSV, KeePass,
  `.silopwd` and activity log exports write only to a file chosen in the
  save dialog the app opens itself, once, within 15 minutes; cancelling the
  dialog drops the key check asked for the export.
- A protected entry is saved only within its key check. An edit that takes
  longer asks for the key again when it is saved, rather than failing.
- An attached file that decrypts to a different length than its entry
  recorded is not opened or exported: storage could cut one down to empty.
- The activity log says when parts of it were left out because storage
  wrote them, or when nothing proves some events came from the silo, and
  marks those events in the list and in the export.
- A recovery code made or turned off is no longer dated after an envelope
  storage planted far in the future.
- Opened files are quarantined on macOS, as they carry the Mark of the Web
  on Windows, so Gatekeeper asks before running one.
- A silo locks when the key it was opened with is removed on another
  device, at the first sync that brings the removal. A silo opened with
  its unlock password or the recovery code stays open.
- No core dumps on Linux and macOS from the browser extension's helper.
- The auto-lock stays between 1 minute and 6 hours, whatever the window
  sends.
- The organisation's activity log commands act on the silo whose key was
  touched, and refuse if another silo was focused meanwhile.
- A KeePass key file is read only when it is a plain file of at most 64 MB.
- A copied secret is no longer held a second time for its 45 seconds.
- Checking the copies no longer fails when a copy is removed while it runs.
- Site icons are forgotten when the silo locks, and an address that hides
  a private IPv4 inside NAT64, 6to4 or Teredo is not fetched.

### Changed

- Adding Windows Hello or Touch ID says that the first dialog asks for a
  key the silo already has, and that Windows Hello or Touch ID comes right
  after it. The first dialog was taken for the new key.

## [1.7.0] - An unlock password

On core v1.12.0.

### Security

- SQLCipher 4.20 on SQLite 3.54.1, so a crafted `-wal` file beside a
  database can no longer return stale memory (RUSTSEC-2026-0459), and
  rsa 0.10.0 for SFTP and SSH agent keys (RUSTSEC-2023-0071).

### Added

- An optional unlock password, with the rights of a key: set it when a
  silo is created or later under Settings, Unlocking, unlock and join with
  it on any device, change or remove it. One that is easy to guess is
  refused, one in the middle needs a warning ticked, and the app suggests a
  phrase of four words. The
  recovery code cannot be skipped or turned off on a silo that has one.
- On a computer with no key, a lasting change asks for the password typed
  again instead of a key; with a key, the key is still asked.
- After five wrong passwords each try waits longer (30 seconds to 5
  minutes), across restarts.
- Replacing the encryption key keeps the password when it is typed, or
  drops it everywhere.
- Other devices say when the password was changed or removed elsewhere.
- A computer that no key opens keeps its password when it is removed
  elsewhere, and says so, rather than being left with only the recovery
  code.
- A silo with only a password and the recovery code can be added back
  from its folder, rotated, and given keys later.
- A key change keeps only the current password, checked; a new one is set
  in Settings, typed twice. Finishing a stopped change can drop the
  password, by unticking it.
- Wrong passwords in the confirmation dialog and at a join count towards
  the wait, which never runs past five minutes.
- Fills, SSH signatures and auto-type ask for the password even in a
  session the recovery code opened, on a computer no key opens.

## [1.6.0] - Updates you install yourself

On core v1.11.8.

### Security

- A file name with a character that reverses the text after it can no
  longer make an `.exe` read as a `.pdf`: the character shows as `_`, and
  a name typed or dropped with one is refused (core v1.11.5).
- A snapshot from storage has its names repaired on restore, so a name
  such as `../x` cannot reach the disk on export (core v1.11.5).
- Joining or repairing with a published key removes this computer's
  device secret at once, instead of at the next unlock (core v1.11.5).
- WebDAV: a server cannot keep a listing going for ever or fill memory
  with one reply, and an address with a password in it is refused; put it
  in the password field (core v1.11.5).
- A storage filled with fake inbox items no longer slows every sync: at
  most 1000 are read per pass (core v1.11.5).
- Exporting a file no longer writes through `name.part` beside it, which
  could overwrite a file of yours with that name, and a name close to 255
  characters exports (core v1.11.5).
- A key labelled "recovery code" no longer skips the key check before a
  lasting change. The app took the label for the code itself.
- Deleting a protected entry is checked by the app, not only by the
  window, and turning off the activity log asks for the key.
- The app wipes its own copy of a recovery code you type once it is used.
- Switching silos while a key was asked no longer lets the action land on
  the other silo: a new recovery code, emptying the trash, removing a key,
  a key added with an organisation key, turning off the activity log. The
  key check refuses when the silo on screen changed during it. Opening,
  exporting and pasting files, opening an attachment and the protected
  folder scan keep to the silo they started on, and while the Explorer
  "Add to SilentSilo" dialog has another silo in focus, the window no
  longer reads that silo's changes into the one on screen.

- The app no longer downloads or installs updates. It checks once a day
  which version is the latest, from silentsilo.com and from the website's
  GitHub repository when the site does not answer, and offers "Get latest
  version", which opens the download page, or "Postpone 1 week". No key or
  server can now push code to every install; each update is the user's own
  act. The request carries nothing about the install. Why, and what it
  costs, is in docs/ARCHITECTURE.md, "Updates". The check takes a plain
  version only, over https only, and reads at most 4 KB.
- Installing over a running copy on Windows first asks it to lock every
  silo and quit, and an upgrade installs over the old version without
  offering to uninstall it.
- The Bitwarden import reads zips with `zip` 9; `url` 2.5.9
  (RUSTSEC-2026-0592); `cookie` 0.18.3 (RUSTSEC-2026-0594).
- A file opened in another app is written under a random name with its
  extension, so its real name stays off the disk and out of the viewer's
  recent lists. On Windows editions with EFS, the folder it goes to is
  encrypted.
- Opened copies are overwritten before they are deleted, and on Windows a
  copy is deleted as soon as the app holding it (Word, for example) closes
  it, instead of at the next lock. A link in that folder is removed, never
  followed, and on Windows a copy another app has open is never overwritten.
- A password export decrypts attachments in memory, so a lock during the
  export cannot touch them.
- The release scripts and CI install the npm dependencies without running
  their install scripts. Before the signing token goes in, the release
  machine installs them again from the lockfile and checks that the build
  changed no tracked file.
- The release machine refuses a tag that more than one release carries,
  checks the provenance of CI files against the commit as well as the tag,
  and asks for the SHA-256 the Mac printed before it signs the macOS files.
- A silent install (`/S`) can no longer put an older version over a newer
  one: the check compared against a version only the skipped page read.
- Auto-type refuses a user name or password that holds a control character
  such as a line break, which typed into a terminal would press Enter and
  run what follows.
- A key's touch counts as presence only when its envelope opens to the open
  silo's key, so an envelope planted in storage under someone else's key
  proves nothing (core v1.11.3).
- Finishing a key change started by a release before 1.5 moves the silo
  on to one more new key, made on this computer: the unfinished change kept
  its key in the silo folder, where someone else could have written it.
- Setting up or rebuilding from backup storage with a key or code that a
  key change retired now stops and explains, and goes on only if you say a
  key change was left unfinished. The storage could otherwise have been put
  back by someone who still has the old key.
- A sync that finds the recovery code turned off on another device says
  so, because a removed device can do that too.
- The SSH agent on Windows keeps a free instance of its pipe open while
  it serves a connection, so the address never lapses for another user
  signed in to take. Settings says when the address is held by another
  user, and when the agent stopped.
- Exporting a folder walks the tree in a loop with a depth limit, so a
  silo nested without end, or a folder that contains itself, stops with an
  error instead of crashing the app. Core refuses a snapshot with a folder
  that is its own parent.
- Site icons in the password list, when turned on, are fetched by the app
  and kept in memory. Loaded by the window, they stayed in its cache on
  disk, a list of the sites the silo has logins for. A name that resolves to
  this computer or the local network fetches nothing, and the window may no
  longer load images from the internet at all.
- A category colour from another device is used only when it is a plain
  hex colour.
- Files and folders saved out of a silo on Windows carry the mark of a
  download, as opened files already did, so Windows and Office warn before
  running or editing them.
- "Add to SilentSilo" refuses a path with a line break in it, which the
  queue read as two paths, and keeps a name that ends in a space.
- A KeePass file cannot get past the key-derivation limit by giving the
  setting twice or in an unexpected shape.
- Opening a Python, Perl or Ruby script, or a macOS or Linux file that runs
  or installs on a double click (`.terminal`, `.pkg`, `.dmg`, `.webloc`,
  `.sh`, `.desktop` and others), asks first, as programs already did.
- Settings, General says when the disk opened files are written to is not
  encrypted, with a link to turn on Device encryption, BitLocker or
  FileVault. The first file opened on such a disk says so once.
- User names, emails, public keys and the silo report are copied with the
  same opt-out from Windows Clipboard History and cloud clipboard as
  passwords, without the timed clear.

### Changed

- Settings, Backup and the first-run backup step say plainly that SilentSilo
  can have bugs, and that files you cannot afford to lose belong in a copy
  that does not depend on it too.
- Settings, Backup says when none of the copies is a never-delete copy: a
  file deleted for good is then cleared from all of them after 30 days, and
  someone who takes over the computer can delete from them.

### Fixed

- An import that meets an entry the silo refuses goes on with the rest and
  says how many failed, instead of stopping there and reporting all of them
  as imported.
- A Bitwarden zip imported after its JSON keeps its files: an entry that
  brings attachments is no longer taken for a duplicate of one without.
- Leaving the Passwords view with the editor open asks first.
- Updating a protected login from the browser extension keeps the old
  password in its history.
- A CSV export keeps a one-time code's digits, period and algorithm.
- A new recovery code is dated after every code before it, with its tags
  made again. Made after a "turned off" from another device, it carried a
  tag that no longer matched, and the other devices refused it.
- Core v1.11.8: a name with a character that reverses the text after it is
  shown and exported with `_` in its place again, but kept as it is in the
  silo, so devices on older releases see the same tree. Since 1.11.5 the
  two disagreed on such a name.
- Core v1.11.7: replacing the encryption key also reseals records another
  device sent under the old key while it ran, and that device is told to
  rejoin; S3 errors are told apart by their status code.
- Core v1.11.6: emptying the trash keeps conflict copies that were not in
  it; records a copy lost, or a cloud folder deleted at the provider, are
  sent to it again; compaction deletes only what its snapshot holds; a key
  a rotation retired cannot rewrite the working copy; listings that come
  back short are errors; SFTP puts back an object an overwrite left set
  aside; the extractor reads past a record that will not open.
- With no security key plugged in, the message says to plug it in, not
  that the silo has no key.
- Replacing the encryption key holds the silo open until it is done, so the
  auto-lock no longer stops it part way.
- A list of logins read while a change was being saved no longer puts the
  old value back on screen, where saving again would have written it.
- Trashing several items that fails part way refreshes the list; a folder
  listing that comes back late no longer shows under another folder.
- Sync deletes or overwrites nothing on a doubtful read (core v1.11.2): a
  device behind a snapshot it cannot read no longer cleans up, a recovery
  code that failed to download is not replaced by an older one, a backup
  copy cut short is sent again, a blob that is not the one its name says
  stays out of the cache, and a WebDAV or SFTP folder that went missing is
  reported unreachable instead of being filled again as a new copy.

## [1.5.2] - Sync that starts when you unlock

On core v1.10.4.

### Fixed

- Sync starts right after an unlock. The unlock started nothing, and a copy
  that had failed while the silo was locked was skipped for up to fifteen
  minutes. Coming back to the window tries such a copy again, and the
  network coming back starts a sync.
- "Synced just now" only after a pass that reached a copy. Offline, the
  indicator went back and forth between "Sync failed" and "Synced just now";
  it now keeps the last real time and says when it tries again.
- Changes received from another device no longer show as changes waiting,
  and the next pass no longer sends them back.
- One copy that does not answer, or a never-delete copy under a replaced
  key, no longer makes the app run a full sync every ten seconds or keep
  "changes waiting" on screen for good.
- Pressing Sync while a pass runs on another silo no longer leaves the
  button spinning.
- A change made on a newer SilentSilo no longer stops sync on this
  computer. The rest still syncs, and the app says to update.

### Changed

- One sync line for the whole pass, "Syncing…", with the file name only
  while one uploads or downloads. The steps used to show one after another,
  with counts starting again for each copy, and read as several syncs.
- A large upload no longer holds back other devices' changes, and a silo
  uploading for a long time no longer holds back the others.
- The offer to download every file is not shown when this computer keeps a
  full copy, and "Not now" lasts a week instead of for ever.
- When only one copy is behind, the status bar names it.

### Security

- russh 0.65 for SFTP: a hostile server could make the app allocate without
  bound or stall every upload. Same algorithms and key formats as before,
  so an existing SFTP backup connects as it did.
- Dependencies moved past the advisories published since 1.5.1
  (crypto-bigint, ctutils, rustls-webpki, webpki-root-certs, tokio, rustix,
  pageant).

## [1.5.1] - Your phone as the key, Recently deleted and SilentSilo export

On core v1.10.1.

### Added

- Your phone as the key, on Windows 11: a third choice when setting up a
  silo, and "Add a phone" in Settings. Windows shows a QR code; an iPhone
  on iOS 18 or later, or an Android phone with Google Password Manager,
  scans it and opens the silo from then on. The app checks this
  computer's Bluetooth first and says if it is off or missing. No key to
  buy.
- The one-time code of a login can be read from the site's QR code: take
  a screenshot of it and paste it into the field, or pick a saved picture.
  The code is read on this computer, and shows at once so it can be typed
  on the site before saving.
- The generator makes passwords from random words as well: 3 to 12 from
  the EFF list (six give about 77 bits), with a separator, capitals and a
  digit to choose. A button beside the username fills in a random one,
  such as `velvet_orbit42`. Both lists are inside the app; nothing is
  fetched.
- Export to a SilentSilo file, for another silo or another person who uses
  SilentSilo: all entries or the selected ones, with every kind, setting,
  history and attached file, under a password you choose (Argon2id). Import
  opens it and adds the entries; none already here is overwritten. The
  password dialog can suggest six random words.
- Recently deleted, beside Import in Passwords: a deleted entry can be put
  back for 30 days, on every device, with its history and attached files.
  Deleting no longer removes an entry's attached files at once.
- Health asks for a two-factor code only on sites that offer one, by the
  2fa.directory list carried in the app, rather than on every login.
- Health names logins whose address starts with `http://`, where the
  password crosses the internet unencrypted. Addresses at home (a router,
  a NAS) are left alone.
- The browser extension finds a login on every host of its site: a login
  saved for `google.com` is offered on `accounts.google.com`. Two sites
  that only share a public suffix, such as two blogs on `github.io`, stay
  apart (Public Suffix List). Logins for the exact host come first.
- "Setup not working?" on the setup screen opens a GitHub issue filled in
  with what this computer offers. Nothing is sent unless you submit it.

### Changed

- The setup screen lists the ways in as rows of the same shape.

### Fixed

- Every text in the app was checked against what the code does. Among
  the fixes: a Mac and Linux no longer read about Windows prompts, the
  TPM or Explorer; Windows Hello is named only where it works; a phone
  is named wherever it can confirm; a quick backup check no longer says
  files could not be repaired, since only reading every file back
  repairs; the breach check counts only the passwords it got an answer
  for; "seen 1 times" and other singular forms read right.

- A security key without a PIN is no longer added. Once such a key gets a
  PIN, as Windows 11 asks at the first passkey on any site, it gives a
  different secret and stopped opening its silo. A key added that way
  earlier still opens the silo on Linux and macOS, confirms changes there
  and sets up from backup storage, and the app asks for it to be added
  again; replacing the encryption key also re-seals it under the secret it
  gives now. On Windows the unlock says what happened instead of failing to
  decrypt.
- Windows: the browser extension's native host and the extractor no longer
  need the Visual C++ runtime. On a computer without it the browser could
  not start the host, and the extension said the app was not running. The
  release script now refuses any shipped program that needs it.
  The extractor in this release runs on any Windows 10 or 11 and reads
  silos made by every earlier version.
- macOS: the extractor is one binary for Apple silicon and Intel, signed
  and notarised, so a browser download starts without a Terminal
  workaround. Its file name is now `silentsilo-extract-macos-universal`.
- Windows: the installer refuses to install over a newer version. To go
  back, uninstall first; silos stay where they are.
- Saving a file or folder out of a silo onto a FAT32 drive (many USB
  sticks) refuses a file over 4 GB before writing, instead of failing
  after 4 GB with "disk full".
- A silo that opens only with Windows Hello or Touch ID can no longer be
  left without a recovery code: turning the code off, or removing the last
  security key while there is no code, is refused. A silo already in that
  state says so after unlock, once per run, since losing that computer or
  its fingerprints would lose the silo.
- Windows Hello is offered only where it can protect a silo (a TPM 2.0 and
  a Windows with Hello's PRF secret), and the setup screen says which one is
  missing. Touch ID says when it is locked, out of reach, has no
  fingerprints, or has no sensor, and when its key stopped working after
  fingerprints changed.
- Windows: WebAuthn refusals say what happened (cancelled, no key for this
  silo here, no device) and are not retried after a cancel. A Windows too
  old to pass a key's secret says to update.
- Linux: a key that is plugged in but not readable by this account says how
  to fix it (the udev rule) instead of "not available". The keyring setting
  shows only when the keyring refused a secret. Autostart from an AppImage
  points at the AppImage. Without a tray, the window shows at sign-in. The
  lock screen is found for an app started at sign-in. Settings names
  browsers installed as a Snap or a Flatpak, which cannot reach the app.
- macOS: copied passwords stay on this Mac (no Universal Clipboard). The
  Finder Quick Action registers. The browser host copy is not quarantined.
- Browser extension: Arc, Vivaldi and the beta channels of Chrome, Edge and
  Brave on macOS and Linux, LibreWolf on Linux, and on Windows Firefox
  from any folder (a custom install, Scoop, the Microsoft Store), let in by
  its Mozilla signature. A browser the host does not take is told so
  (`browser-not-supported`), and a channel held by another program is
  `channel-not-app`.
- Cloud storage, WebDAV, update checks and the breach check follow the
  system proxy, and the breach check trusts the system's certificates.
- The installer refuses Windows 10 before version 1903, where the app could
  not start. A file over 4 GB on a FAT32 drive, and an update that cannot
  replace the app, are said in words.

## [1.5.0] - macOS, eight languages and iCloud Drive

### Security

- Built on core v1.10.0, which checks what storage could forge: key
  envelopes, object names, file contents against their records, rotations
  and the activity log. A file whose content is not the one its record
  names is refused when opened, saved out or checked.
- A key taken in from another device counts only once this computer has
  unlocked with it; the last key cannot be removed in favour of one that
  has not. A removed Touch ID key leaves the keychain only when no other
  silo here uses it.
- The device secret is deleted once the first key is enrolled. No core
  dumps of the process.
- Without a keyring (Linux), storage passwords are written to a private
  file only after a switch under Settings, General, says so.
- A key change storage cannot prove is reported as such, and gaps in
  another device's history are reported after a sync. Two edits of one
  entry made at the same moment both stay, the second in its history.
- Updates are accepted only when their signature names the version offered.
  Every release file is signed for the updater on the release machine; the
  macOS app is built and signed on the Mac (`scripts/build-release-mac.sh`).
  No signing key is on GitHub.

### Added

- Auto-type on Windows, for programs outside the browser: turned on under
  Settings > General, Ctrl+Alt+A in another program offers the open silo's
  logins, best match first, and types the username, a Tab and the password
  (and Enter, if you want) once you confirm with Windows Hello or your
  security key. A window that runs as administrator is refused, since
  Windows would drop the input.
- Auto-type on macOS too, with Control-Option-A, confirmed with Touch ID or
  a security key. It needs the Accessibility permission, which Settings
  asks for and links to.
- iCloud Drive as backup storage, on macOS and Windows. The form says
  whether SilentSilo's folder is on this computer and how to get it there,
  and lists the silos it holds when setting one up from it. Linux does not
  offer it.
- Passwords: act on several entries at once. A tick box on every row,
  Ctrl or Shift click as in Files, Select all for what the list shows, and
  a bar to move them to a category, star or unstar them, delete them, or
  export only those to KeePass or CSV. A paperclip marks entries with
  attachments.
- The last minute before a silo locks itself is counted down in the window,
  and announced by a system notification when the window is hidden or
  behind others (a switch under General). A check of the copies, a seed or a
  trial recovery keeps the silo open while it runs.
- The sidebar lists work running in the background, each leading to its
  page; a sync, a check, a seed or an import keeps its progress when you
  leave its page and come back.
- The app in 8 languages now includes errors from the app and from core.
- The activity log names the device and the key behind every row, the files
  added, moved, renamed or restored, the folders created, and a file whose
  content an import replaced.
- Test backup repairs what it finds: a file that rotted, was cut short or
  went missing on a working copy is put back from this computer or another
  copy that holds it whole, and the report says from where. Never-delete
  copies are only reported, and nothing is deleted.
- Moving files and folders to another folder: drag them onto a folder, or
  onto a part of the path at the top; Cut and Paste (Ctrl+X, Ctrl+V, also in
  the menu and the details); or "Move to…", which lists every folder. A name
  the destination has already is kept beside it, shown with a number, or
  left where it was if you tick that; nothing is ever replaced. A moved
  file keeps its content and its backup copies.
- Each release carries a software bill of materials (CycloneDX, every crate
  and npm package it is built from), signed like the other files. The files
  the release workflow builds (extractors, macOS and Linux apps, the SBOM)
  have GitHub build provenance: `gh attestation verify <file> --repo
  silentsilo/desktop`.

### Changed

- macOS: the app is signed with the company's Developer ID and carries its
  provisioning profile, which grants the keychain access group Touch ID
  needs. Tested on a Mac: Touch ID enrols and unlocks, a YubiKey works over
  USB-C.
- Settings before a silo opens slide in from the right, over the screen you
  were on, instead of replacing it.
- Test backup is part of Backup, and the trial recovery part of Recovery
  code.
- Replacing the encryption key lists keys on other devices apart, with how
  they get back in, and a phone left out says so on every screen.
- An available update is shown on the screens before a silo opens, with
  Install and restart and Later, until it is installed. Later hides it until
  the next start. It used to be one notice per version, which most people
  closed unread. The Settings badge no longer disappears after a restart on
  the same day.
- An entry that asks for your key before it is shown now stays that way in
  the app's core too: its password, notes, codes, files and history reach
  the window only after the key. Deleting or moving such entries asks for
  the key as well.
- Every export asks for your key, each time. So do a new or switched-off
  recovery code, adding or removing a key, and adding a backup copy. A silo
  opened with its recovery code is not asked, since that is how you get
  back in when the keys are lost. Exported files are readable by your user
  alone.
- A key you do not name is called after what it is (Windows Hello, Touch
  ID, Security key), never after the computer.
- The window is kept out of screenshots, screen recordings and screen
  sharing on Windows and macOS; a switch under General turns that off.
- On Linux the silos lock when the screen locks or the machine goes to
  sleep, as on Windows and macOS.
- Auto-type checks the window before every key and stops if another came
  in front. A file opened from a silo is marked as downloaded, so Windows
  warns before running it.
- An update is offered only from SilentSilo's own releases for the version
  it claims, and never an older version. The daily check asks once a day
  even when an update is waiting.

### Fixed

- Activity opens at once with what this computer holds, and fills in from
  the backup copies as they answer. A copy that does not answer no longer
  keeps the page on "Reading activity…".

## [1.4.0] - Linux, Activity, the SSH agent and KeePass

The first release for Linux. Custom fields and earlier versions of an entry
need desktop 1.4 or Android 1.3 to be seen; an older version keeps them when
it saves the entry, but shows neither. Update every device that uses a silo.

### Added

- Linux, as a .deb and an AppImage, the first release there. A silo opens
  with a security key (Linux has no built-in one the app uses), and a key
  with a PIN is asked for it in the app, as on Windows and Android, so a
  silo opens the same way on every system. A key that is plugged in but
  cannot be opened is said as such, with the udev rule it needs. The
  browser extension works here too, over a Unix socket in your runtime
  directory: turning it on in Settings writes the native messaging
  manifests for Chrome, Chromium, Edge, Brave and Firefox in your home, and
  turning it off removes them. The SSH agent listens on `SSH_AUTH_SOCK`.
  Locking the screen does not lock a silo on Linux yet: the idle timeout
  and Lock do.
- Custom fields on every entry: a customer number, a PIN, a security
  question. A hidden one is masked and copied like a password. Bitwarden
  imports bring their custom fields here instead of into notes.
- Earlier versions of each entry. When a password, a field or a note
  changes, the entry keeps the version before it: the last 10 by default, 30,
  or as many as fit (Settings, General). Restore puts an old version back and
  keeps the current one; Clear history removes old passwords for good.
- Health points out an entry back on a password it had before.
- Opening a large file shows what is happening: downloading, with how much
  of it, then decrypting, with a bar, and Cancel. A file opened again while
  the silo stays unlocked opens at once, without decrypting it again.
- Details beside the file list: one selected file or folder shows its type,
  size, place, dates and backup state, and which copies hold the file, with
  Open and the rest of its menu. With nothing selected it shows the folder
  on screen, the silo itself at the top; with several, how many and how
  large. Its actions (Open, Save a copy, Rename, Trash, or Add files and New
  folder) take the place of the bar under the list while it is shown. It replaces the Info dialog; the button by
  the view switch hides it, and Info in the menu brings it back. A file only
  in backup storage says so, without guessing which copies hold it.
- Health findings that are not critical can be ignored. They move to an
  "Ignored" list on this computer and leave the count on the Health tab; one
  that changes, a new entry joining it, shows again.
- The activity log opens quickly when it is large: records are opened on
  all of the computer's cores at once, and only once while the silo is
  open, and the Activity page
  loads 100 at a time and searches the whole log on the app's side. A log
  of 100,000 events took 15 seconds on every visit; it now takes about half
  a second the first time and a moment after.
- An SSH agent. ssh, Git and your editor sign in with the SSH keys kept in
  the silo, which never leave the app: turn it on under Settings, SSH agent,
  and mark each key "Use with the SSH agent". Every use is confirmed in the
  window, or allowed for one server (or for Git signatures) until the silo
  locks. A connection forwarded from a server gets no keys and no
  signatures (with OpenSSH 8.9 or later, which says when it forwards), a
  locked silo offers nothing, and each signature goes into the activity
  log. Servers with a host certificate work. Windows (the pipe Windows' own
  ssh uses) and Linux (`SSH_AUTH_SOCK`).
- Bitwarden's ".zip (With Attachments)" export imports with its files:
  each one lands on its item, encrypted, and a file whose item cannot be
  told apart by name (two items with one name) goes on a note "Files from
  Bitwarden" instead of being dropped.
- KeePass import and export. Import opens a `.kdbx` with its password and
  key file: groups become categories ("Work / Servers"), extra fields become
  custom fields, attached files come along encrypted, and each entry's
  KeePass history becomes its history here. Export writes every entry, of
  every kind, to a KDBX 4 file under a password you choose (Argon2id), which
  KeePassXC and KeePassDX open: the way out is as easy as the way in.
- The activity log is written: unlocking and locking, showing or copying a
  secret, opening or saving a file outside the silo, filling a login in the
  browser, changes to entries and files, imports and exports, and changes
  to keys and the recovery code. It is on by default, and turned off per
  silo under Settings, Devices. It works with no copies at all and reaches
  every copy and device at the next sync. Activity, in the sidebar, shows
  it by day, one sentence per event, filtered by kind; it reads it from
  this computer and every copy, says which records are missing from a
  device or do not open, and exports it as CSV or JSON lines.
- An organisation's silo keeps its own activity log, read only with an
  organisation key: started when the first key is enrolled (one year), or
  under Settings, Devices for a silo created earlier. A second organisation
  key reads it too. Reading, exporting, changing the retention (90 days to
  everything) and removing old records each ask for an organisation key.
  `docs/ORGANISATIONS.md` says what it records and what it cannot. On an organisation's silo the log stays on,
  and an event that cannot be written locks the silo instead of letting the
  action go on unrecorded.
- The browser extension can save a login. Type it on the page, click "Save
  this login" in the extension before signing in, and the app asks: save it
  as a new login, or update the one already saved for that site and
  username, with the old password kept in its history. Nothing is written
  until you press Save here. Needs extension 0.2.

### Fixed

- The amber number on the Health tab is readable in the light theme.
- A Proton Pass login with several addresses imports with the first as its
  address and the others in its notes. All of them used to land in the
  address field as one string.
- A OneDrive, Dropbox or Google Drive sign-in you cancel, or replace by
  signing in again, is let go at once, and every unsaved one goes when the
  last silo locks; a Dropbox one is ended at Dropbox. They used to wait in
  the app until it quit.
- Filling a new copy from a never-delete one no longer brings back the key
  envelope of a key you removed. Only the keys still in use are copied.
- A key removed while a backup drive was unplugged no longer comes back
  when the drive is plugged in again.
- A silo now locks after its idle timeout even if the window has crashed or
  hung. The timer used to run only in the window, so a dead window left the
  silo open until the app quit. The app now checks from its own process too,
  two minutes after the window would have.
- "Get it for Chrome / Edge / Brave / Firefox" under Settings, Browser
  extension also turns the extension's connection on. It stays off until
  then, so someone who never uses the extension has nothing listening.

## [1.3.0] - OneDrive, Dropbox and Google Drive

Update every computer and phone that uses a silo (desktop 1.3, Android 1.2)
before making OneDrive, Dropbox or Google Drive its only storage: older
versions cannot reach them. Until then, keep the storage you have now as
well.

### Added

- OneDrive, Dropbox and Google Drive as storage. Click Connect, sign in in
  your browser, and SilentSilo writes the encrypted silo into its own folder
  in your account. The app never sees the password and can reach nothing
  else in the account.
- Setting up from backup storage lists the silos in a OneDrive, Dropbox or
  Google Drive account after you sign in.
- **Sign in again** on a OneDrive, Dropbox or Google Drive copy whose sign-in
  stopped working. Only the same account is accepted.
- kDrive (Infomaniak) in the WebDAV form: enter the drive's ID and an app
  password, and the address is filled in.

### Changed

- A silo you have not changed the setting for locks after 30 minutes unused,
  not 15. The choices now go up to 6 hours.
- Sync on OneDrive, Dropbox and Google Drive makes fewer requests, most of
  all on a Google Drive that holds several silos.

### Fixed

- After a key change, the new recovery code is shown even when this
  computer's copy of the silo could not be replaced at once; unlocking
  finishes it. Before, an antivirus holding a file for a second turned the
  change into an error, and the new code was never seen while the old one
  no longer worked.
- Settings > Browser extension no longer lists recent fills while their
  silo is locked, and forgets them once it locks.

## [1.2.2] - Back to the browser after a fill

### Fixed

- After you confirm a fill, the browser comes back to the front, on the page
  that was filled. SilentSilo stayed on top when it had been open on screen.

## [1.2.1] - The extension for Edge

### Added

- The browser extension from Edge Add-ons works with this version. The
  installer registers SilentSilo for Edge as it does for Chrome, Brave and
  Firefox, and Settings > Browser extension links to the Edge listing.

## [1.2.0] - Browser extension, and sync that stays in step

Update every computer and phone that uses a silo before replacing its
encryption key. A device still on 1.1 can keep writing under the old key to a
never-delete copy and hold up the others until it updates. A never-delete copy
itself keeps the old key after a replacement and gets no new backups: remove
it under Backup, which leaves what is stored there, and add a new one. Until
then it shows as not backed up, and it no longer holds up the others.

### Added

- Browser extension support, off by default under Settings > Browser
  extension. The SilentSilo extension for Chrome, Edge, Brave and Firefox
  can ask for the logins saved for the site in the open tab and fill one,
  after you confirm in this window with Windows Hello or your security key. It sees login
  entries only, never files, notes or codes. The installer registers a small
  native messaging host for it; uninstalling removes the registration. The
  app talks only to that host, signed like the app, and the host only to
  those four browsers and to this app. Brave uses Chrome's registration;
  a browser whose extension listing does not exist yet is not registered.
  Firefox is registered only once the Firefox Add-ons listing holds the
  extension's id, so no one else can publish an add-on under it first.
  Filling needs a security key or Windows Hello on the silo. After a
  confirmed fill, a window that was hidden or minimised goes back there.
- The extension's popup has an "Open SilentSilo" button when the silo is
  locked. It brings this window to the front, where you unlock as usual;
  then click the extension again. The extension cannot unlock anything.
- Settings > Browser extension links to the extension in the Chrome Web
  Store, which Brave uses too, and in Firefox Add-ons. Edge follows when its
  listing exists.
- Settings > Browser extension lists the fills since SilentSilo started:
  site, login and time. One you do not recognise means something else on
  this computer asked for it. Searching from the extension is limited to a
  few queries a minute.

### Changed

- Syncing runs the same code as the Android app, from the shared core, so
  one set of tests covers both. The desktop kept its own copy until now.
- Shorter, plainer texts across the app. Most hints are now a sentence or
  two, and technical terms on screen are replaced with everyday words.
- One set of names across the app. Credentials is now Passwords, with one
  saved item called an entry, and Security keys is now Keys. The trash
  offers Move to trash, Delete for good and Empty trash, the status bar
  says Synced or Sync failed, and a key rotation is called Replace the
  encryption key. Screens say backup storage, this computer and never-delete
  copy, in British spelling.
- Settings opens on an Overview of what keeps the silo safe: backup,
  copies, recovery code, the printed kit, a key you can carry and the last
  backup test, each with the action that fixes it. Backup and Copies are one
  page, Verification is Test backup, Keys and Auto-lock are Unlocking, and
  Devices and Activity are one page. Replacing the encryption key, turning
  off the recovery code and removing the silo moved to Advanced.
- General, Browser extension and Updates and about belong to the app and
  open from the silo list and the unlock screen too. The default auto-lock
  can be changed there, and the theme can follow the system.
- A new silo walks through its recovery code and backup storage right after
  its first key, and either can be left for later.
- Choosing backup storage starts on a drive or NAS folder, with the other
  kinds named in plain words.
- Opening another silo starts on its files, not on the page the last one was
  left on.
- Protected folders are now called Auto-import folders, which says what they
  do: files from them are copied into the silo each time it unlocks, and
  deleting one on the computer leaves the silo's copy alone.
- The Backup page has a Test backup button and says when the backup was last
  tested on this computer.
- The screens before a silo opens show the app's version at the bottom.

### Fixed

- Short messages now appear at the bottom right. At the top they covered the
  buttons of the banner they were often about.
- A file edited and then deleted for good before the next sync could leave
  another computer with a copy of that edit it could not open. Emptying the
  trash now keeps content no backup holds yet until the next sync has sent
  it.
- Photos a phone sends land in the same folder on every computer, also when
  the Phone folder had been deleted. Two computers importing at once could
  each keep them in a folder of their own.
- Changes made on a computer that was offline for more than a month now
  reach the other computers. If one of them compacted the history right
  after they arrived, the others could miss them for good.
- A file added to a folder while another computer emptied that folder from
  the trash now shows on every computer, including one set up again from
  backup storage afterwards, which used to drop it.
- Rebuilding a silo after it fell behind no longer brings back old changes.
  With a backup copy that was not reachable, such as an unplugged drive, a
  rebuild wrote old history again as new changes: folders emptied from the
  trash came back and older edits could replace newer ones.
- After replacing the encryption key, photos sent from a phone leave the
  inbox again, and old deleted content is cleaned up again. A never-delete
  copy still under the old key held both up.
- A folder import no longer stops half way at a subfolder it cannot read;
  it skips it and carries on. Setting up a silo from backup storage that
  fails part way can be tried again at once, and refuses a folder that is
  not empty, as creating a silo does.
- A silo's idle lock no longer clears a password copied from another silo,
  and a key change checks the key you touch before changing anything. A
  backup copy that missed a key change can no longer put the old key back
  on the others.
- A key change can no longer leave a silo that nothing opens. The keys and
  the recovery code are now saved together with the new key; a crash or a
  locked file between them used to strand it.
- A key change stops before it starts when a backup storage cannot be
  opened, instead of skipping it and leaving the old key working there. A
  damaged record no longer blocks a key change for good.
- A backup drive that is not plugged in shows as unreachable, not as an
  empty copy, and syncing no longer creates its folder again and fills it as
  a new copy. An old copy no longer hides that this computer needs to catch
  up from a snapshot.
- Copying one backup storage into another no longer puts records under a
  retired key over current ones.
- A silo whose main file was removed by a sync client opens from its spare
  copy instead of showing as unplugged.
- A photo the phone sent twice can no longer be imported with the wrong
  content.
- Release builds no longer run with the update signing key in reach. The
  installer is built first and signed afterwards, and in the release
  workflow only a separate job that builds nothing signs and publishes.
- The third-party notices cover every platform a bundle ships for, not only
  Windows.
- Texts that promised more than the app does are corrected. Replacing a
  recovery code or removing a key now says, before you confirm, that a
  never-delete copy keeps the old one. The emergency kit no longer names
  platforms or promises to say where your files are. Windows Hello and
  Touch ID are no longer asked to be touched or called a security key.
  Disconnect says it stops every copy. Sorting by size or date says
  smallest or newest first rather than A-Z. The 30-day note on deleting
  appears only when there is backup storage.
- A security key removed on one computer stays removed. Another computer
  that still had it could publish it again, and it came back everywhere.
- Leaving Favourites open no longer keeps the silo from locking itself.
- The new recovery code a key change makes is shown in its own window and
  stays until you say it is written down. It could be lost before.
- Adding files from Explorer into another open silo no longer leaves the
  window showing one silo while it works on the other.
- Enter or Delete on a dialog's button no longer opens or trashes the file
  selected behind it. Shift-click selects the files shown between the two
  clicks when the list is sorted. Ctrl+V adds copied files.
- A protected note's first line is no longer shown in lists or found by
  search before the key check.
- Key changes and the snapshot rebuild wait for a running backup pass
  instead of racing it.
- A file being decrypted when the silo locks is no longer opened afterwards.
- Removing a silo from the list keeps its working copy unless its files are
  deleted too, so changes not yet in a snapshot are not lost.
- Adding a second folder of a silo already in the list is refused instead of
  replacing it.
- Unlocking with a recovery code also tries the copy in backup storage, so a
  code replaced on another computer works here. A code made by a newer
  version says so instead of "doesn't match".
- A failed save of a password entry is undone on screen and keeps the
  editor open, and removed attachments are only deleted once the save
  succeeds.
- Storage timeouts are no longer reported as security key problems.
- A password with leading or trailing spaces survives a CSV export and
  import. A one-time code secret can be typed, and a mistyped one is refused.
- Turning autostart off in Task Manager shows as off here, and installing
  over an older version no longer turns it back on.
- A password copied to the clipboard is cleared even when another program
  was holding the clipboard at the moment the timer fired.
- Uninstalling removes decrypted copies of opened files.
- The daily update check now sends one request. Since 1.0.0 it usually
  sent two to four in the same second, because the check restarted every
  time the window redrew while the first request was still out. It was
  still once a day, and the requests carried nothing new.
- Switching to a silo that is already unlocked now reads its trash, the
  Explorer queue, the auto-import folders and the free disk space. Restored
  items show in Files at once, a failed delete puts the entry back, a
  damaged local copy can be rebuilt after a key unlock too, and a failed
  update install says so on the unlock screen.
- Imports keep custom fields, extra web addresses and one-time code secrets
  SilentSilo cannot use in the entry's notes, and say what went there and
  which passkeys were left out. A CSV export no longer puts a quote before
  phone numbers or @handles, and importing it again removes the quotes it
  added.

## [1.1.0] - Phones, and computers that agree

Windows only, like 1.0.0. The Android app and this release share a silo;
update every computer before adding a phone.

### Added

- An update the daily check found is marked on Settings in the sidebar, and
  Settings opens on Updates while it waits. Nothing is marked when automatic
  checks are turned off.
- Keys enrolled on another device, such as a phone, now appear here after a
  sync, and a key removed on one device stays removed on the others.
- Photos, contacts and shared files a phone sent while its silo was locked
  are added to the silo by the sync, under Phone backup.
- A login saved with a passkey from a phone can be edited and saved without
  a password.
- Copying a silo into another storage shows bytes as well as objects, so a
  single large file no longer looks like a stall, and Stop lands inside that
  file instead of after it. What already copied stays, and running it again
  carries on. A sync shows the bytes of the file it is uploading too.
- S3 uploads a file over 16 MiB in parts, which lifts the 5 GiB limit a
  single upload has. Parts a closed or crashed app left behind are cleared on the
  retry, and anything older than a day by the daily sweep, so none stay
  billed and out of sight.

### Changed

- Built on core 1.6.1. Nothing a silo holds changed in a way 1.0.0 cannot
  read, and 1.0.0 still opens a silo this version has used.
- Update every computer that uses the same silo. A computer still on 1.0.0
  can stop receiving other devices' changes after meeting some of them, and
  content only it holds can be lost when it cleans up storage. It picks
  everything up again once it updates.
- The working copy of a silo's index is now encrypted on disk while the
  silo is open and kept encrypted after it locks, so nothing readable is
  left behind by a crash, a forced quit or a power cut. Unlocking a silo you
  have opened on this computer before is faster than in 1.0.0; the first
  unlock after the update takes longer while the index is rebuilt.
- Locking a silo in which nothing changed no longer rewrites its snapshot.
- On macOS a key enrolled with the built-in authenticator is recorded as a
  Secure Enclave key rather than a FIDO2 credential, and every prompt names
  Touch ID where it used to name Windows Hello. Windows builds behave as
  before.
- Release groundwork for macOS: a platform config with the app and disk
  image targets, an ICNS and a menu-bar template icon rendered from the
  same SVG as the rest, and a release job that builds the universal app.
  Without a Developer ID in the repository secrets the job keeps its output
  as a workflow artifact and attaches nothing to the release.

- The domain crates moved to
  [silentsilo/core](https://github.com/silentsilo/core) and are now a pinned
  dependency rather than part of this workspace. Nothing a silo contains
  changed: the dependency graph was compared before and after, package for
  package and version for version, and the compatibility fixtures still
  rebuild a 1.0.0 silo from its storage. This repository keeps the
  application, its OS integration and the frontend.

### Fixed

- Signing out of Windows or shutting it down, including the restart after an
  update, left open silos' decrypted working copies on disk: the app is ended
  without being asked to quit. Every silo now locks on the way out.
- Decrypted copies a crash, a kill or a power cut left behind are deleted
  when the app starts, and after every lock, including those of silos that
  are never opened again. A file still open in another app when its silo
  locks is reported instead of silently kept.
- A file whose content is on no backup and not on this computer shows as
  Missing, and "Download everything" no longer offers it on every start.
- Installing an update on Windows ended the app without locking open
  silos, leaving their decrypted working copies on disk. Every silo locks
  before the installer starts, and a copied secret is cleared on quit.
- Creating a silo in a folder you picked no longer accepts a folder with
  other files in it, and removing a silo with its files deletes only what
  SilentSilo wrote there.
- The sync pass does not compact or sweep after a pass that could not read
  every record, checks the snapshot horizon against what it received rather
  than what it wrote, and keeps a newer recovery code made on another
  device instead of pushing its own back over it.
- A blank secret in the storage settings is kept only for the same server
  and account, and Test connection needs the silo unlocked.
- Removing or renaming a key, turning the recovery code off, removing a
  storage copy and adding a protected folder need the silo unlocked.
- Refreshing the file list after another device's changes no longer counts
  as use, so auto-lock still happens while other devices sync.
- A one-time code on an entry that asks for a key first is hidden until the
  entry is revealed.
- A password or TOTP secret starting with `=`, `+`, `-` or `@` was exported
  with a quote in front of it. Only the descriptive columns are guarded.
- The save dialog names the full destination and says when it is on
  another computer; the macOS Quick Action quotes the app's path.
- Turning the recovery code off did not stick: a second computer that still
  held the code put it back in storage on its next sync. Turning it off now
  leaves a marker every copy honours, and a code generated afterwards is
  dated after it, even on a computer whose clock is behind.
- A file moved on a computer that had not yet received another computer's
  edit or deletion of it could lose its content. Content a file still points
  at and a backup no longer holds is put back, from this computer or from
  another backup.
- Deleted content is removed from backup storage 30 days after nothing
  points at it rather than at once, so a computer that has not synced for a
  while can still reach it. Emptying the trash frees that space a month
  later.
- An edit made on one computer while another emptied the trash holding that
  file is kept, as a copy at the top of the silo, instead of being lost.
- Changes made here are written so that a computer still on 1.0.0 can apply
  them, where before some stopped it from syncing.
- The first unlock after an update that rebuilds the index took up to half a
  minute on a large silo; it is now several times faster.
- A silo locked straight after its key was changed failed to open again on
  that computer.
- Edge's autofill and its password manager are turned off inside the app's
  window, so nothing typed there, a revealed password included, can reach
  the browser's own unencrypted store. Crash reporting is off as well: a
  crash dump of the window would hold the decrypted password store.
- "Delete permanently" said nothing about the 30 days your storage keeps
  the content, or about an edit made on another computer at the same time
  coming back as a copy. Both dialogs say so now, and deleting a credential
  with attached files names the same 30 days.
- "Everything is backed up" counted records only, so a silo whose records
  had all been sent read as finished while a file was still queued or its
  upload had failed. The backup page now counts both, and a silo backed up
  to a folder, a WebDAV share or an SFTP server no longer reported zero
  records waiting whatever was queued.
- Saving several files, or a folder, replaced files of the same name in the
  destination without asking. It asks once, and leaves them alone unless
  told otherwise.
- Uninstalling left the Explorer menu entries behind, doing nothing on a
  right-click. They go now, with the queue files beside them, and the
  uninstaller says your silos are never deleted. README lists what stays.
- The window no longer stops responding while a long job runs. Every command
  the app answers now runs off the thread that draws the window, the places
  that held the silo's lock while talking to the keyring or the disk no
  longer do, and a target owed a long history is written down in one go
  rather than a database commit per record. The progress counters update
  once a frame instead of once per object, so Stop answers while a copy of
  hundreds of thousands of files is running.
- A storage copy could vanish from the list after it was added: Windows
  Credential Manager refuses more than 2560 bytes, one SFTP target with its
  private key passes that, and the app then read back the older, shorter
  list. The two copies of the list can no longer disagree.

### Security

- Joining a silo, with a key, with the recovery code, or when repairing a
  computer from storage, no longer trusts an "organisation" mark on the keys
  it finds there. Whoever can write to the storage could plant one and block
  key changes and recovery-code changes on that computer.
- The list of protected folders and the record of what was imported from
  them are encrypted. They named every mirrored file by its full path, in
  the clear. The files from 1.0.0 are converted and removed the first time
  the silo is opened, which is why that list now needs the silo unlocked.
- The recovery code's envelope in storage is checked before it is adopted,
  so storage can no longer bring back a code you turned off or replace it
  with one that opens nothing.
- An old copy of the silo's content key put back in storage is reported as
  that, instead of telling every computer to join again, which could not
  work.

## [1.0.0] - First public release

The first public version of SilentSilo: a local-first, end-to-end encrypted
vault for files and passwords.

- **Silos**: portable encrypted folders, several per install, each with its
  own keys, recovery code and backup storage. A silo can live on an external
  drive or inside a cloud-synced folder; nothing decrypted is ever written
  into it.
- **Unlocking**: FIDO2 hardware security keys or Windows Hello, both via
  `hmac-secret`, with a generated, written-down recovery code as the only
  fallback. Deliberately no passphrase option.
- **Files**: an explorer with grid and list views, drag & drop, global
  search over names, trash with restore, and Windows Explorer integration
  for adding and saving files.
- **Credentials**: an encrypted store for logins, cards, identities, SSH keys
  and notes, with TOTP (RFC 6238), a generator, a health view that finds
  reused and weak entries, and CSV import/export compatible with common
  password managers.
- **Runs in the notification area**: closing the window hides it instead of
  quitting, so the Explorer actions and scheduled backups reach the instance
  you already unlocked. On Windows it starts when you sign in, with no
  window and nothing unlocked; the Startup page in Settings turns that off.
- **Backup and multi-device sync**: optional, to storage the user controls.
  Any S3-compatible bucket, a WebDAV share, an SFTP server (with host-key
  pinning) or a plain folder. Devices converge through an append-only log of
  encrypted operations; the provider only ever sees ciphertext.
- **Sync that keeps its own house**: the log is compacted against a periodic
  snapshot, superseded content is swept from storage, joining reports a real
  proportion of the download, and two devices editing the same file offline
  produce a conflict copy instead of a silent loss.
- **Key rotation**: a revoked security key can be made to stop opening the
  silo without re-encrypting the content, because every blob carries its own
  key wrapped under a rotatable one.
- **Getting the data back without the app**: a verification pass rebuilds a
  silo from its storage and a recovery code and compares, a printable
  emergency kit carries what recovery needs, and `silentsilo-extract` reads
  a backup with no GUI involved. The steps it follows are written out in
  [`FORMATS.md`](https://github.com/silentsilo/core/blob/main/FORMATS.md) so a reader can reimplement them.
- **Cryptography**: AES-256-GCM throughout, envelope encryption per
  enrolled key, encrypted local index. Documented in
  [`docs/CRYPTO.md`](https://github.com/silentsilo/core/blob/main/docs/CRYPTO.md).
- **Formats**: everything written to disk or to storage carries a version,
  and a build meeting one it does not know says so instead of guessing. The
  local index is a rebuildable cache of the operation log, so a future
  release can change it without a migration. Listed in
  [`FORMATS.md`](https://github.com/silentsilo/core/blob/main/FORMATS.md), and checked on every build against a committed
  silo and its storage, rebuilt from a recovery code and compared. From here
  on those bytes are what a later release has to keep reading.

Known gaps are tracked honestly in [BACKLOG.md](BACKLOG.md). The installer is
code-signed, and an update is verified against the key built into the app
before it is installed.
