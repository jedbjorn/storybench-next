# From a video to a companion deck in one project

Use a project for work that shares an audience or creative direction. A production is one video or one slide deck. Each has its own Story, chat, assets, drafts, feedback and releases.

## 1. Start a project

In **Projects**, choose **New project** and enter *Practical AI*. Choose **Video**. Open **Production details** to name the video *Local models* and add **Production notes** such as “Show a live test.” Choose **Create project**. You land in the video’s **Story**.

You can also start with **Slide deck** or **Empty project**. An empty project opens its overview. Choose **Add production** when you’re ready. No agent setup or brief is required to start.

## 2. Tell the agent what carries forward

Select **Project brief** in the sidebar. Describe who you’re making this for and what your work has in common. Choose **Save project brief**. You can edit the same text in `PROJECT.md` in the project folder. Every production in the project uses it, so leave out private details you wouldn’t send to your agent.

![A brief for a series about running AI models locally](project-brief.png)

Open **Style & memory**. In **Profile**, set a default voice such as “Conversational and direct.” In **Memory**, add a decision to lead with a demonstration. In **References**, you can add a brand guide or other visual examples. [Learned preferences](creative-decisions.md) appear in Memory as you give feedback. They leave the project brief intact.

Select *Local models* under **Videos**. Open **Style** to see inherited defaults. Use **Decisions** to add an exception and choose **This production only** if it applies to just this video.

## 3. Gather the material

Choose **Shared assets → Add files** for a reusable chart or logo. Choose **Use in production**, select *Local models*, and confirm **Copy to production**. The production gets a separate file. You can also start in the production’s **Assets** tab and choose **Use shared assets**.

