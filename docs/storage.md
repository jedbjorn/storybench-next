# Your workspace on disk

Choose an ordinary local directory. Separate roots keep work and personal profiles,
files and retention settings independent. Use a filesystem with SQLite locking and
hard links, such as ext4 or Btrfs on Arch. Close all Storybench processes before
copying or moving a workspace. Back up the entire root including hidden files.
Storybench 4.0.0 keeps the project and production files on disk. Move a library
between installations manually. [Moving a library](4.0.md#move-a-library) · [Chat history and client settings](agents.md#sessions-and-permissions)

A project can start empty. Each production you add gets its own folder beside
the project folder. Here a single project contains a video and a slide deck.

~~~text
Creative/
  .storybench/
    settings.json             Global style and retention settings, once saved
    lock.db                   SQLite mutex for the app and MCP processes
    index.sqlite              Rebuildable project and production summaries and file search
    changes.sqlite            Library-wide changes used for automatic page updates
    cleanup.key               Local key created on first scheduled cleanup
  Field guide/
    .storybench.json          Project name, production IDs, shared style and references
    PROJECT.md                Optional project brief
    .storybench-postures/     Shared decisions, preferences and production exceptions
    Source/                   Shared source material
    Assets/                   Shared assets and uploaded project references
  Field guide - Tour/
    .storybench.json          Story, local style, review notes, file IDs and revisions
    Source/                   Original media
    Assets/                   Reusable graphics, references, scripts and notes
    Drafts/Video/             Review cuts
    Release/Video/            One folder per video package, or standalone outputs
    Work/                     Processing files and reusable video evidence
  Field guide - Keynote/
    .storybench.json          The slide deck’s own Story, files, notes and revisions
    Source/
    Assets/
    Drafts/Slides/            Named live deck folders, PDFs or slide images
    Release/Slides/           Approved decks and handouts
    Work/
~~~

## Project and production folders

The project manifest lists its productions. Each production manifest points
back to the project by ID. Renaming either in the app leaves its folder path
intact. Keep all these folders together when backing up or moving your work.
If the project folder goes missing, restore it in the same library to reconnect
the brief, shared style and [creative decisions](creative-decisions.md).

**Project brief** reads and saves `PROJECT.md` at the top of the project folder.
You can edit this file in a text editor. Use up to 16,000 characters of plain
text or Markdown. Storybench checks for outside changes before saving and
includes this text in requests to the agent across the project. Keep credentials
and sensitive material out of this file.

Each production has a fixed format and a separate Story, production notes, chat, reviews
and releases. A video and a deck can share a name. Choose a unique name within
each format, including archived productions. **Archive production** moves it
out of the active list and leaves its folder in place. Use **Restore** under
**Archived productions** in the project overview to bring it back. Existing
cleanup settings and scheduled cleanups still apply.

**Duplicate production** keeps the format. **Create companion** starts in the
other format. Both use the source template and copy the production notes and
beats, including speaker notes and visual ideas. Duplicating a video copies
both long-video beats and shorts beats. A companion deck uses the long-video
beats. Storybench copies each attached
asset or source file once, gives it a new file ID and updates the new beats to
use that copy. Allow enough disk space for recordings. The new production keeps
a link to its source and a copy of local privacy requirements. Other local style
overrides, unattached files, references, drafts, work files, releases, feedback
and chat stay with the original. Template deliverables only apply when the
template and production formats match.

Both videos and decks store proposed Story options as Markdown under
`Arcs/<round-id>/` in the production folder. The hidden
`.storybench-video/` directory holds the index for those options. Video
tools also use that directory for edit timelines, briefs and caches, and
`Work/Video/` for transcripts, render manifests and proof frames. Preserve
these files with the sources and drafts to continue editing. Only designated,
registered temporary work is subject to automatic cleanup.
[Story options](arc-proposals.md) · [Editing](iteration.md)

Media stays in its original format. You can open, upload or send files straight
from your file manager with Storybench closed. Removing the application leaves
this directory alone. The readable JSON manifests are authoritative. History
records changes and their authors. Keep separate backups of previous revisions.
The Rust desktop server and stdio MCP service write manifests by atomic
replacement under the same library lock.

## Library search

The local API loads summaries for Home. Opening a production loads full
details for that production and its project. Search includes file paths,
titles, tags, descriptions and open feedback on active drafts. It returns
up to 30 file matches. Narrow your query to find a particular file. Home
shows 24 project cards at a time.

The first visit checks the production folders and builds a local SQLite
index. Subsequent visits check manifest versions and filesystem events.
Storybench periodically checks folders again to catch missed events. Search
text, including feedback, can remain in the database on disk. Treat the
index as private. You can close all Storybench processes and remove
`index.sqlite` to rebuild it. If the index is unavailable, the app can scan
the manifests directly. Media access, writes and deletion always use the
production records and filesystem checks.

## Automatic page updates

Storybench uses one changes feed per library to keep open pages current.
When you, an agent or another program changes a file, Storybench updates the
open page if its content is affected. For example, a new review draft appears
in **Review** while you keep your place. If you have an edit in progress,
the update waits until you finish or cancel it. A background tab catches up
when you return to it, and an interrupted connection catches up when it recovers.

## Adding material

Use **Shared assets** to add files to the project. Copy a shared file into a
production before attaching it to a beat. The production gets its own copy
in `Assets/` or `Source/`. Later changes to either file stay local to that copy.

Drop files into a project or production directory on disk or upload via the app.
Storybench discovers local files and folders automatically. A draft or release
placed in the wrong format folder appears in Assets. Other visible folders
also count as assets. Storybench skips symlinks, hidden paths and nonportable
paths containing Windows-reserved punctuation or control characters. Keep
private material outside the workspace. Use a trusted local root with trusted
agents. Programs running as your user may have access to the entire workspace.

An upload never overwrites an earlier version. Duplicate names get a number.
Use a fresh filename for each new draft. Editing in place keeps the file ID and
its previous feedback, so annotations may describe an older frame. Moving or
renaming a file directly on disk counts as removal and discovery. Beat attachments
to removed files are dropped and existing notes retain the previous ID.
Renaming the entire production folder preserves the production ID. Keep one
copy of a production per workspace.

### Import from disk

In **Assets** or **Shared assets**, leave the optional folder blank for
`Source/` or enter a subfolder such as `recordings/day 1`. Choose **Import
from disk…**. Selecting files in the desktop dialog starts the transfer
immediately. Cancel the dialog to leave them in place. **Add files**
copies files through the browser and leaves the originals where they are.

An agent starts the same transfer as soon as it calls `import_source` with
absolute file or folder paths and an optional destination inside `Source/`.
The call works through an external MCP client with the desktop app closed.
The result reports what was transferred or skipped and any originals that
were kept. Repeating a file in the same selection imports it once.

Storybench stages each file in the hidden `.storybench/import/` folder,
lists it in the production and only then removes it from its previous
location. On the same drive Storybench uses hard links when possible.
When it needs to copy, Storybench checks each file’s size and SHA-256 and
flushes the copy to disk before deleting the original. If the batch fails
before it is registered, Storybench rolls back its new files and keeps the
originals. A later import can clear staging left by an interrupted transfer
after six hours. When a destination name already exists, the new file gets
a number and the earlier file stays in place.

A chosen folder keeps its name and layout. Storybench never removes the folder
you chose or folders that were already empty. It only removes subfolders that
the import emptied. Hidden files, links and other entries a folder can't
contribute stay where they are and are listed as skipped. Storybench refuses
files inside the workspace, hidden paths, your whole home folder, links and
files with other hard links. On macOS and Linux it also refuses files owned by
another user and folders that other accounts can write to without the sticky
bit, anywhere above the file. A folder writable by your own private group is
fine. Windows has no equivalent ownership check.

If an original can't be deleted, for example on a read-only card, Storybench
keeps both copies and reports that it kept the original. The native dialog
reports a file name containing a line break as separate paths, and a dialog
that fails to open can look like Cancel.

## Interactive HTML

Use **Add files** for a self-contained `.html` or `.htm` file. For a page that
loads other files, choose **Add HTML folder** in Assets or Shared assets.
Storybench copies visible files and preserves their relative paths. The picker
accepts up to 2,000 files and a 128 MiB request including upload overhead.
For larger sites, copy the folder into `Assets/` on disk. The folder appears automatically in the app.

Give each site a separate folder. For example, `Assets/Map/index.html` can
load `./theme.css`, `./js/map.mjs` and `./data/places.json`. A page in a
subfolder of `Assets/` or `Source/` can read indexed files beside and below
it, including other pages. Keep private files out of that folder. Pages
directly under `Assets/` or `Source/` run as standalone files. Live slide
drafts in `Drafts/Slides/` keep their existing Review workflow.

**Preview** and **Open in browser** run scripts on a separate local server
while Storybench is open. Use trusted pages and relative links. The sandbox
blocks remote dependencies, form submission and persistent browser storage.
Bundle libraries locally. Reopen a page after adding new files on disk.
**Show folder** and **Copy file path** refer to the entry file on disk.

**Use in production** copies the HTML page's folder and all indexed files
inside it. A companion production also keeps the folder together when the
page is attached to a beat. Consumed-video cleanup skips those folders.

## Review and release

Retire hides a review without moving or deleting its media. Its notes become
read-only and stop appearing in agent prompts. Restore makes it active again.
Only an explicit replacement links versions. Independent Shorts can be active
alongside the full video.

Copying a video from Review or uploading one directly in Release creates a new
folder under `Release/Video`. It includes
the video, `titles.txt` with the selected title first, `description.txt`, and
copies of attached thumbnail images and captions. The production manifest tracks
the selected thumbnail, Canva design link, status, date and optional publication URL.
Images added with **Browse files** go into Assets first. Saving a thumbnail
copies the image into the video folder. Replacing it keeps the previous file
on disk and leaves it out of the next ZIP. Releases keep their own copies even
when several releases use the same asset. Drafts created in 2.1.0 can still
carry existing publishing details into Release. Edit copy in Storybench.
If you edit a text file outside Storybench, move that copy aside before updating
the corresponding text in the app. Consumed releases stay on disk.

## Project storage

Open the project overview and choose **Project storage**. Use **View by folder**
to see which productions account for the most data. The totals include archived
and retired productions, shared sources, hidden video pipeline work and other
files such as manifests. These are logical file sizes. Compression, shared
blocks and snapshots can all affect actual disk usage.

Choose **Find duplicates** to compare same-size files using SHA-256 across
Source, Assets, Drafts, Release, Work and `.pipeline`. The scan skips empty files,
links and retired productions. Archived productions are included.

On Linux with Btrfs, check the groups you want and choose **Deduplicate selected**.
Storybench calls the filesystem directly to verify matching bytes and
shares their storage. Each copy keeps its path and file ID. Editing or removing
one copy leaves the others intact. Files that changed since the scan are
skipped. A subsequent scan will still find identical files even when their
blocks are already shared. Other systems support read-only duplicate review.

### Review pipeline cleanup

Choose **Project storage → Review pipeline cleanup**. Start with the files
unchecked. Review the paths, sizes and the files each item keeps. **Delete
selected files** permanently removes the selection immediately. Finish
editing, privacy checks and exports first. Generating scans or rendering
again can take time. The review covers four kinds of files.

- **Screen text scans** are generated OCR data in a dated episode’s hidden
  `.pipeline/Video` privacy work folder. Storybench checks the scan header
  and looks for a unique matching recording under Source or the matching
  masked video beside the masked scan folder. Newer or missing inputs are
  grounds to skip a scan. Keep any scans needed as evidence. Equivalent
  names and timestamps cannot prove that a recording is identical.
- **Render segments** in `.storybench-video/render-parts` must match their
  recorded size and SHA-256. Cleanup removes a segment and its cache metadata
  together. The next render can rebuild them from its inputs.
- **Episode work files** are media and screen text scans under an episode’s
  `work/` folders once its cut is approved. A render at the top of the episode
  folder must be byte-identical to a video release that is not retired. Files
  changed after that release, transcripts, edit specs, privacy folders and
  masked copies stay.
- **Original recordings** become replaceable once the masked copy is the
  master. `mask.py` writes `source-masked.mp4.json` after it checks that the
  copy holds the full duration and every audio track. The recording must
  match that record by name and size, be unique in Source and be older than
  `privacy/work/<recording>/source-masked.mp4`. The masked copy needs a newer
  screen text scan in `masked/` with the same duration and a newer
  `audit-source-masked.txt` that ends in `RESULT CLEAN`. A video release must
  match the episode or have been created after masking. The review names it.
  The item also removes the recording’s scans, which hold its unredacted text.
  Copies made by earlier versions kept only the voice track. Run `mask.py seal
  SOURCE source-masked.mp4` to add the other tracks back, then scan and audit
  the masked copy again.

Video pipeline work can be in the hidden `.pipeline` folder of earlier
workspaces or the visible `Pipeline` folder. Pins, story beats, notes,
references, thumbnails and inputs bound by a saved video timeline keep a file.
Storybench checks these and the release again when you confirm. **Select all**
leaves original recordings out. A deleted original cannot be masked again.
Check that the masked copy hides only what it should before you select it.
Missed details can still be blurred on the masked copy. This action never
removes masked masters, mask instructions, audit reports, transcripts, edit
plans, drafts, releases or folders. It excludes retired items and links. If a
selected file or input changes, review the list again. Retirement has a
separate scope and deadline.

## Cleanup

### Retired productions

Choose **Retire production** in the production menu or use the trash button
beside a production in the project overview. Confirm the folder name. The
overview lists the deadline under **Retired productions**. **Restore** cancels
deletion and returns the production to its previous active or archived list.

After **72 hours**, automatic cleanup permanently removes this production’s
folder, including original media, releases, pins, hidden files, its local chat
and inbox uploads. Back up anything you need outside that folder first. Other
productions, shared files and the project brief stay in place. The name becomes
available again after cleanup. Restore any individually retired productions
before scheduling deletion of the entire project.

The same startup and hourly checks, inventory safeguards and pause behavior
described below apply even with file retention turned off. To keep a production
indefinitely, choose **Archive production**. Retiring a draft in Review only
hides that draft and silences feedback.

### Retired projects

Choose **Retire** on a project card or **Retire project** in its overview.
Confirm to move the whole project out of Active, recent projects and search.
**Projects → Retired** shows the local deletion deadline. Choose **Restore**
before that deadline to cancel. Archived productions stay archived.

**After 72 hours**, Storybench permanently deletes the project folder and
all linked production folders, including archived productions. This includes
originals, pinned files, releases, hidden files, untracked files, local chats
and project inbox uploads. Back up anything you want to keep **outside** these
folders first. Links are removed without following them. Other projects,
library chat, global references and copies outside these folders stay in place.

This runs independently of the Storage switch. Storybench checks on startup
and hourly while running. If the app is closed, deletion can start as soon as
you reopen it. Regular file cleanup waits while a project is retired. Restoring
resumes those rules, including any previous consumed-video schedules.

Storybench signs the list of folders and files when you confirm. Missing
productions, changed files or a missing cleanup key can pause deletion.
If **Cleanup paused** appears, check your files, restore the project and
retire it again to start a new three-day period. Avoid editing or moving
folders during cleanup. An interruption can leave some files already removed.

### When a video is consumed

**Mark consumed** shows the exact files and estimated space savings. Review
the list before saving. The checkbox starts selected when files qualify.
Uncheck it to keep them. A saved schedule takes effect **72 hours after
confirmation**, even if you enter an earlier date of use. The app checks at
startup and hourly while running. If the app was closed at the deadline, it
checks when you next open it. Deletion is permanent.

The deadline appears in Release. Open **Edit usage**, uncheck **Keep scheduled
cleanup** and save to cancel, or move the video back to Staged. Editing the
URL or date leaves the deadline unchanged. Older consumed videos have no
schedule. Agents cannot authorize cleanup.

Only managed files in `Work/` and unused managed raster images, plain text
and SRT or VTT captions in `Assets/` qualify. Storybench checks links to story
beats, notes, comparisons, style references, thumbnails and captions. It keeps
source media, reviews, release packages, pinned files and unmanaged files.
It cannot infer what an external editor used from a finished render. Pin
anything you may need again or keep originals in `Source/`.

Another staged release or an active draft without a corresponding consumed
release prevents scheduling across the production. Starting a new cut
cancels a pending schedule. The approval is signed with the workspace key.
At the deadline Storybench verifies the approved list and rechecks every
candidate. Added, edited, newly linked and pinned files are spared.

### Work and legacy draft retention

The separate policy in **Storage** starts **off**. If enabled, the web server
sweeps on startup and hourly while running. Use manual preview first.
Choose 0–3650 days for each category. Zero days allows immediate cleanup.
Pin anything you need to keep.

- **Work** defaults to seven days after upload or explicit agent registration.
- **Drafts** created with the review gallery stay protected, including retired
  versions. Uploading a Short cannot expire another cut. The draft age setting
  only applies to legacy managed standalone drafts already superseded by a
  later legacy draft in the same mode. Its default is 30 days. Editing a
  legacy draft’s details, retiring it or copying it to Release protects it.
- Source, assets, release files, slide image sequences, pins, files attached
  to story beats and files with unresolved comments never expire.
- Files discovered on disk are unmanaged until explicitly registered. A changed
  file identity, size, timestamps or link count cancels management. The eligibility
  check uses filesystem metadata and does not hash large video payloads.
- Cleanup rechecks the plan at confirmation. It unlinks individual eligible
  regular files with one link. Only retiring an entire project removes directories. A preview is an estimate based
  on file sizes. The filesystem may retain blocks in snapshots.
- Keep backups. Do not edit the manifest, replace files or move directories
  during a sweep. A system interruption may leave some eligible files removed
  and others pending. Reopen **Storage** and review a new cleanup preview
  before trying again.

## Video pipeline intermediates

By default, files from the video pipeline remain ordinary, unmanaged assets.
After the release has been accepted and its source and edit instructions are safe,
the agent can call register_artifact for each completed temporary file you want
Storybench to manage. No additional copy is created.

The accepted path is exactly
`Pipeline/Video/<project>/content/YYYY-MM-<slug>/work/<filename>`.
The filename must be one of the following.

- `audio.wav` or `short.wav`
- `cut.mp4` or `source-joined.mp4`
- `sheet.jpg`, `sheet-cut.jpg`, `sheet-short.jpg` or `still-<number>.jpg`

Each registered file gets the **Work** retention period and the same protections
as any other temporary file. Only opt in after you are done using it. Storybench protects `source-masked.mp4` from work retention, including older registrations.
A missing masked copy must be regenerated before revising a privacy-sensitive
cut, which needs the original recording. Once the creator deletes an original
in **Review pipeline cleanup**, its sealed masked copy is the only master. Keep
it with the project's backups.

No nested directory, transcript, JSON, edit script or release output qualifies
for this registration. Plugin cleanup tools operate separately and cannot see
Storybench pins. Avoid running them on a managed workspace.

## Style evidence

Workspace-level uploads live in the visible **Style references** folder.
Storybench reserves this name and uploads never overwrite existing files.
Project and production references can point to existing files in their
respective folders. A new upload becomes an ordinary file under **Assets**.
Removing a reference clears its association and cached findings, leaving
its file in place. Files without
an association in the global reference folder can be managed directly from
your file manager. **Storage** includes these visible, unlinked files in the
global reference total and reports their size separately.

Workspace references live with your settings. Shared project references live
in the project manifest. References added to one production stay in its
manifest. Back up these files along with your originals.
Reference addresses and notes are stored as plain
text. Avoid signed links, tokens and sensitive material. Storybench accepts
HTTP and HTTPS links without embedded login credentials. It does not retrieve
them. Only ask an agent to inspect material you can share with that provider.
Preparing a reference for analysis does not grant rights to reuse its contents.

Preparing or editing a reference resets its analysis. A changed or missing
local file also invalidates cached findings. Restoring it to the same location
allows a new analysis. Use Prepare again if a linked site changes. Findings
are limited to 4,000 characters per reference.

A reference protects its local file from cleanup. Earlier versions
of Storybench could also save pending style proposals. Existing proposal
data and protections for attached samples are preserved. No proposal is
applied during an upgrade.

[Learned preferences](creative-decisions.md#what-the-agent-learns-as-you-work)
and their history live alongside explicit creative decisions. The original
chat excerpts used in distillation are stored separately in the desktop chat
database. Deleting the source chat removes the excerpts.

## Live slide drafts

Each live version has its own folder under `Drafts/Slides`. The app tracks the
index and dependencies together for review. A change to a companion file
can invalidate an earlier marked still. Keep each reviewed build intact.
Automatic cleanup skips these folders. The review ZIP contains the visible
files in that folder with the index at the archive root. The app checks
the production revision again when the download starts. **Publish deck** saves
the same ZIP in `Release/Slides` and checks the revision again before exposing
the copy. Each publication gets a distinct filename. No files are uploaded.

The live player uses a separate temporary loopback port and checks the
presentation and presenter scripts against the supported plugin version. Keep
the server running when rehearsing from Storybench. To present independently,
open the extracted index directly in a browser. Use decks from trusted sources.
An audience window hides the notes visually. Anyone with the full draft files
can read them.
