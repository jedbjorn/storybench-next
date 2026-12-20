# Canva production

Use Canva for thumbnails whenever connected unless the creator explicitly opts out.
Build each release as one editable Canva design with three pages. Use the
Storybench canva tool as lead. Follow the host tool permissions for approved
artwork. Never use Canva AI, spend credits, upload documents or flatten the
thumbnail into a single image. Never send footage, transcripts or private data.

1. Find the release board or an unfinished copy first. Otherwise search for the
   channel thumbnail master. Use copy-design with three suitable page numbers.
   Keep the master untouched. Prefer autofill-design into a new design when
   the source has matching fillable fields. Never overwrite the source.
2. Open the copy with read-design and open_transaction. Inspect the elements.
   Use edit-design to change the title, replace sample text, position and crop
   separate artwork, and make each option distinct. Use approved Canva media or
   use upload-artwork with each approved image fileId. Keep headlines as native text.
3. Check all three previews, dimensions and wording. Follow Canva's save
   requirements. Read the saved design outside the transaction. A draft,
   unchanged master copy or media upload is incomplete.
4. For a staged video, call attach-thumbnail-board with fileId, design_id and
   headlines (the exact three editable headlines in order). Verify canvaUrl and
   three thumbnailIds on the release. Return the edit link. If the operation is
   unavailable, use update_release with the verified design_metadata.urls.edit_url
   and page previews from the same saved board. Keep existing creator choices.
5. Report any missing link or previews. Resume on the same design. Never
   publish, delete a design, or sync later manual edits without a request.