Add footage directly in the video’s **Assets**. To move recordings into `Source`, enter an optional subfolder beside **Import from disk…**, then choose the files to start the transfer. Storybench reports any files it skipped and any originals it had to keep. Cancel the file picker to leave the files in place. The same controls are available in **Shared assets**. [Import from disk](storage.md#import-from-disk)

To compare thumbnails, use **Compare images**. The selected image belongs to this production.

## 4. Shape the Story

Open **Story**. The project brief at the top is shared. Edit it here or in **Project brief**. The **Productions** row shows the newest work first. Each tile shows the latest active draft when available. Choose a tile to open its Story. Swipe or scroll sideways, use the circular arrow buttons to wrap from either end, or use the arrow keys and press Enter. **See all** opens the project overview.

Only the selected production uses the notes, proposed options and beats below the tiles. Choose **Add beat**, and give it a title such as “Run the benchmark.” Expand **Attach resources** and select the chart. Add a visual idea or speaker notes if helpful.

For alternatives, choose **Suggest story options**. Review the request and send it in **Agent**. A deck can start from a brief alone. For video, supply a recording, timed transcript or prior cut. Compare the proposals and ask for refinements before choosing **Use these beats**. You can [restore previous beats](arc-proposals.md#restore-previous-beats) after replacing them.

![Two proposed story options with one open for review](story-options.png)

Edit the chosen beats as needed. **Make draft** prepares a message using the current Story. You choose when to send it.

## 5. Adapt the video into a deck

Open the **…** menu beside the production title and choose **Create companion slide deck**. Name it *Benchmark workshop*. The deck starts with copies of the production notes, beats, visual ideas, speaker notes and attached assets and sources. The project brief stays shared. Privacy requirements carry over. Drafts, reviews and chats stay with the video. Large recordings take additional disk space.

![The new deck has its own Story and a link back to the original video](project-deck.png)

Change a beat in the deck, then choose the *Local models* tile. The original beat is unchanged. For another production in the same format, choose **Duplicate production**. To start fresh with just the shared project direction, choose **Add production**.

## 6. Review, release and return

- Use **Review** to inspect a draft, mark a video frame or a slide reveal, and leave feedback. The agent can see feedback in the current production.
- In **Release**, check the files prepared for delivery. **History** records activity in the current production.
- Select the project name to see its overview. **Archive production** removes an item from the sidebar. Expand **Archived productions** in the overview to restore it.
- **Retire production** schedules permanent deletion of one video or deck, its folder and local chat after three days. **Retired productions → Restore** in the project overview cancels it. **Project storage** shows shared and individual folder sizes and lets you [check for duplicates](storage.md#project-storage).

![Project overview showing one video and one slide deck](project-overview.png)

When a draft arrives or someone edits files on disk, the open page updates automatically if the change affects it. [Automatic page updates](storage.md#automatic-page-updates)

## Find your next task

Choose **All projects** to return to the library. **All** searches project and production names, files, tags, publishing copy and open feedback. **Continue working** reopens your last production and tab in this browser.

![Projects with global search and section counts](browse-home.png)

Keep your search text and pick a section to narrow the results. **Projects** searches project names and opens the overview. **Productions** lists each production once. **Videos**, **Shorts** and **Decks** show work in the selected format. Set the format to **Short Form** on the draft or release to put a cut in Shorts. Unclassified videos appear in Videos.

![Productions with status filters and next steps](browse-productions.png)

Select a status to filter the list. Select several to see work in any of them. With none selected, the list shows everything, with retired work last.

- **Review** has a draft that is not released yet, was edited after its release or has open notes. Follow **Next step** to check open notes or review the draft.
- **Published** has a release that is staged and ready to use. Storybench does not check publishing platforms.
- **Consumed** has a release you marked done with **Mark consumed** in **Release**.
- **Retired** is scheduled for permanent deletion. The row shows the date and a **Restore** button. Productions in a retired project are restored with the whole project.

One production can have several statuses. For example, a Short can be consumed while the full video is still in review. The production appears in both sections with a separate status in each. Use Back to return to your search. Archived productions stay out of the work lists. Restore them from **Archived productions** in the project overview.

Ask the library agent “Which Shorts still need my attention?” to check unfinished work across projects.

## 7. Switch productions on a small screen

Open the sidebar using the button at the top left. Choose a production under **Videos** or **Decks**, or type part of its name in **Find production**. The sidebar closes when you select one. The icons beside a production show when its agent is working, needs permission or has a question. Open **Settings** for **Global style**, **Connect agents**, **Storage** and **Updates**.

![Compact sidebar with the video and companion deck](project-mobile-nav.png)

## 8. Delegate the filing

Open **Agent** where you want the work done. Check the scope above the message before sending.

| Where you open Agent | Example request |
| --- | --- |
| Projects | “Create Practical AI. Add a video for each recording and a companion slide deck for each video.” |
| Project overview | “Import these recordings as sources in their corresponding videos. Check for audio and transcribe the English speech.” |
| Production | “Review my staged videos and label the three interview clips as short form. Leave anything ambiguous unclassified.” |

Choose **Attach files** or **Attach folder**. Select up to 100 files per batch, explain what to do with them and send the message. A folder selection supplies the chosen files. It grants no ongoing access to that folder. File names and your message go to your selected agent. Transcription runs locally with the installed speech tools. Requested transcript excerpts can be sent to the agent.

![Library agent with a shared project file attached](library-agent.png)

Chat attachments are temporary copies in the library inbox. They remain available to that scope for 24 hours. Storybench removes expired copies on subsequent inbox access. Allow space for both the temporary upload and the imported file. Originals remain in place. If content already exists in the destination's assets or sources, the import reports a duplicate. Review the agent's report and retry only failed items.

For files already on the library computer, give the production agent their absolute paths. Calling `import_source` transfers them directly into `Source` and reports which originals were moved or kept. [Import from disk](storage.md#import-from-disk)

Ask “What is missing from each staged release in this project?” The agent can check formats, tags and missing materials, and prepare titles, descriptions and registered thumbnails. You select the final title and thumbnail, stage drafts, mark releases consumed and publish.
