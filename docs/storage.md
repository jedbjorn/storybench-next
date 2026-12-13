# Your workspace on disk

Choose an ordinary local directory. Separate roots keep work and personal profiles,
files and retention settings independent. Use a filesystem with SQLite locking and
hard links, such as ext4 or Btrfs on Arch. Close all Storybench processes before
copying or moving a workspace. Back up the entire root including hidden files.

A fresh production looks like this.

~~~text
Creative/
  .storybench/
    settings.json             Global style and retention settings, once saved
    lock.db                   SQLite mutex for the app and MCP processes
  Product tour/
    .storybench.json          Story, profile overrides, review notes, file IDs, revisions
    Source/                   Original media
    Assets/                   Reusable graphics, references, scripts and notes
    Drafts/Video/             Review cuts
    Drafts/Slides/            Deck PDFs or slide images
    Release/Video/            Approved outputs, captions, copy
    Release/Slides/           Approved decks and handouts
    Work/                     Explicitly disposable processing outputs
~~~

Media stays in its original format. You can open, upload or send files straight
from your file manager with Storybench closed. Removing the application leaves
this directory alone. The readable JSON manifests are authoritative. History
records changes and their authors, not full backups of previous revisions.
Store and MCP write manifests by atomic replacement under a shared lock.

## Adding material

Drop files into the production directory on disk or upload via the app. A refresh
discovers local files and folders recursively. Other visible folders count as
assets. Storybench skips symlinks, hidden paths and nonportable paths containing
Windows-reserved punctuation or control characters. Keep private material outside the
production. Use a trusted local root with trusted agents. The workspace is not a
sandbox against programs already running as your user.

An upload never overwrites an earlier version. Duplicate names get a number.
Use a fresh filename for each new draft. Editing in place keeps the file ID and
its previous feedback, so annotations may describe an older frame. Moving or
renaming a file directly on disk counts as removal and discovery. Beat attachments
to removed files are dropped and existing notes retain the previous ID.
Renaming the entire production folder preserves the production ID. Keep one
copy of a production per workspace.

## Cleanup

Automatic cleanup starts **off**. If enabled, the web server sweeps on startup
and hourly while running. Deletion is permanent. Use manual preview first.
Choose 0–3650 days for each category. Zero days allows immediate cleanup.
Pin anything you need to keep.

- **Work** defaults to seven days after upload or explicit agent registration.
- **Drafts** default to 30 days after another managed standalone draft arrives
  in that mode. Direct children of Drafts/Video ending in MP4, MOV, WebM, MKV or
  M4V form a single sequence. Direct PDF files in Drafts/Slides form another.
  Only nonempty files count. Each sequence keeps its latest registered draft.
  If you develop multiple alternatives, pin each one you want to retain.
- Source, assets, release files, slide image sequences, pins, files attached
  to story beats and files with unresolved comments never expire.
- Files discovered on disk are unmanaged until explicitly registered. A changed
  file identity, size, timestamps or link count cancels management. The eligibility
  check uses filesystem metadata and does not hash large video payloads.
- Cleanup rechecks the plan at confirmation. It unlinks individual eligible
  regular files with one link, never directories. A preview is an estimate based
  on file sizes. The filesystem may retain blocks in snapshots.
- Keep backups. Do not edit the manifest, replace files or move directories
  during a sweep. A system interruption may leave some eligible files removed
  and others pending. Refresh to reconcile disk state before trying again.

## Video pipeline intermediates

By default, files from the video pipeline remain ordinary, unmanaged assets.
After the release has been accepted and its source and edit instructions are safe,
the agent can call register_artifact for each completed temporary file you want
Storybench to manage. No additional copy is created.

The accepted path is exactly
`Pipeline/Video/<project>/content/YYYY-MM-<slug>/work/<filename>`.
The filename must be one of the following.

- `audio.wav` or `short.wav`
- `cut.mp4`, `source-joined.mp4` or `source-masked.mp4`
- `sheet.jpg`, `sheet-cut.jpg`, `sheet-short.jpg` or `still-<number>.jpg`

Each registered file gets the **Work** retention period and the same protections
as any other temporary file. Only opt in after you are done using it. In
particular, keep the masked recording throughout all editing and review.
A missing masked copy must be regenerated before revising a privacy-sensitive
cut. Never substitute unredacted footage. The store checks file location, type
and identity. It cannot verify that the agent has retained the source or that
the project can actually be rebuilt.

No nested directory, transcript, JSON, edit script or release output qualifies
for this registration. Plugin cleanup tools operate separately and cannot see
Storybench pins. Avoid running them on a managed workspace.
