# Turn a dos-arch presentation into a Storybench draft

Start with a deck or project document in dos-arch. A local agent can use the
exported Markdown to plan a presentation or video in Storybench. You choose
which material to share. Changes stay separate in each app.

1. In the dos-arch **Workspace**, open the document and choose **Download MD**.
   Review the file and remove anything your agent or its provider should not see.
2. In Storybench, choose **Blank production** and give it a name. Choose
   **Assets → Add files**, select the Markdown file and click **Add to production**.
3. Open **Agent** in that production. For a dos-arch deck, try this request.

   > Read the Markdown in Assets. Use each second-level heading as one story
   > beat, in order. Suggest a visual for each beat and flag any missing facts.
   > Show me the outline before you save it.

4. Approve the outline or ask for revisions. In **Story**, check the saved
   beats. With the [production tools](agents.md#set-up-the-production-tools)
   installed, choose **Slides** or **Video**, open **Agent brief** and paste
   the brief into chat to request a draft. Open **Review** to leave notes.

## Using an external agent

The in-app agent connects to this production automatically. For an external
client on the same machine, use [Connect agents → MCP setup](agents.md#external-agents).
This grants the client access to the selected library. Ask it to call
`workspace_overview` to confirm the library and production, then
`project_context` with that `projectId`, `scope: "files"` and `kind: "asset"`.
The result gives the production folder and relative file paths. The client
needs permission to read the Markdown file locally.

Storybench uses a local stdio MCP server. The dos-arch browser chat has no
native connection to it. This workflow requires no dos-arch server changes
or credentials in Storybench.
