# Architecture map (desktop)

The working map of the desktop application: how a silo is opened, held and
closed, and the order a sync pass runs in. Written for whoever changes this
code next, human or tool.

Everything below the application lives in
[silentsilo/core](https://github.com/silentsilo/core): the key hierarchy, the
persisted formats, the operation log, compaction, the blob lifecycle and the
recovery matrix. Read that map first when a change touches sync, the vault,
crypto, the oplog or blobs. This repository pins a core tag in
`Cargo.toml`, and moving that pin is the moment the two are tested together.

The other documents each own one slice: [STORAGE.md](STORAGE.md) speaks to
users, [ORGANISATIONS.md](ORGANISATIONS.md) is IT procedure. This page owns
the application's moving parts.

**Keep it true.** A change that alters anything described here updates this
page in the same commit.

## Shape

```mermaid
flowchart TD
    subgraph app["src-tauri (Tauri app)"]
        CMD["commands/*<br/>orchestration, per-silo sessions"]
        STATE["state.rs<br/>sessions map, focus, targets"]
    end
    SHELL["silentsilo-shell<br/>OS integration: Explorer verbs,<br/>clipboard, autostart, session watch,<br/>browser extension pipe"]
    HOST["silentsilo-browser-host<br/>started by the browser,<br/>relays frames to the pipe"]
    FE["src/ (React)<br/>views, invoke, event listeners"]
    CORE["silentsilo/core (pinned tag)<br/>vfs, vault, sync, crypto, store, fido"]

    FE -->|"invoke / listen"| CMD
    CMD --> STATE
    CMD --> SHELL
    CMD --> CORE
    HOST -->|"named pipe"| SHELL
```

The application is the only layer that knows there is a window. It owns the
flows (unlock, enrol, join, rotate, recover, import, export), the per-silo
session map and the event names the frontend listens to. `silentsilo-shell`
is the only crate here that talks to the operating system, and it is the one
a port to another desktop platform rewrites.

The commands are the whole contract with the frontend, along with their
parameter names, their event names and payload shapes, and the error strings
`src/lib/errors.ts` matches on. None of those may change without changing
the frontend in the same commit.

Errors stay strings, so everything that compares or logs one keeps working.
One the window should translate carries its key after its English and a
unit separator (`err.rs`: `coded!` for a fixed text, `coded_with` for one
with values); `decodeAppError` splits it and `formatAppError` says it from
`src/i18n/screens/errors.ts`. The English comes first, so a log, a test or an
older reader sees a sentence. Rewording the English in Rust does not lose the
translation; a new key needs its text, and `errors.test.ts` fails on a key
the catalog lacks. Strings meant for the browser extension or an SSH client
are never coded, since nothing there decodes them.

**No command runs on the main thread.** Tauri puts a plain
`#[tauri::command] fn` on the thread that owns the window and pumps its
messages, so anything that command waits for is a window that stops
redrawing and stops taking clicks. Every command here is either an `async
fn` or carries `#[tauri::command(async)]`, which is why commands that borrow
`State<'_, AppState>` all return `Result`. The waits are not hypothetical:
the sessions mutex is held across a replay, the keyring and DPAPI are a
round trip per stored target, and the clipboard is taken by sleeping between
retries. The handful with no bound at all (`app_bootstrap` enumerating
authenticators, `full_copy_status` walking the blob directory, `sync_status`
and `backup_targets_list` polled while a pass holds the lock,
`copy_secret_to_clipboard`) go further and run their body through
`run_blocking`, so they occupy a pool thread rather than one of the async
runtime's workers, which is where the sync pass's network work lives.

## Sync pass anatomy

The pass is core's `silentsilo_app::run_sync_pass`; this app calls it from
`commands/sync.rs::run_sync_pass` with `DesktopHost`, which sends its events
to the window as `sync-report`, `sync-progress` and `vault-changed`, logs its
warnings and reads the stored copies. The desktop had its own copy of the
pass until 1.2; the two drifted, and only core's was under the fleet and
lifecycle tests. `AppState` holds core's state and derefs to it, so a pass
and a command lock the same sessions and the same pass locks: one pass per
silo, and a key operation holds them all (`hold_sync`, core's
`try_hold_sync`). The steps, in this exact order, each placed for a reason:

```mermaid
sequenceDiagram
    participant P as pass
    participant DB as vault.db
    participant T as each target
    P->>DB: read owed-per-target, dek, kek, base horizon, known op ids
    P->>T: lowest snapshot horizon
    Note over P: received through the horizon or less, and the snapshot there genuine? → needs_rebuild, stop
    P->>T: does keys/content.kek open under our DEK? (kek_envelope_state)
    Note over P: rotated away? → needs_rejoin, stop before pushing anything
    Note over P: replaced, records still open? → key_material_replaced, stop
    P->>T: reconcile key envelopes: add keys enrolled elsewhere, honour revocation markers
    P->>T: push_records_to: manifest, KEK, recovery, base snapshot, key envelopes, ops
    P->>T: fetch_missing_ops (op-id diff, above local base horizon)
    Note over P: usable_prefix: stop below the first unreadable object or a newer release's change
    P->>DB: replay, mark_delivered per reached target, mark what each listing named
    P->>T: push_blobs_within: content, within the upload budget
    P->>DB: settle delivery against the copies still taking records
    P->>T: inbox import (items a locked phone sent), finish items on a copy that holds every record
    P->>T: full-copy fetch (any target that has the blob)
    P->>T: compaction if due, only when every copy was read and nothing held back
    P->>T: orphan sweep (deletable targets, daily, 30-day grace) and restore of missing content, same condition
```

- **Push before pull**: a record that exists only locally has no other
  copy anywhere; it goes out before anything else can go wrong.
- **Fetch diffs op ids against the listing**, never a Lamport watermark: a
  device that was offline pushes records below everyone's high-water mark,
  and a watermark skips them forever (then compaction deletes them from the
  bucket, which is how a file vanishes silently). The local base horizon is
  the one lower bound that stays: records at or below it are covered by the
  base snapshot and must never be re-applied.
- **Unreadable objects hold back, not wedge**: replay stops below the first
  unreadable Lamport value, because applying past a hole turns the missing
  record's dependents into `Obsolete`, which is permanent. The rest of the
  silo keeps syncing; the objects are reported and retried. A record that
  opens but sits under another record's name is a copy storage made, and is
  skipped.
- **Compaction and the sweep need the whole picture**: both act on what
  this device believes is referenced, so a pass with a record held back, an
  unreadable object, or a copy it could not read runs neither. The same
  complete passes record `received_through`, the highest Lamport value
  storage listed, which is what the horizon check compares against: the
  highest local record counts this device's own writes and hid a device
  that wrote a lot offline.
- **A target that does not answer is not a target that is empty**: the
  horizon comes from the targets that answer, and one whose records stop
  below the highest horizon is left out as stale. When none answers, each
  is marked failed and backs off. A pass that errors, or stops before any target records an outcome
  (rebuild, rejoin, replaced key), holds that silo's background passes for
  `PULL_INTERVAL_SECS` even with changes waiting (`pass_due`); pressing
  Sync is not held. The loop runs a pass for records owed to copies that are
  due now (core's `owed_now`), not for `pending_count`: one copy resting or
  retired kept that above zero, and the loop ran a full pass every tick.
- **Someone being there clears the backoff**: an unlock, pressing Sync, and
  the window coming back to the front or the network coming back
  (`sync_user_here`: a focus at most once a minute and only when a copy was
  resting, the network coming back every time). The backoff is kept in the
  silo, so a copy that failed while it was locked made the first pass after
  the unlock skip it for up to fifteen minutes while the window said
  "Synced". An unlock also runs a pass of its own at once
  (`sync_after_unlock`), outside the loop, which takes silos one after
  another and could be busy with another silo's upload. A pass that reached no copy
  (`reached: 0`) never moves "last synced".
- **The sweep waits 30 days and puts content back**: a candidate is deleted
  only when an earlier sweep saw it unreferenced and this device first saw
  that 30 days ago (`blob_gc_seen`). A device that has not synced can still
  move a file over content the others stopped referencing. The same listing
  uploads content a row here points at and the target lacks, from the cache
  or another copy (`silentsilo_sync::restore_missing_blobs`), counted in
  `blobs_restored`. Content no row references is never sent, so emptying the
  trash is not undone. The same daily sweep aborts unfinished S3 uploads
  older than 24 hours under `blobs/`, `snapshots/` and `inbox/`
  (`silentsilo_sync::abort_stale_uploads`); a failure there is a warning and
  the sweep carries on.
- **Ops before blobs, and the pull between them**: a visible file whose
  content has not arrived self-corrects next pass; content with no record
  looks like an orphan and gets swept. Same reasoning gives the join order
  in `push_records_to` (identity first, snapshot before log), with content
  after it. The pull sits between the two since 1.5.2: a large upload held
  back every other device's changes for as long as it took. Content goes
  only to copies that took the records, and a pass stops starting uploads
  after ten minutes, saying `more_to_do`, which makes the loop run again at
  the next tick.
- **Keys reconcile before the push**: a device learns keys other devices
  enrolled, and a revocation leaves a sealed marker the others honour.
  Publishing first would put back a key another device just revoked. Since
  core 1.10.0 the tombstone is kept for good (`FORMATS.md`). The step is
  core's `silentsilo_sync::reconcile_key_envelopes`, run the same way as in
  `silentsilo-app`.
- **A content key that will not open is two different things**, and
  `kek_envelope_state` reads the records beside it to tell them apart. If
  they do not open either, the silo's key was rotated and this device was
  not kept: `needs_rejoin`, and the screen offers to set the silo up again
  in place (`vault_rejoin_here`, core's `rejoin_in_place`) with a key on the
  silo or the recovery code, keeping the changes this computer had not sent;
  it used to say remove the silo and set it up again, which lost them. If they still
  open, no rotation produced that state, because a rotation re-seals the
  records first and writes this object last. The object was replaced or put
  back from an older copy, so the pass reports `key_material_replaced` and
  the screen says the storage is what has to be fixed. Rejoining fetches the
  same object and fails on it, which is why the two must never share a
  message. Every target that answers is asked, and the gravest answer wins
  (`gravest_kek_state`: rotated, then replaced, then current): a copy that
  missed a rotation still says current, and letting the first answer decide
  pushed its stale envelope over the rotated one. Never-delete copies vote
  only on a silo with no working copy: a rotation does not touch them, so to
  a device on the new key they always look rotated, and counting them sent
  it to rejoin in a loop, or whenever the working copy was unplugged. One
  that reads as rotated beside working copies is retired: left out of the
  pass with `RETIRED_COPY` as its status and not counted as a copy to reach,
  since waiting on it held the inbox, the sweep and compaction for good.
- **The inbox imports after the push and pull**: an item recorded in one
  pass leaves a copy's inbox only in a later pass that found that copy
  holding every record this device has, with the content staged there, so
  it is never gone from storage while its record exists on this machine
  alone. With more than one target the content is fetched down for the next
  push to spread. Core's `silentsilo_app::inbox_import`, fed this app's
  session map without touching idle timers.
- **Delivery accounting is per target** (`op_delivery`, `blob_delivery`):
  `pushed`/`synced` mean "every configured target still taking records has
  it", which is the only meaning that makes local pruning and eviction safe.
  A copy retired under a replaced key takes nothing new and is left out of
  that, or "changes waiting" never cleared. Removing a target drops its
  rows; a target added later is owed everything, including history. A record
  a copy's listing names counts as delivered there, the ones that just came
  from it included: before, received records read as waiting and the next
  pass asked the copy for each of them again. Core's `mark_delivered` writes
  the whole list under a savepoint, which nests inside the transaction this
  pass wraps the per-target loop in,
  so one commit covers every target: a target owed a long history used to pay
  for a commit per record with the sessions mutex held. A delivery that does
  not commit leaves the records owed, which the next pass settles by finding
  them already in storage. Delivery follows the push alone: a target whose
  push went through and whose fetch failed has its records marked, and the
  fetch failure is still its reported failure.
- **A pass reports bytes as well as items**: `sync-progress` carries
  `bytes_done` and `bytes_total`, non-zero only while one blob is uploading,
  because the blob count stands still for the whole of a large file. The file
  a blob belongs to is looked up once per blob and reused across that blob's
  reports: the lookup takes the sessions mutex, and four a second for a
  gigabyte would put progress reporting in front of everything else. Filling
  one copy from another (`backup_target_seed`) reports the same way on
  `seed-progress`, and its Stop now lands inside an object rather than after
  it.

## Session and lock lifecycle

```mermaid
flowchart TD
    U["unlock (FIDO / device secret / recovery code)"] --> WC{"working copy opens and its<br/>fingerprint matches vault.db.enc?"}
    WC -->|"yes, marked by a lock"| REUSE["reuse it as it stands"]
    WC -->|"yes, not marked (a crash)"| ADOPT["quick_check, refresh vault.db.enc + .bak,<br/>drop stale .next"]
    WC -->|no| DEC{"vault.db.enc decrypts?"}
    DEC -->|yes| OPEN[open + integrity check]
    DEC -->|no| NEXT{"vault.db.enc.next?<br/>(rotation died before rename)"}
    NEXT -->|yes| PROMOTE[promote it]
    NEXT -->|no| BAK{".bak decrypts?"}
    BAK -->|yes| OPEN
    BAK -->|no| REPAIR["vault_repair_from_storage:<br/>rebuild in place from any copy,<br/>recovery code as the door, blobs kept"]
    OPEN --> SESSION["session: conn + dek + kek in memory"]
    ADOPT --> SESSION
    REUSE --> SESSION
    PROMOTE --> SESSION
    SESSION --> LOCK["lock: snapshot to .enc + .bak, mark the copy,<br/>drop conn, wipe plaintext, keep the ciphered copy"]
```

The working copy wins over the snapshot while its fingerprint matches: it
holds the snapshot or more, everything since the last lock after a crash.
Anything else that wrote `vault.db.enc` gets a fresh export (core's
ARCHITECTURE.md, "The working copy outlives the lock"). Up to three
silos stay open (`MAX_OPEN_SILOS`), least-recently-used evicted; every way
in funnels through `open_focused_session`, which refuses a session that is
not the focused silo's (the focus moved while it was opening). Long
operations snapshot the session's cheap parts (`SessionSnapshot`) and take
the sessions mutex only per row, never across encryption or network work;
they pin the silo id they started on rather than re-reading focus. A decrypt
that finishes after its silo locked deletes what it wrote
(`state::discard_if_locked`) instead of opening it.

Opening a file (`vault_open_file`) reports each step to the window as
`open-progress` (preparing, downloading, decrypting, opening), measured by
the size of the `.part` file the download and the decrypt write, so neither
needs a callback in core. Cancel (`vault_open_cancel`) gives up a download
at once; a decrypt cannot stop half way, so what it wrote is deleted when it
ends and nothing opens. The copy gets a random name with the original
extension, in a folder EFS-encrypted where Windows can
(`silentsilo_vault::opened_file_name`, `encrypt_scratch_dir`; core
CRYPTO.md, "Files opened in another application"). A copy decrypted in this
unlock and left as it was written (same path, content, size and modified
time, `AppState::opened_copies`, keyed by file id) is opened again without
decrypting it again; the epoch moving forgets them all. After the viewer
starts, `shred_when_released` asks every two seconds which processes hold
the copy (`silentsilo_vault::holders`, Windows only) and shreds it once one
held it and none does; attachments get the same watch. Every other copy
waits for the lock sweep, which shreds rather than deletes. Every copy handed to
another program, a file or an attachment, carries the Mark of the Web on
Windows (`silentsilo_shell::mark_from_elsewhere`, a `Zone.Identifier`
stream with `ZoneId=3`), written before the copy is made read-only: whoever
can write to the silo chose those bytes, so Windows and Office treat them as
a download.

Saving out (`vault_export_file`, `vault_export_folder`) shows on the same
card through the same event and the same cancel, keyed by the file or folder
id. A folder's download counts bytes across every blob it fetches
(`ensure_blobs_local_watched`), its decrypt counts files, and a stop lands
between files; the files already written stay.

The silo evicted to make room is taken out of the map under the mutexes and
snapshotted after they are released, and its eviction does what a lock
does: its copied password is taken back and `scratch-still-open` is sent
when a file stays held. Every way in registers the silo root in
`AppState::opening` (`state::opening`) before building a session, until it
is in the map or abandoned, and the scratch sweep that follows any lock
keeps those roots as if open: the sweep runs from other threads and would
otherwise delete a working copy being opened. A silo that is not open gets
no idle timer (`touch_if_open`, and `idle_seconds` lists open silos only),
and a lock takes back the clipboard only when the secret on it came from a
silo being closed. Close and lock carry on through a mutex a panic
poisoned, rather than reporting a lock that closed nothing. On exit each
open silo is closed once, and closing writes its snapshot; nothing flushes
before it.

Auto-lock is decided twice. The window's sweep asks `silo_idle_status`
every 5 seconds and locks a silo past its own timeout, or the app-wide one
set under General. A Rust task does the same every 10 seconds with two
minutes' margin (`spawn_idle_backstop`), for a window that crashed or hung,
which used to leave the silo open until the app quit. The app-wide default
lives in the window's settings; the window tells Rust at start and on every
change (`app_set_auto_lock_default`), and no silo opens before it has. A
silo the backstop locks is announced as `silo-idle-locked`. Whatever the
window sends is held to 1..=360 minutes (`state::auto_lock_minutes`): a 0
or a huge number used to switch the backstop off.

The last minute is announced. In front, the window counts it down
(`LockSoonBar`), and any use takes the bar away with the timer. Not in
front, the backstop's task sends a system notification for the silo on
screen (`notify_before_lock`), in words the window set for the language in
use (`app_set_lock_notice`, which also turns it off). Rust sends it because a
window hidden in the tray runs its timers late. Work the user started and
waits on (a check of the copies, a seed, a trial recovery) holds the silo
open while it runs (`state::hold_open`): idle reads 0, and the work's end
counts as use, so the result is still on screen when it finishes.

Every lock the window hears of forgets what its pages kept for that silo
in `lib/lasting` (`forgetLasting`, or `forgetEverySilo` for
`silos-locked`): an import parsed and waiting to be filed is passwords in
clear, and a breach check still running stops and keeps nothing. The five
events are `silos-locked`, `silo-idle-locked`, `silo-audit-locked`,
`silo-key-removed-locked` and `silo-auto-locked`; the last two name the
silo by `id` as well as `name`.
Work that writes its result when it ends (an import, the breach check)
asks `useLastingCheck` before writing, so a result that lands after the
lock goes nowhere.

A sync pass that learns the key this session was opened with was removed
on another device (core's `opened_key_removed`) locks the silo
(`vault::lock_for_removed_key`, from `sync::run_sync_pass`, the one caller of
core's pass; a test reads the sources for a second one). Whoever removes a
key expects it to stop opening the silo. A removal made on this computer,
or a session the password or the recovery code opened, stays open. A
computer that has not synced opens once more with the removed key, and the
pass that follows the unlock locks it again: unlocking offline is kept.

Removing a silo from the list keeps its ciphered working copy unless the
files go too: while the folder stays, that copy can hold the only record of
changes since the last snapshot. Deleting the files is refused for a silo
that is not unlocked here (`silo_forget`, `err.unlock_to_delete`); taking it
off the list still works locked. Either way the window removes every key
its web storage held for that silo (`forgetSiloStorage`): reminders,
ignored Health findings, offers made.

On Linux the app locks every silo when the session locks or the machine is
about to sleep, as on Windows and macOS: `silentsilo_shell::session_watch`
listens to logind on the system bus (`PrepareForSleep`, the session's
`Lock` signal and its `LockedHint` turning true). The session is found by
`XDG_SESSION_ID`, then by process, then (from 1.5.1) as the user's
graphical session, logind's `Display`: an app started at sign-in by
systemd's autostart generator or by GNOME Shell runs outside the session
and found none. Failures are logged. A system without logind has only the
idle timer.

Key operations (enrol, add, remove, rotate, resume), the snapshot rebuild and
a seed take the sync flag for as long as they run (`sync::hold_sync`), after
waiting up to 90 seconds for a running pass. A pass that loaded `fido.json`
before a key change and saved it after would put the old envelopes back.

A key change (rotate or resume) opens every target before the first touch
and stops if one will not open: skipped, it would keep the old key readable
there. The re-wrapped keys and the new recovery envelope commit with the key
in core (`rotation::commit_rotation_with`); past that commit an error locks
the silo. Right after the commit the key envelopes are published with the
recovery envelope (`publish_key_envelopes_now`): left to the next pass, a key
kept through the change was refused everywhere else until this machine was
unlocked and synced again. A seed runs with the silo's key (`seed_target_checked`), so a copy
that missed a rotation cannot put the old key back on another.

Resuming a change that core 1.9 or earlier staged
(`rotation::staged_by_earlier_release`) commits it and then, in the same
call, stages and commits a second change to a key made there. That key's
new key sat in the silo folder, where anyone who held the old key could
have written their own. Only the second recovery code is shown.

## Key checks in Rust

The window can be driven by a script, so what a key check guards is checked
here, not only on screen. `commands::vault::verify_presence` is the one
ceremony: Windows Hello or a key enrolled on this silo, whose derived key
must open this silo's DEK. On a computer where no key of the silo is
proven (enrolled or unlocked with here) and the silo has an unlock
password, the ceremony is the password typed again:
`commands::password::ask_password` sends `password-confirm` to the window,
waits up to three minutes for `password_confirm_answer`, and checks the
answer against the open silo (`flows::check_password`), three tries.
Whether a change asks at all is core's `confirmation_for`, from how the
session was opened (`silentsilo_app::Unlocked`, kept in core's `AppState`
and reset on every open) and what this computer has (`device_means`). A
key taken in from storage and never used here does not count as one this
computer has, so a computer that joined with the password is not asked for
a key it may never have seen. On a silo without a password any usable key
counts, as before passwords: there is nothing else to ask for. A join with
a key confirms that key here and records the session as opened by it
(`vault_join_from_storage`), so the first session after a join asks for it.
In a session the recovery code opened, `verify_presence` asks nothing where
it would ask for the password: that is how someone who forgot it gets in.
A fill, an SSH signature or an auto-type still asks for it
(`Presence::hands_out_a_secret`): each hands a secret to another program,
and a program can click the button that starts it. A silo's first
password, typed while the silo is being made, counts for two minutes
(`PASSWORD_GRACE`, `AppState::first_password_at`): the code and the first
copy that follow it ask nothing more. Nowhere else: an unlock or a
confirmation starts no window, so a session left open asks every time. A
key is asked every time. On a silo without a password, a keys file with no
key usable here, or one that does not read, still goes to the key check,
which refuses (`device_means`), as before passwords.

The password dialog is one question at a time: a second one while it is
open is refused (`err.password_ask_busy`), so a program that clicks Fill
cannot swap the question being answered. Its wrong answers count with the
unlock's and wait as they do. The keys are read once the answer is in, a
lock of the silo ends the question (`close_session`), and an answer that
arrives after the lock counts for nothing. The window tells the backend
when the dialog leaves the screen with a question open.

- **Protected entries** ("ask again before revealing"). `vault_read_passwords`
  gives the window such an entry without its secrets: the fields in
  `SHOWN_WHEN_WITHHELD` (name, username, address, filing, the card holder,
  identity fields, the SSH public key), empty `password` and `notes`, and
  `withheld: true`. `fido_reverify` with the entries' ids asks for the key
  and returns them whole; for `REVEAL_FOR` (3 minutes, the window's own
  grace for one touch) the list read comes with them whole as well, and the
  epoch moving forgets that. The window keeps a whole copy it holds while the
  entry has not changed (`keepRevealed`). Saving a withheld entry whole is
  refused (`err.entry_withheld`); a star or a move goes through
  `vault_arrange_password`, which changes only that field on the entry as
  stored, so a stale copy in the window cannot undo another device's edit
  either. Deleting or moving protected entries asks for the key once for all
  of them. `vault_delete_password` checks it too (`err.entry_needs_key`):
  a protected entry goes only within `REVEAL_FOR` of its key check. A move
  is filing and is checked only in the window. A silo with no key keeps
  its entries whole: there is nothing to ask.
- **Lasting changes** ask for a key at the start of the command
  (`confirm_lasting_change`): a recovery code made or turned off, a key added
  (a key already on the silo first) or removed, a backup destination added,
  pointed at another place or set back from never-delete to ordinary
  (`backup_target_update`, `Presence::ChangeCopy`; new details for the same
  place are not asked), an export, the activity log turned off
  (`audit_set_enabled`), the unlock password set, changed or removed. All
  of these refuse a locked silo. Not on a silo with neither a key nor a
  password, nor in a session the recovery code opened (an unlock or a join
  with it): that is the way back in when the keys are lost. Which session
  that is comes from core's `Unlocked`, set by
  `audit::set_unlocked_with_code`, never from the name the log shows: a key
  can be labelled "recovery code", and one so labelled used to skip every
  check here. After the touch it refuses
  (`err.switched_during_check`) when the focused silo is no longer the one
  it asked about: callers read the focused silo after it, and a switch
  during the touch let one silo's key confirm a change to another. Commands
  that wait on storage or on the log pin the silo id at their start and use
  it throughout (`targets_for`, `with_session_id`, `record_in`); there is
  no helper that follows the focus to storage any more. An organisation's key, where the silo needs one, is the
  check.
- **Writing a file where the window says.** Every export and saved copy
  refuses a silo with neither a key nor a password (`require_way_in`,
  `err.export_needs_way_in`): the window never offers one there, and such a
  silo asks nothing first, so a script in the window could otherwise make a
  new silo with the app locked and write anything anywhere. The exports
  behind a save dialog (CSV, KeePass, `.silopwd`, the activity log) also
  take a path from `chosen_path`: the dialog is opened by the backend
  (`pick_save_path`), each path it returns serves one write within 15
  minutes, and a lock forgets them (`err.save_path_not_chosen`). A
  cancelled dialog drops the export's key check, and `passwords_for_export`
  answers only while a chosen path waits. Saved copies of files keep the
  window's path: several go into a folder chosen once, and the Explorer's
  "save here" names its own folder. A test reads the commands' source and
  fails when one of them loses its guard.
- **The unlock password** (`commands::password`). Unlocking with it tries
  this computer's copy of the envelope, then storage's, for a password
  changed elsewhere since the last sync: only one newer than this
  computer's, and none a removal marker on that store covers. After five
  wrong ones each try waits (30 s, 1 min, 5 min, never more than that even
  when the clock moves back), counted in `unlock-tries/<silo>.json` under
  app data so a restart does not reset it, one check at a time. A join with
  the password counts against the silo the storage holds. That stops
  someone at the keyboard, nobody who copied the envelope. The activity log
  takes a set or a removal before it is made. Removing it is refused while no
  key this computer can use opens the silo here (`usable_key_here` and
  core's `key_opens_here`), and removing the last key is allowed when it
  is set, with `master.dek.enc` moved under it. The first key that opens
  the silo here takes `master.dek.enc` back (`fido_add_key`). A first
  password needs a recovery code beside it (`err.password_needs_recovery`),
  except while a silo is being made. On an organisation's silo setting it
  takes one of the organisation's keys, and an organisation key cannot be
  the first key of a silo that has a password (`err.org_only_new_silo`). A
  key change keeps the current password when it is typed and checked
  (`PasswordAfter::Sealed`, committed with the keys by
  `commit_rotation_with_password`); a new one is never set there, so a typo
  cannot become the password everywhere. It drops it only when the user
  unticks it, with a key kept: finishing a stopped change with a key and no
  password is refused (`err.rotate_password_needed`) unless unticked
  (`drop_password`). With the password as the only way left, the last key
  goes only when a recovery code is there too. A silo with
  only a password has no keys file (`keys_or_empty` reads one that is
  absent, or empty from an earlier build, as no keys). A password-only
  folder can be added back from disk (`AddPlan::MintSecret`).
- **A removal that reaches a computer no key opens** leaves the password
  there (core's `KeptAfterRemoval`); the window says so once per run.
  A locked silo with neither a key nor a password but with a recovery code
  goes to the unlock screen on the code, not to the enrolment screen,
  unless this computer still holds its device secret (`device_secret` in
  the bootstrap). Sync notices about the password name the silo.
- **The recovery code stays** while no key outlives this computer, and
  always on a silo with an unlock password
  (`err.recovery_needed_password`).
  `recovery_disable` refuses (`err.recovery_needed_platform_only`) unless a
  usable, confirmed portable key is enrolled: Windows Hello and Touch ID go
  with the machine or its TPM. `recovery_status` reports it as `required`,
  and Settings explains it instead of offering the button.
- **Exports** ask every time. The window asks before the file is chosen
  (`fido_reverify` with `export`), which stands for `EXPORT_FOR` (5
  minutes) and is used up by the write (`take_export_confirmation`); a write
  without it asks then. A CSV is built in the window, so the protected
  entries in it come whole from `passwords_for_export` after the
  confirmation; a KeePass export has the backend put them in. Both files are
  this user's alone (`silentsilo_shell::write_private_file`: 0600, or on
  Windows a protected access list naming only this user). A CSV puts an
  apostrophe before any value a spreadsheet would run as a formula, in
  every column, and this app's own import takes it off again.

## Security key PIN

On Linux and macOS the app talks to a removable key itself (core's
`ctap2`), so a key's PIN is asked in the window: `pin::install` gives core a
prompt that emits `fido-pin-request` from the ceremony's blocking thread and
waits up to two minutes for `fido_pin_answer`; `SecurityKeyPinDialog` sits
beside the toasts, so it shows on every screen, unlock and enrolment
included. A key with a PIN is always asked for it, as Windows asks in its
own dialog: `hmac-secret` gives another secret without it, and a key asked
differently on two platforms would open neither's silo on the other.

From 1.5.1 a key without a PIN is not enrolled: on Windows the second
ceremony (`derive_enrolment_material`) refuses an unverified one, and over
CTAP2 core refuses a key with no PIN set. A key enrolled earlier without one
and given a PIN since still works on Linux and macOS: every check that a
key opens the silo (`vault_unlock`, `verify_presence`, the rotation checks,
setting up from backup, an organisation key's touch) goes through
`secret_that_opens`, which tries the unverified secret too. The ceremony
brings that one back only when the verified one opens nothing: it is given
`envelope_check`, a copy of the envelopes, so an ordinary unlock stays one
assertion. The unlock then emits
`key-added-without-pin`, so the window asks for the key to be added again,
and a rotation re-seals such a key under its verified secret. On Windows
there is no such secret to try, so the unlock says
`err.key_added_without_pin` rather than a decryption error.

Touch ID is enrolled with core's `ecdh-p256-hkdf-sha256-v2` from 1.8: the
enclave agreement and a secret kept in this Mac's keychain, so a copy of
storage alone gives a future quantum computer nothing (core CRYPTO.md,
"Quantum computers"). A v1 key still opens. Unlocking with one emits
`touch-id-superseded`, and the key list marks every v1 Touch ID or Face ID
key (`ListedKey::superseded`), so the person adds Touch ID again and removes
the marked entry with the commands that already exist. Nothing is replaced
for them: a key change is theirs to make, with a key in hand.

## Activity log

Core owns the format, the queue on this computer and its delivery (core's
ARCHITECTURE.md and `FORMATS.md`). This app decides what is an event and
when it is written (`src-tauri/src/audit.rs`). Nothing is written while the
log is off; every call then returns at once. It is on by default: core
starts it at the first pass, and `open_focused_session` asks core to start
it for a silo with no copies (`start_audit_by_default`). The switch, under
Settings > Devices (`audit_set_enabled`, `AuditLogPanel`), acts on this computer at once
and asks for a sync, which carries the policy to the copies; core's pass
does that part. Reading (`audit_read`) and export (`audit_export`, CSV with
formula-like cells kept as text, or JSON lines) go through core's
`read_audit_log` with the silo's content key, on the Activity page
(`ActivityView`, in the sidebar before Settings); a silo whose log is off
says so there. The page asks for 100
entries at a time: `audit_read` with `refresh` reads every copy (core opens
only segments it has not opened since the silo was unlocked) and keeps the
result in `AppState::audit_page`; "Show older" and the search, which runs
here over the whole log, page through that without reading the copies
again. What is held is the log in clear, for one silo and one unlock: the
page closing (`audit_read_close`) drops it, and so does anything that moves
the epoch (`bump_epoch`: a lock, a switch, an eviction), and a read still
running when either happens keeps nothing. Every close path also calls
core's `forget_audit_read`. Activity sits in the
sidebar for every silo, an organisation's included, so whoever uses the
silo sees that it is recorded; the window reads `audit_status` when a silo
opens, after every pass and whenever the switch moves.

An organisation's log asks for an organisation key at every step
(`fido::touch_organisation_key`, which is `prove_organisation_key` keeping
the wrap key): starting it (`audit_org_start`, or by itself at the first
enrolment of an organisation key), reading and exporting it, changing the
retention and removing old segments. Adding an organisation key wraps the
log's key for it with the touch that authorised the addition; a silo whose
log was never started starts it there.

- What leaves the silo is recorded before it happens: a secret shown or
  copied, a file or attachment opened or saved outside, a login filled in the
  browser, a signature made with an SSH key, passwords exported. A change inside the silo is recorded before
  it is stored too, so nothing happens unrecorded; one that then fails
  leaves an event for something attempted. Imports are the exception: one
  event with the count, after the fact, never refused.
- An organisation's silo whose event cannot be written is locked
  (`audit::record_in`) and the action refused; the window hears
  `silo-audit-locked`. A personal one logs a diagnostic and goes on.
- The window holds the entries, so showing one is something only it sees.
  `audit_note` takes exactly two notes from it, `entry_revealed` and
  `passwords_imported`; everything else is recorded in the command that does
  it. A copy carries what it was (`CopiedSecret`) and is recorded inside
  `copy_secret_to_clipboard`, before the clipboard holds it. A save says what
  it was (`EntryChange`), which only the window knows: new or edited, a
  restore, cleared history, one of an import.
- The lock is the session's last event (`silentsilo_app::record_lock`, from
  `close_one`), which also closes the batch into a segment for the next
  pass.
- Every event names the key the silo was unlocked with, as `via` (a key's
  label, Windows Hello or Touch ID when it has none, or `recovery code`).
  The unlock that opens a session sets it (`audit::set_unlocked_with`);
  `open_focused_session` clears it first, so a session opened without a key
  (a new silo, a join) carries none rather than the last session's. The
  unlock event names its key itself. A reader that predates `via` shows it
  as a plain detail.
- Recording takes the sessions mutex and the queue's file lock, so it is
  never called with the sessions mutex held.

## Cloud sign-in

OneDrive, Dropbox and Google Drive copies are reached by signing in, not
with keys the user pastes. `cloud_sign_in` hands core's
`silentsilo_vault::cloud_sign_in` an opener for the system browser; core
binds the loopback listener, runs PKCE and the code exchange, asks the
provider which account it reached and keeps the tokens in the process as a
pending sign-in. The command returns the account to show and an id, nothing
else: no code or token ever reaches the frontend.

The form then saves the copy with `{kind, signIn, folder}`. Core builds the
target from the pending sign-in's account, never from anything the UI sent,
and `storage::describe` opens it with the pending tokens for the usual
checks (foreign vault, test write). Only after the list is saved does
`Described::adopt` store the refresh token under the target id, so a check
that fails leaves no token behind. Joining from backup storage does the
same after `save_s3_config`, inside the join's cleanup.

### Backup destinations

Every place a silo backs up to is a destination, all equal: added
(`backup_target_add`), changed (`backup_target_update`) and removed
(`backup_target_remove`) one at a time on the Backup screen, each with its
own never-delete setting. There is no main one and no "disconnect
everything"; core's `save_targets` keeps ordinary destinations ahead of
never-delete ones, because releases before 1.9 treat the first as the main
one. Never-delete is written to the destination for every device
(`silentsilo_app::destination::set_role`) and is turned off only after a key
check, with the destination written first. The shared role decides only
where content may be deleted (core's sync pass). Removing a key or the
password and turning the recovery code off keep to this device's own roles
(`targets_for`), like key changes, rotations and publishing: a credential
left on a destination another device keeps never-delete would still open
for releases that do not read the marker. Readers try ordinary destinations first. `backup_islands` says
which devices share no destination with all the others, and before a
destination is removed, which would. This computer relays: content other
devices wrote, missing from one of its destinations, is sent on in the next
pass (`Host::relays_content`).

Every change and removal asks for the key (`Presence::ChangeCopy`) and reads
the list again after it, so an add or removal made meanwhile stays. A
changed connection must reach a place that already holds this silo
(`place_for_this_silo`): an empty place is a new destination, filled before
the old one goes, since an edit carried only this computer's content there
and the old place read as replaced. A destination's "behind" count adds the
content its last sweep found missing (core's `copy_missing`). A fill holds
only its own silo's sync (`hold_silo_sync`, core's `try_hold_silo`).

Imports take one claim before their first await (`claimImport` in
`App.tsx`): drop, paste, Add files and the Explorer dialog's confirm. Two
drops, or Ctrl+V held, each passed the busy check while the other measured
the disk, and nothing is imported while the Explorer upload dialog is open,
since that dialog can move the focus to another silo. "Add files" sends the
silo it started in with every file (`vault_import_file`'s `silo_id`). The
Explorer queue adds to what the dialog holds (one process per selected
file) and keeps what arrived during an upload. A second file of the same
name in one drop or paste gets a name of its own (`import_one_as`), and an
import that cannot be recorded removes what it sealed. Before a drop, a
paste or Add files, `vault_import_clashes` names the files the folder
already holds, and one question lists them with a box each: a ticked file
replaces its namesake (which keeps what it held as an earlier version), an
unticked one is left out of the import (`ImportClashDialog`). No free name
is made up for it; `keep_both` stays in the commands, unused by the
screens. The "Add to SilentSilo" window asks the same as a second step of
its own, since a dialog over a dialog leaves the one beneath taking clicks,
and removes every path it asked about from its queue, skipped ones
included. Auto-import folders replace
without asking: keeping a folder in step is what they are for. Emptying the trash
sends the ids the question listed (`vault_empty_trash`'s `shown`, core's
`empty_trash_shown`). The auto-import scan stops when the silo locks.

`backup_target_reconnect` gives a copy a new sign-in when the old one stops
working, and refuses another account: the copy would point at an empty
folder. Removing a destination ends Dropbox sign-ins at Dropbox
(`end_cloud_sign_in`); Google's revocation would end every computer's
sign-in to that account, and Microsoft has none for personal accounts, so
those are only forgotten here. Saving a shorter list forgets the dropped
targets' tokens in core either way.

A finished sign-in nothing saves is let go: the form's Cancel or Back, and
signing in again in the same form, call `cloud_discard_sign_in` for the ones
it held (`discardSignIns` in `StoreConfigForm`), and when the last silo
closes, by a lock, a removal or an organisation's log that could not record,
every unsaved one goes (`forget_sign_ins_when_all_locked`). Not when
the form unmounts: a parent may swap it for a progress screen while the save
it started is still adopting the sign-in. A discard after a save is harmless,
since adoption already took the sign-in out of the list.

One sign-in runs at a time (`SignInSlot`). Cancel, or starting another,
drops the waiting future, which closes the listener and frees its port. The
error for that says "stopped", not "cancelled": `errors.ts` reads the
second word as a security key prompt. `cloud_providers` lists what this
build can sign in to; a build without Google's client secret leaves Google
Drive out.

## iCloud Drive

An iCloud Drive copy has no sign-in: it is the computer's own iCloud, and
core stores only a folder name (`{kind: "icloud", folder}`) and finds
SilentSilo's container from the user profile on macOS and Windows. The
form asks `icloud_status` whether this computer can have iCloud Drive at
all (the tile is hidden on Linux), whether the container is there (it
appears once iCloud Drive is on and the iPhone app has used it, so the step
says how to get there and offers Check again), and which silo folders it
holds, for setting up from it. Saving and the checks then go through
`storage::describe` like any other kind.

## Browser extension

The extension (silentsilo/browser) fills a username and a password into a
page, and offers one typed on a page for saving here, and nothing else. Its contract with this app is `docs/PROTOCOL.md` in
that repository; message shapes change there first. The path:

```mermaid
flowchart LR
    EXT["extension<br/>(service worker)"] -->|"native messaging<br/>stdio"| HOST["silentsilo-browser-host.exe<br/>one per connection"]
    HOST -->|"\.\pipe\silentsilo-browser-&lt;SID&gt;"| PIPE["pipe server<br/>silentsilo-shell::browser_pipe"]
    PIPE --> H["src-tauri/src/browser<br/>handlers, confirmation"]
    H --> L["browser/logins.rs<br/>list_passwords, logins only"]
```

- **The host** (`crates/silentsilo-browser-host`) is a separate small binary
  so the browser never starts the app, with its webview, to relay a message.
  The browser names the calling extension in the arguments, in one of two
  forms. Chrome, Edge and Brave pass its origin first
  (`chrome-extension://<id>/`, then `--parent-window=<n>`); Firefox passes
  the path of the manifest it read, then the add-on id. The host takes a
  `chrome-extension://` first argument as the Chromium form and checks it
  against the Chromium list only; anything else must be a `.json` path
  followed by an id on the Firefox list (`allowed_caller`). It refuses a
  caller on neither before it opens the pipe. The lists are compiled in.
  `allowed-origins.json` holds the store ids: `chrome_web_store` holds the
  Chrome Web Store id, `firefox_add_ons` holds `browser@silentsilo.com`,
  and `edge_add_ons` holds the Edge Add-ons id (Brave installs from the
  Chrome Web Store and has no list).
  `allowed-origins.dev.json` holds the development Chromium id, let in only
  by debug builds and builds with the `dev-extension` feature. It is pinned
  by a developer's own key, which no repository holds. A Firefox id is
  chosen by its author and becomes unique only when someone first submits
  it to addons.mozilla.org; our submission of 20 September 2026 claimed
  `browser@silentsilo.com`, the id fixed in the extension's
  `browser_specific_settings`, so it moved from the dev list to the release
  list, and the dev list has no Firefox id now. `--check-release` fails a
  host that lets a dev id in or names no store id.
  `build-release-local.ps1` checks the JSON before it starts
  (`browser-host-release.ps1`, the same rule as `release_verdict`): all
  three lists empty means the release ships without the host, so a desktop
  release never waits for a store listing, and any one of them, the Firefox
  list included, ships it. A dev id of either kind in a release list,
  anything but a plain extension origin in a Chromium list, or anything but
  an add-on id as MDN defines it (`name@domain` of at most 80 characters, or
  a GUID in braces) in the Firefox list stops the build. When the host
  ships, the script runs `--check-release` on the built binary. Unit tests
  keep the dev ids out of the release file. `--write-manifest` writes both manifests
  the browsers read: `silentsilo-browser-host.json` with `allowed_origins`
  for Chromium, `silentsilo-browser-host.firefox.json` with
  `allowed_extensions` for Firefox. A Firefox temporary add-on can claim any
  id, as an unpacked Chromium extension can claim a store id through its
  key, so an id on the list says which extension it claims to be, not which
  one it is.
- **No host, no pipe.** When `silentsilo-browser-host.exe` is not beside the
  app, Settings shows "The browser extension is not part of this build."
  instead of the toggle, and the pipe is never opened, whatever the saved
  setting says. In development, `cargo build -p silentsilo-browser-host`
  puts it beside the debug app.
- **Store links.** Under the toggle, "Get it for Chrome", "Edge", "Brave"
  and "Firefox" open the extension's listing in the default browser through
  the opener plugin. The URLs are in `src/lib/extensionStores.ts`, empty
  until each listing exists; an empty one shows no link, and one that is
  not https on the store's own host is never shown. Brave uses the Chrome
  Web Store link. The installer never installs the extension. The setting
  stays off by default, as Bitwarden's and KeePassXC's browser integration
  do: while it is on, any program of this user can reach the channel. A
  click on a store link turns it on, since getting the extension says the
  person wants it to reach the app.
- **The host checks who started it** (release builds only; tests start it
  from cargo). Its parent must be one of these, running as this user, with
  a valid Authenticode signature from the publisher named: under
  `<Program Files, Program Files (x86) or %LOCALAPPDATA%>`,
  `Google\Chrome*\Application\chrome.exe` (Google LLC),
  `Microsoft\Edge*\Application\msedge.exe` (Microsoft Corporation) or
  `BraveSoftware\Brave-Browser[-Beta|-Dev|-Nightly]\Application\brave.exe`
  (Brave Software, Inc.); or `firefox.exe` anywhere (Mozilla Corporation).
  Firefox lets the person choose its folder and drive, and comes through
  Scoop, as a portable copy and from the Microsoft Store (from 1.5.1); its
  place says nothing, so the signature is what makes it Firefox, and Tor
  Browser, LibreWolf or Waterfox, signed by others, are refused. The browser must
  match the argument form: a Chromium origin from Chrome, Edge or Brave, a
  Firefox id from Firefox. Chromium browsers start a host through
  `cmd.exe` unless a policy says otherwise, so a `cmd.exe` in a system
  directory between the two is stepped over. Firefox starts an `.exe` host
  directly from its main process (`NativeMessaging.sys.mjs` through
  `Subprocess`, which goes through `cmd.exe` only for `.bat` and `.cmd`), so
  a Firefox behind `cmd.exe` fails. A parent whose id was reused (started
  after the host) fails. Anything else gets `browser-not-supported` for
  every request, without the pipe being opened, and the host exits with
  code 3 when the browser closes the port. Until 1.5.1 it exited at once,
  and the extension read that as the app not running.
- **The host checks the pipe is the app's** before writing to it. The pipe's
  owner SID (`GetSecurityInfo`) and the server process's token user
  (`GetNamedPipeServerProcessId`) must be this user, and the server's image
  must be `SilentSilo.exe` in the host's own directory (debug builds may name
  another through `SILENTSILO_BROWSER_HOST_TEST_SERVER`, for the tests).
  The client opens with `SECURITY_IDENTIFICATION`, so a server can never
  act as it. On any mismatch the host answers `channel-not-app` to each
  request with a message of its own, writes nothing to the pipe and never
  relays. When nothing listens it answers `app-not-running` itself and
  exits when stdin closes. It never starts the app. The extension closes
  the port after that answer, so its next request starts a new host, which
  finds the app once it runs with the setting on. It copies frames without
  parsing them beyond the 64 KiB limit, and wipes each one after passing it
  on.
- **The pipe** is `\.\pipe\silentsilo-browser-<user SID>`, created with a
  protected DACL granting the current user alone (`O:<SID>D:P(A;;GA;;;<SID>)`),
  remote clients rejected, and the first instance created with
  `FILE_FLAG_FIRST_PIPE_INSTANCE`, so a program that took the name first
  makes the toggle fail rather than receive the extension's requests. It
  exists only while Settings > Browser extension is on
  (`%LOCALAPPDATA%\SilentSilo\browser-extension.json`, off by default). The
  server runs on the async runtime, one task per connection and one per
  request, so a fill waiting for the user does not hold up a `status` on the
  same connection; at most four requests per connection are in progress,
  and the next frame is read only when one ends. When it cannot create the
  next instance (all 16 taken) it retries with backoff up to 5 seconds
  instead of stopping, since a stopped server would free the name. Each new
  instance must be owned by this user, or the server stops. It stops on exit
  and when the toggle goes off; a fill still waiting then ends with its
  connection.
- **The app checks who connected** (`ClientCheck`, before reading a byte).
  `GetNamedPipeClientProcessId` gives the client; it must run as this user,
  from `silentsilo-browser-host.exe` beside the app's own executable, and in
  release builds carry an Authenticode signature whose signing certificate
  is the app's own. Any other client is disconnected unread and the refusal
  goes to the diagnostics log. A release built without signing therefore
  admits no host.
- **What a client may ask is rationed** (`browser/limits.rs`). `logins`,
  `search` and `show` share a bucket of 20 per connection, one more per
  second, and one of 60 across all connections, one more per half second.
  `search` also has its own of 15 across all connections, one more per 4
  seconds: a search names logins saved for other sites, with usernames, so
  a sweep of two-letter queries would list the silo, and now takes most of
  an hour. A `search` under two characters finds nothing, one answers at most
  10 logins, and searches name at most 40 different logins per unlock of a
  silo (`limits::SearchReach`); past that a search is `busy` until the silo
  locks or another is focused. `fill` has 3 per connection,
  one more per 20 seconds, and 4 across all connections, one more per 30
  seconds. After a fill ends without a confirmation (declined, timed out, or
  its connection gone), no fill dialog opens for 10 seconds, whoever asks.
  A fill refused for that pause, or because another fill is waiting, spends
  neither `fill` ration (`limits::admit_fill`), so clicks during a
  confirmation do not use up the fills after it.
  The Fill button stays inert for 700 ms after a question appears, and the
  key prompt names the login and the site.
- **Fills are listed** under Settings > Browser extension: site, login and
  time of each fill that sent a password since the app started, the last
  20, in memory only. A program running as this user can click Fill itself,
  and Windows Hello face recognition can pass with nobody doing anything;
  the list is where such a fill shows up. A security key, or a Hello PIN or
  fingerprint, needs a person. A `show` within 3 seconds of the
  last one acted on, from any connection, is refused. Past any of these the
  answer is `busy`.
- **`show` brings the window forward** and does nothing else. The popup's
  "Open SilentSilo" button sends it when the silo is locked or there is no
  silo. The handler runs `commands::shell::show_main_window` (show,
  unminimise, focus) through `run_on_main_thread`, the same call the
  single-instance handler makes, and never sets always-on-top. No frontend
  code is involved: a locked silo already renders `UnlockView`, and the
  unlock is the usual one. The answer is `{ id, type }` and nothing about the
  app's state; nothing waits for the unlock, and no fill follows it.
- **The extension sees logins and nothing else.** `browser/logins.rs` is
  the only module in `browser/` that reaches the vault, and its one call is
  `list_passwords`. It keeps label, username and saved address of entries
  whose type is `login` and which have a password; files, folders, notes,
  one-time codes, attachments, cards and protected folders are never read,
  so no answer can name them. A test there holds the rest of `browser/` to
  that (it fails if `mod.rs` or `protocol.rs` mention the file API), and
  another puts a file in a silo and checks that searching for its exact name
  finds nothing and that no answer contains it.
- **Passwords stay out of listings, mostly.** `list_passwords` decrypts
  every entry, secrets included, on every `logins`, `search` and `fill`.
  The listing keeps the metadata and wipes the parsed rows and the JSON at
  once; the one password a fill sends is read again, by entry id, only after
  the confirmation and the key check passed. A listing that never decrypts
  the secrets needs a metadata-only query in core; that is a follow-up, not
  something desktop can do alone.
- **Matching** (`browser/protocol.rs`): only `https:` tabs, plus `http:` on
  `localhost` and loopback addresses; any other scheme gets an empty list.
  A login matches when its saved host and the tab's host are the same site:
  equal, or under the same registrable domain by the Public Suffix List,
  private suffixes included (`psl::domain_str`), so `accounts.google.com`
  takes a `google.com` login and `alice.github.io` never takes
  `bob.github.io`'s. IP addresses and `localhost` match only themselves.
  Exact host matches are listed first. No look-alikes, no guessing from the
  label. Ports must be equal: an address without one means
  its scheme's default (443, or 80 for `http://`), never any port, and an
  `http://` address also matches the same host over https on 443. On
  loopback, where each port is another program, the ports must be written
  the same (`localhost` matches only a tab without a port). The saved
  address is free text, so one without a scheme is read as `https://`, and
  an `android://` identity names no site. A `search` result carries `site`,
  where its login was saved for, so the popup can say so before a fill.
- **Refs** are random tokens mapped to entry ids, scoped to the focused silo
  and to `AppState::session_epoch`, which moves on every unlock, lock and
  focus change. A ref from before any of those is `unknown-ref`.
- **A fill is confirmed here, every time.** A silo with no security key and
  no Windows Hello enrolled is answered `no-authenticator` at once, since
  the check below could never pass; Settings says so beside the toggle. The
  request brings the window to the front, above other windows while it
  waits, and shows `BrowserFillDialog`: a fill request from the browser for
  the site, the login, and in words when the login was saved for another
  site (it came from `search`). It does not claim the extension sent it: the
  app cannot know that (below). Fill runs `commands::vault::verify_presence`,
  the same Windows Hello or security key check `fido_reverify` uses for a
  protected entry, whatever that entry's own setting; no grace period. Only
  once it passes is the password read and written to the pipe, in a buffer
  sized up front and wiped after the write. One fill waits at a time
  (`busy`), for 90 seconds (`cancelled`); a lock or focus change while it
  waits ends it. After a confirmed fill the window goes back to hidden or
  minimised when that is how the request found it, and on Windows the window
  that was in front when the request came in gets the focus back
  (`silentsilo_shell::foreground_window`, taken by its root owner so the
  popup, which closes when the app comes up, resolves to its browser
  window). A Mac gets the application that was in front back instead
  (activated by its process id). A window that was on screen stays open
  behind the browser.
  The app drops always-on-top itself, synchronously, first: Tauri's call
  lands later, and a browser brought forward under a window still on top
  stays hidden (a maximised SilentSilo covered it entirely). Windows grants
  the foreground only while the app holds it, which it gets back a moment
  after the Windows Hello prompt closes, so the handover is retried for up
  to 1.5 s; if it never takes, the app's window goes to the bottom instead.
  On macOS nothing is remembered yet. A silo that is unlocked but whose logins cannot
  be read is answered `read-failed`, never `locked`: an extension that
  predates the code shows its generic line for it.
- **A save is decided here too** (since 1.4.0). `save` carries the origin,
  the username and the password the extension read from the page on the
  person's click; the parser refuses an empty password and either value
  over 1024 characters. It spends the `logins` rations, not the fill ones,
  and is refused like a fill during the 10 second pause and while a fill or
  another save waits: one question at a time. `protocol::same_login` finds
  the login saved for this site with the same username (ignoring case and
  spaces), and `BrowserSaveDialog` offers to update it or to save a new one,
  named after the site; the person can change the name and the username.
  No key check: saving reveals nothing, and the dialog is the confirmation.
  The prompt carries the password to the window, because the window writes
  the entry through `savePasswordEntry`, the same path as an edit: an update
  keeps the old password in the history, and the activity log records the
  change. When the login is already there with this password, the dialog
  says so and offers only Close. The window then calls `browser_save_done`,
  and the extension hears `saved` or `updated`; Cancel, 120 seconds, or a
  lock or focus change is `cancelled`. The window goes back and the browser
  gets the focus as after a fill.
- **Installed as an externalBin**, merged in by `build-release-local.ps1`
  through `src-tauri/tauri.browser-host.json` rather than kept in
  `tauri.conf.json`: tauri-build requires an externalBin to exist on every
  compile of the app, CI's included. Tauri signs it with `signCommand` like
  the app, which is what the app's signer check compares. The NSIS hooks run
  `--write-manifest`, then `--registers chrome|edge|firefox` for each key:
  `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.silentsilo.desktop`
  and `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\...` point at the
  Chromium manifest, `HKCU\Software\Mozilla\NativeMessagingHosts\...` at the
  Firefox one. A key is written only when its browser's list has an id, and
  removed otherwise. Brave has no key of its own: on Windows it reads
  `SOFTWARE\Chromium\NativeMessagingHosts`, then Chrome's, HKCU before HKLM
  (upstream `launch_context_win.cc`, which brave-core does not override;
  both strings are in Brave's `chrome.dll`), so Chrome's key serves it.
  The uninstaller removes the three keys and both manifests. The installer
  never installs an extension. A plain `npm run tauri:build`, or a release
  made while the store lists are empty, has no host, and the hooks skip
  it.

### On Linux

The same host and the same frames over a Unix socket instead of a named
pipe (`browser_pipe`, `#[cfg(unix)]`). What changes, and why it holds:

- **The socket** is `$XDG_RUNTIME_DIR/silentsilo/browser.sock`, in a
  directory made `0700` and with the socket itself `0600`. The runtime
  directory is the user's own, on tmpfs, and no other user can enter it.
  Without `XDG_RUNTIME_DIR` there is no socket and Settings says so; there
  is no fallback to `/tmp`, which every user shares. A socket file already
  there is tried first: one that answers belongs to another running app,
  and the toggle fails rather than take it over; one that does not is left
  from a crash and is removed.
- **The app checks who connected** before reading a byte: `SO_PEERCRED`
  gives the peer's user and process. It must run as this user, and
  `/proc/<pid>/exe` must be the host the manifests name (same device and
  inode). So the host turns core dumps off (`RLIMIT_CORE`) but stays
  dumpable: a process that is not has an `exe` link its own user cannot
  read, and the app refused every host on Linux in 1.8.0 for it. The CI
  runs the host's Linux tests for that reason. There is no signature to
  read on Linux: what stands in for it is
  where the host lives. Installed from the `.deb`, it is
  `/usr/bin/silentsilo-browser-host`, beside the app and owned by root
  (Tauri installs an `externalBin` there; the release job builds it and runs
  `--check-release` first). From the AppImage, whose files exist only while
  it runs, the app copies its host to
  `~/.local/share/SilentSilo/browser-host/` when the toggle goes on, and
  checks against that copy (`install_host_copy`, `installed_host_path`).
- **The host checks the socket is the app's**: `SO_PEERCRED` on the server
  must be this user, and the socket is in this user's runtime directory,
  which nothing else can write. It does not check who started it: on Linux a
  browser may start it through a portal (Firefox as a snap) or a sandbox
  helper, so the parent proves nothing.
- **The manifests** are written per user when the toggle goes on and
  removed when it goes off, by the host itself (`--install-manifests`,
  `--remove-manifests`), so the lists of ids stay compiled in one place,
  for each browser whose configuration directory exists: `~/.config/google-chrome`
  (and `-beta`, `-unstable`), `~/.config/chromium`, `~/.config/microsoft-edge`
  (and `-beta`, `-dev`), `~/.config/BraveSoftware/Brave-Browser` (and
  `-Beta`, `-Nightly`) and `~/.config/vivaldi`, each under
  `NativeMessagingHosts` (as `com.silentsilo.desktop.json`, with
  `allowed_origins`), and `~/.mozilla/native-messaging-hosts` (with
  `allowed_extensions`), for any sign of Firefox: Firefox reads that place
  as a snap, through the WebExtensions portal, and from 147 on even with
  its profiles in `~/.config/mozilla` (reading the XDG place too is Mozilla
  bug 2005167), where a copy goes as well. LibreWolf reads
  `~/.librewolf/native-messaging-hosts`, which gets one when it exists. The
  portal is a patch Ubuntu carries, so Firefox as a flatpak elsewhere
  (Fedora, Silverblue) is not known to work. Nothing is written
  under `/etc`: the `.deb` and the AppImage behave the same, and turning the
  toggle off undoes everything it did. Chromium as a snap or a flatpak does
  not reach native hosts outside its sandbox and is not supported.

The checks are weaker than on Windows in one way: a program running as this
user can replace the AppImage's copy of the host, as it can replace the
AppImage itself. That is the same user the next section already rules out.

### On macOS

The Linux code, with three places that differ (run on a Mac since 1.5.0):

- **The socket** is `~/Library/Application Support/SilentSilo/browser.sock`
  (`unix_place::socket_dir`), the folder made `0700`. macOS has no runtime
  directory; this one is the user's own and keeps the same path from one
  start to the next, which the SSH agent's socket beside it needs. A path
  past 104 bytes (a very long user name) is refused rather than bound.
- **The host is always copied out** of the `.app`, to
  `~/Library/Application Support/SilentSilo/browser-host/`, at every start
  of the channel. An app can be dragged elsewhere, or run from a temporary
  read-only copy of itself (App Translocation) when opened where it was
  downloaded; a manifest naming the bundle would then name a path that is
  gone. The release build (`scripts/build-release-mac.sh`, on the Mac)
  builds the host for both architectures, joins them with `lipo` and runs
  `--check-release`; it is signed with the app and refused if missing.
  The app checks a client by its path (`proc_pidpath`) against that copy, so
  the check is as strong as the user's own folder, as with the AppImage. The
  code signature is not read yet.
- **The manifests** go under `~/Library/Application Support`:
  `Google/Chrome` (and `Chrome Beta`, `Chrome Dev`, `Chrome Canary`),
  `Chromium`, `Microsoft Edge` (and its `Beta`, `Dev`, `Canary`),
  `BraveSoftware/Brave-Browser` (and `-Beta`, `-Nightly`), `Vivaldi` and
  `Arc/User Data`, each in `NativeMessagingHosts`, for the ones whose
  folder exists, and `Mozilla/NativeMessagingHosts` when `Firefox` or
  `Mozilla` is there (`macos_manifest_places`). Safari is not served: it
  needs a Safari Web Extension built inside the app.

### What these checks do not stop

They make a forged request cost more than opening a pipe. They do not keep
out code already running as the same user, and nothing here should be read
as if they did.

- **Same-user code can still ask for fills.** It can start the signed host
  with a parent of its choosing (`PROC_THREAD_ATTRIBUTE_PARENT_PROCESS`),
  inject into the browser or into the host, or drive the host's stdin after
  starting it from a real browser. The app then sees a legitimate client.
  What stands between such a request and a password is the person: the
  dialog names the site and the login, says the request came from the
  browser rather than from the extension, and needs Windows Hello or the
  key. Someone who confirms a fill they did not start hands it over.
- **Labels and usernames can still be listed**, slowly, and only 40 of them
  per unlock through `search`. The rations bound how fast; they do not make
  the logins for a site a process names secret from it.
- **The install is per-user.** The app, the host and the manifest live in a
  folder this user can write, so a same-user process can replace or patch
  them. The signer check refuses a host that is not signed like the app; it
  cannot help once the app itself was replaced.
- **The checks are made on files, by path.** Signatures are read from the
  file at the process's image path, not from memory; revocation is not
  checked online.
- **Another user on the same machine** cannot open the pipe (the DACL), and
  cannot stand in for it without the host noticing (owner, server user and
  server image). One way round it is outside these checks: Firefox installed
  in a folder another user can write, such as one at the root of a second
  drive, where they can plant a library the browser loads. That Firefox is
  then theirs, signature or not, and so is everything typed into it. An
  administrator can do anything.

## Auto-type

Types a login's username, a Tab and its password (and Enter, if the person
wants it) into the window that was in front, for programs the browser
extension cannot reach: a desktop client, a VPN, a game launcher. Windows
and macOS. On Linux it can only ever work under X11 (Wayland gives no
program a way to type into another); that comes later and the app says so.

It is off until turned on under Settings > General. Turned on, the shell
registers a global shortcut, Ctrl+Alt+A (`silentsilo_shell::autotype`,
`RegisterHotKey` on a thread of its own). On a Mac it is Control-Option-A,
through Carbon's `RegisterEventHotKey` on the main thread, which needs no
permission (`mac_input.rs`). A shortcut another program holds is reported,
not taken.

A Mac also has to allow SilentSilo under Privacy & Security, Accessibility,
or every typed event is dropped without an error. Turning auto-type on
shows macOS's own prompt once; while access is missing, Settings says so
and opens that page. Access is checked again before each type.

The flow:

1. The shortcut captures the window in front (`foreground_window`, its root
   owner, only another process's), its title and its program's file name,
   and brings SilentSilo forward with `autotype-request`.
2. The window offers the open silo's logins ranked by how well their name
   and site match the window title and program (`lib/autoType.ts`), with a
   search. Nothing is picked for the person: a title is whatever the
   program chose to show, so a good match is a suggestion, not a proof.
3. Type runs the same presence check as a browser fill (Windows Hello or a
   security key, `Presence::AutoType`), naming the login and the program. A
   silo with no key cannot confirm, and auto-type refuses there as the
   browser fill does. The browser has an origin to check; here the person
   reading the program's name is the only check, so the dialog shows it.
4. The event is recorded (`APP_FILLED`, with the program) before anything is
   typed, as every secret that leaves the silo is.
5. Focus goes back to the captured window (`take_back_from`), and nothing is
   typed until that same window, in the same process, is in front again;
   after 1.5 seconds without it the type is dropped and said so. A window
   that runs as administrator is refused before typing: Windows silently
   discards input to a process above ours, and typing into nothing would
   look like success. A Mac remembers the application (its process id) and
   which of its windows was in front (its window number, the first ordinary
   window of that process in the window server's on-screen list), and
   activates the application; its window title is read through
   Accessibility, so it is empty until access is given. Secure keyboard
   entry in another program (Terminal's option) makes macOS drop typed
   events, so it is refused with that reason.
6. The shell waits for the shortcut's own keys to be released, then sends
   the text with `SendInput` and `KEYEVENTF_UNICODE`, one character at a
   time, so the keyboard layout does not matter; Tab and Enter go as keys.
   Before every key the window is checked again
   (`silentsilo_shell::autotype::type_into`): one that left the front stops
   the typing there (`err.autotype_focus_lost`) rather than hand the rest of
   a password to whatever came up. A Mac posts key events that carry the
   character (`CGEventKeyboardSetUnicodeString`), with the modifier flags
   cleared, to the target's process (`CGEventPostToPid`). The password is
   held in a `Zeroizing` buffer and dropped after typing.

The login is named in the prompt and the log as the silo has it, read by
id in Rust; the window sends only the entry's id.

Not in 1.5: rules stored on an entry (a window title to match, a custom
sequence). They would be a field in the password entry JSON, which is a
persisted format; the computed match needs none. Nothing about a target
window is stored either.

## SSH agent

The SSH keys kept in a silo sign for `ssh`, `git` and VS Code without the
private key leaving the app, as 1Password's and Bitwarden's agents do.
Researched on 6 October 2026 against 1Password's documentation, the source
of Bitwarden's agent (v2, its own protocol code over `ssh-key`), KeeAgent,
KeePassXC, RFC 9987 and OpenSSH's `PROTOCOL.agent`.

- **Off by default**, a toggle under Settings like the browser extension.
  Nothing listens until it is on.
- **Where it listens.** On Windows, `\.\pipe\openssh-ssh-agent`, the pipe
  Windows' own `ssh.exe` uses, created as the first instance with a DACL for
  this user's SID only (Bitwarden takes tokio's defaults). When Windows'
  OpenSSH Authentication Agent service holds the name, the pipe cannot be
  created: Settings says so and shows how to stop and disable the service,
  which needs an administrator; the app never does it itself. The name is
  one for every user of the machine, so a free instance is created as soon
  as one connects: with none, the name would lapse when the last connection
  closed and another user could take it. A name this user may not open is
  reported as another user's (`BindError::OtherUser`), and a server that
  stops sets the problem Settings shows. Git for
  Windows' bundled ssh does not use the pipe; Settings gives the
  `core.sshCommand` line that points Git at Windows' `ssh.exe`, as
  1Password does. On Linux, `$XDG_RUNTIME_DIR/silentsilo/ssh-agent.sock`,
  on macOS `~/Library/Application Support/SilentSilo/ssh-agent.sock`, in
  the 0700 directory the browser socket uses, and Settings shows the
  `SSH_AUTH_SOCK` export and the `IdentityAgent` line for `~/.ssh/config`,
  quoted when the path has a space. The client is named from
  `/proc/<pid>/exe` on Linux and `proc_pidpath` on macOS.
  The app writes neither file. No Pageant and no Cygwin sockets: neither
  competitor serves them, and KeeAgent's own documentation says its Cygwin
  socket has no authentication.
- **Which keys.** Only SSH-key entries of the focused silo with "Use with
  the SSH agent" turned on, the same silo the window and the extension
  see. Offering every key runs into the server's `MaxAuthTries` after a few
  (1Password needs an `agent.toml` for this). The setting is a new optional
  field in the entry, `ssh_agent: true`; an older client keeps it when it
  saves the entry, as it keeps `fields` and `history`: desktop and Android
  edit a copy of the whole entry (FORMATS.md).
- **Key types.** Ed25519, RSA with `rsa-sha2-256` and `rsa-sha2-512`
  (SHA-1 `ssh-rsa` signatures are refused, before any dialog), ECDSA P-256
  and P-384. Security-key (`sk-`) keys, DSA and ECDSA P-521 are refused when
  the agent is turned on for the entry, and never offered. The key
  is read from the entry in OpenSSH's format, or as an RSA key in PKCS#1 or
  PKCS#8 PEM; `ssh-keygen -p -f <file>` turns any other into OpenSSH's, and
  the editor says so. The editor's "Use with the SSH agent" checks the key
  (`ssh_key_check`) before it turns on. A key with a
  passphrase is asked for it once, when the agent is turned on for that
  entry, and stored without it, the old version kept in the history: the
  silo is its protection, and the agent cannot ask for a passphrase in the
  middle of a connection.
- **Every signature is confirmed here**, in a dialog like the browser
  fill's: the key, the program that asked (its executable path and its
  parent, from `GetNamedPipeClientProcessId` or `SO_PEERCRED`; shown, never
  trusted), the server's host key fingerprint when the client bound the
  session, and "Sign a git commit" when the data is an SSHSIG for git. The
  dialog can allow that key for as long as the silo stays unlocked, as
  1Password does by default and Bitwarden's "remember until lock": for one
  server's host key, or for git signatures, and for the program that asked,
  by its path. Another program asking for the same key and server is asked
  about; a client whose path cannot be read is never offered to remember.
  A request whose client did not
  name the server is asked every time, since allowing it would let any
  program sign with that key for any server. A lock (the idle timeout
  included), a focus change or turning the agent off forgets every
  allowance. An entry with
  "Ask for my security key or Windows Hello before showing this entry"
  also runs the Windows Hello or security key
  check, as a fill does.
- **Forwarding.** The agent verifies `session-bind@openssh.com` (the host
  key's signature over the session id; a host certificate's by the key it
  certifies, which is the fingerprint shown and remembered) and on a
  forwarded connection lists no keys and signs nothing: a server you
  connected to could otherwise sign as you elsewhere. A connection binds to
  16 servers at most, as OpenSSH's agent allows. This needs a client that
  binds its sessions, OpenSSH 8.9 or later: an older one (the `ssh.exe` of
  Windows 10, for one) looks local. Its logins are asked every time, since
  the server is unknown, but a Git allowance holds for it too, forwarded or
  not, because a Git signature names no server to tell them apart.
- **Locked or no silo.** The agent lists nothing and signs nothing. A
  request while locked brings the window to its unlock screen and waits up
  to 60 seconds; after an unlock it answers, otherwise it answers with no
  keys. When nobody unlocked it, later requests do not bring the window up
  again for 10 minutes: an editor that fetches in the background would
  otherwise raise it every time. Nothing of a key stays in memory while the silo is locked: the key
  is read from the entry for each signature and wiped after it.
- **What it refuses.** Adding or removing keys, locking the agent,
  smartcard and PKCS#11 requests, constraints it does not know (RFC 9987
  says to refuse), and any other extension. A frame over 256 KB closes the
  connection. Requests are rationed per connection as the browser's are,
  and across all connections together, so a new connection is no new
  ration.
- **The activity log** records each signature: the key, the program and
  the host when known.
- **Built on** `ssh-key` (already in the tree, MIT/Apache-2.0) for keys and
  signatures, with the agent's few messages written here (`ssh_agent/proto.rs`)
  rather than through `ssh-agent-lib`, which pins another `ssh-key` major
  version. `silentsilo_shell::ssh_agent_channel` listens and names the
  client; `ssh_agent/keys.rs` is the one module that reads the vault, through
  `list_passwords` like the browser's `logins.rs`; `ssh_agent/mod.rs` holds
  the dialog (`SshSignDialog`), the allowances and the rations (30 requests
  per connection and 60 for all of them, one back every half second; after
  a declined signature no dialog for 5 seconds). The window raising and handing back is
  `front.rs`, shared with the browser's questions.

## Screen capture

The window is created with `contentProtected` (tauri.conf.json): on Windows
`SetWindowDisplayAffinity` with `WDA_EXCLUDEFROMCAPTURE`, which screenshots,
recordings, screen sharing and Windows Recall honour; on a Mac the window's
sharing type is none. Settings > General turns it off for someone who needs
to show the app in a call (`screen_capture_set`, kept in
`screen-capture.json`, applied at start by `screen_capture::start`). Linux
has no such thing and Settings says so.

## Health

What Health finds is computed in the window from the entries it holds; a
protected entry held without its secrets is left out of the checks that
read them. Findings set aside with Ignore are kept in this computer's web
storage as SHA-256 digests under a key the silo gives (`health_ignore_key`,
derived from its content key with BLAKE3), so the stored list names no
entry: not which share a password, not which are weak. What an earlier
version stored in clear is dropped.

## Updates

**The app never installs an update.** Once a day at most (`updateSchedule.ts`)
it asks which version is the latest, and when that is newer than its own it
shows a card on the screens before a silo opens, a toast once per version,
and a line under Settings, Updates and about. **Get latest version** opens
`https://silentsilo.com/download/` in the browser; the user downloads the
installer and runs it over the installed copy. **Postpone 1 week** hides that
version for seven days; a newer version shows at once, and Check for updates
ignores the postponement.

This is a security decision, and it replaced the Tauri updater after 1.5.2:

- **No one path reaches every install.** With the updater, one minisign key
  on one release machine plus the update endpoint put code on every running
  copy within a day. Stolen, on a compromised machine, or under coercion,
  that is the shortest route to everyone's silos. Now every install is the
  user's own act, in the browser, from the project's download page.
- **Time to look.** A release is public on GitHub, with its source, SBOM and
  provenance, before people install it at their own pace. A bad one no
  longer lands everywhere on the same day.
- **Less privileged code.** Gone with the updater: downloading, unpacking
  archives (`zip` 4 and its advisories), replacing the running binary, and
  `pkexec` for a `.deb`. The check reads one version string.
- **The answer cannot send anyone anywhere.** It is `{"version":"x.y.z"}`;
  the card's text and the download page are fixed in the app. A forged
  answer can announce a version that does not exist, nothing more.
- **It says nothing about this install.** No version, platform or
  identifier goes with the request.

What it costs, stated so nobody rediscovers it as a bug: fixes reach people
more slowly, since an ignored card leaves a copy on an old version; and the
installer people download is checked by Authenticode on Windows and
notarisation on macOS, not by our own key, and on Linux by nothing but
HTTPS. A compromised website could now mislead existing users as well as
new ones.

**Where the answer comes from.** `update_check.rs` reads
`https://silentsilo.com/latest.json`, and, when that gives no usable
answer (no connection, an error status, not a version),
`raw.githubusercontent.com/silentsilo/website/main/public/latest.json`.
The website's build refuses to run when `public/latest.json` and
`LATEST_VERSION` in `app/links.ts` disagree, so the file cannot announce a
version the download page does not offer. Fields other than `version` are
ignored, so the file can grow. A prerelease never goes in it.

**Copies before this change.** 1.0.0 to 1.5.2 ask
`releases.silentsilo.com` through the Tauri updater and trust the minisign
key in `tauri.conf.json`. The first release with this change was published
to them that way, signed as before, and the endpoint stays frozen on it:
a copy started years later is still offered that release, installs it,
and then hears about the current one. Nothing new is ever written to that
endpoint. From 1.9.0 the release scripts make no updater signatures and no
`latest.json`, and `plugins.updater` is gone from `tauri.conf.json`; the
key (in core's `SIGNING-PUBKEY.txt`) stays offline in case the bridge
ever needs a successor. Each release carries `SHA256SUMS` and its
minisign signature with the checksums key (`SECURITY.md`).

**Installing over a running copy (Windows).** Tauri's installer, run by
hand over an older version, offers "Uninstall before installing", and both
the installer and the uninstaller end a running app outright, without a
lock. The updater used to skip that page. So:

- `src-tauri/nsis/installer.nsi` is Tauri's template with one change: an
  upgrade skips that page and installs over the copy it finds, as `/UPDATE`
  does, so the old uninstaller and its "Delete the application data" box
  never run. The page stays for a reinstall of the same version and for a
  downgrade. A CLI upgrade needs a fresh copy (`nsisTemplate.test.ts`).
- The pre-install and pre-uninstall hooks ask a running copy to lock every
  silo and quit (`--lock-and-quit`, `ShellAction::Quit`, forwarded by the
  single-instance plugin), and wait up to 30 seconds before the forced
  close. The pre-install hook asks only versions after 1.5.2, which know
  the flag; started with no copy running, the flag exits at once.

The Windows installer refuses to go over a newer version
(`bundle.windows.allowDowngrades: false`, from 1.5.1): a build older than
the silo's data could misread what a newer one wrote, so going back means
uninstalling first, which keeps the silos.

The addresses every installed copy relies on are pinned by
`src/lib/updaterIdentity.test.ts`: the two `latest.json` addresses, the
download page, the old endpoint and key, the bundle identifier (it names the
data folder and the keyring service) and the product name. Changing any of
them strands installed copies, so that test changes only with a transition
plan.

## Looks wrong, is deliberate

Read this before "fixing" any of it. The gotchas that live in the domain
crates are in core's map.

- **The desktop app is free and stays that way; wording is accountability,
  never warranty.** Every copy change goes through that filter.
- **Site icons go through Rust (`favicon::favicon_fetch`), not an `<img>`
  pointed at the site.** The WebView keeps what it loads in a cache on disk,
  unencrypted, which made it a list of the sites the silo has logins for.
  The backend resolves the name, refuses local and private addresses, pins
  the connection to the address it checked, and hands back a `data:` URL
  held in memory (`hooks/useFavicons`). The CSP's `img-src` is `'self'
  data:` for the same reason.
- **A KeePass import encrypts attachments before anyone has said yes.**
  `passwords_read_kdbx` (`commands/kdbx.rs`) reads the database and puts
  each attached file straight into the silo as a blob, so the bytes never
  cross to the window or touch the disk in clear. The entries then wait for
  the filing question like any import, and a cancel, an empty entry or a
  duplicate deletes the blobs it made (`PasswordsPanel`, `dropBlobs`). What
  an entry becomes is decided in `lib/kdbx.ts`, with the CSV importers'
  rules. The export decrypts each attachment through the scratch directory
  and removes it as soon as it is read. Bitwarden's ".zip (With
  Attachments)" goes the same way: `passwords_read_bitwarden_zip`
  (`commands/bitwarden_zip.rs`) hands over `data.json` as text and encrypts
  each file under `attachments/<item name>/` as it reads it, counting the
  bytes it unpacks rather than trusting the zip. The folder is the item's
  name with the characters Windows forbids replaced, and a second item of
  the same name gets `_1` in an order the JSON does not give, so
  `attachZipFiles` (`lib/bitwardenJson.ts`) puts a file on an item only when
  exactly one item could have made its folder. The rest go on one note,
  "Files from Bitwarden", named by folder, never onto a guess.
- **An entry's history is written in `savePasswordEntry`, not by the
  editor.** Every save from the window passes there, a star or a restore as
  much as an edit, and `withHistory` (`lib/entryHistory.ts`) decides from the
  stored version whether anything the entry says changed. It reads that
  version from a ref, because the state update in the same function has not
  run when the entry is sent. A version never holds attachments: core counts
  blobs only from the entry itself, so one referenced from history alone
  would be swept.
- **Every door into a silo provisions through core, not through this app.**
  The key join, the recovery-code join and `vault_repair_from_storage` all
  end in `commands::sync::provision_joined_silo`, a call to core's
  `flows::recovery_join_provision`. The app keeps its own part either side
  (the ceremony, the registry entry, the keyring, the progress events) and
  hands the rest over. The reason is the key envelopes in storage: nothing
  signs the `policy` one claims, so an `org` planted by anyone who can write
  to the bucket would refuse key rotation and a new recovery code on the
  joined device for good, asking each time for a ceremony with a key that
  does not exist. Core keeps that claim only on the key that proved itself
  in this join, clears it everywhere else, and drops revoked keys and any a
  sealed marker names. All three also stop with `err.join_retired_key`
  when the credential opens a key a rotation retired, and go on only when
  called again with `allow_retired`: the join screen and the repair dialog
  ask first. Three copies of that rule would be three things to
  get wrong; `join_tests` in `commands/sync.rs` plants an `org` envelope and
  holds both doors to it.
- **A failed join leaves nothing behind.** Once the folder is registered, a
  join that fails is undone (`silo::JoinCleanup`): the registry entry, the
  secrets it wrote, the machine-local state and the silo's own files go, so
  trying again is not refused over a half-made silo. Both joins refuse a
  folder that is not empty, as creating does, so the undo never meets a
  file it did not write. The repair refuses, before it deletes anything,
  when the local copy still opens with the key the code produced.
- **The protected folders list refuses while the silo is locked.** The list
  and its import ledger are sealed under the content KEK, so there is nothing
  to read without an open session: `protected_folders_list`,
  `protected_folders_remove` and the scan all take the KEK from the session
  map and say "Unlock the silo first." otherwise. An empty list would tell
  someone they protect nothing, and a ledger that reads as empty imports every
  protected file a second time.
- **`additionalBrowserArgs` repeats flags nobody wrote here.** Setting it
  replaces wry's own default (`--disable-features=msWebOOUI,msPdfOOUI,
  msSmartScreenProtection`) rather than adding to it, so those three are
  copied in alongside `--disable-crash-reporter` and `--disable-breakpad`.
  Drop them and WebView2 gets back its out-of-process UI and SmartScreen.
  The crash flags are there because the whole decrypted password store is in
  the renderer while a silo is open, and a WebView2 crash dump is that
  memory on disk, then on its way to Microsoft. Edge's autofill and password
  autosave are turned off next to them, in `lib.rs`, over
  `ICoreWebView2Settings4`.

## Changing things

The checklist, in order:

1. **Does it touch anything in core?** Then it is a change in the other
   repository, released as a tag, and this one moves its pin afterwards.
   Nothing about a persisted format can be changed from here.
2. **Does it change a command, a parameter name, an event or an error
   string?** All four are contracts with the frontend. Command and parameter
   names are matched by string and fail silently when renamed; event payload
   shapes are read by field; `src/lib/errors.ts` matches on substrings of
   Rust error messages. Change the frontend in the same commit.
3. **Does it change the session or lock lifecycle?** State the invariant it
   preserves: a lock leaves nothing decrypted behind (only the ciphered copy
   and its sealed key), the snapshot is written before the session is dropped, and every open silo is flushed on
   exit, not just the focused one.
4. **Run the whole CI sequence locally, from the workspace root**, in the
   order `.github/workflows/ci.yml` runs it, with `--locked` on every cargo
   command. `--locked` is what catches a `Cargo.lock` left patched at a local
   core checkout.
5. **Does it change a flow the tests cannot reach?** The security key, the
   Explorer verbs, the tray, autostart and the browser extension's pipe and
   host registration have no automated coverage. Say in
   the commit message what you exercised by hand.
6. **Update this page in the same commit** when behavior it describes moves.
