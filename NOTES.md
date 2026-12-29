# Notes

Lessons learned and where this might go. `README.md` describes how things work;
this is the running record of *why*, and what bit us on the way.

Most entries here exist because the failure was **silent** — something appeared
to work and quietly did nothing. Those are worth writing down; a loud error
teaches itself.

---

## Lessons learned

### Bonsai and IFC

**Read layouts, never built sheets.** Bonsai keeps `layouts/*.svg` (~3 KB of
structure and links) alongside `sheets/*.svg` (the build output — megabytes of
base64 PNG). The layout is the source: drawings regenerate from the model without
disturbing the arrangement, and a change is a readable git diff instead of a
binary blob. Anchoring anything to the built sheet is anchoring to a flattened
raster.

**Move a drawing with its group `transform`, never its foreground's `x`/`y`.**
`build_drawings` in `sheeter.py` copies each `<g data-type="drawing">` into the
built sheet with its attributes intact, swapping only the `<image>` children — so
the group transform survives the build, while image `x`/`y` gets folded into an
inner translate. It is also what Inkscape writes when you drag a group. The
foreground's `x`/`y` belong to Bonsai, which re-centres them on every resize.

**But a view-title's own `x`/`y` is exactly where to save a title move.** That
"folded into an inner translate" is the point: `build_drawings` renders each
image at its own offset within the group, and `update_drawing_sizes` shifts a
title rather than recomputing it. So a title dragged away from its drawing is a
change to that one image's `x`/`y` - which is also what Inkscape writes. The rule
above was stated more broadly than it was true, and for a while the writer
treated any title move as something to discard.

**Position is `<g transform>` composed with `<image x/y>`.** Both are present in
the wild — Bonsai writes the latter, Inkscape the former. Read one and you get
drawings in the wrong place.

**Never re-serialise the layout XML.** String-replace the single attribute. A
round-trip through an XML writer reformats the whole file and destroys the small
diff that is the entire reason layouts exist.

**Read SVG attributes by local name, not by prefix.** Inkscape rewrites namespace
prefixes when it saves, and inconsistently: one sheet had `xlink:href`, another
bound the same namespace as `ns3` and wrote `ns3:href`. Matching the prefix made a
whole sheet parse to **zero placements with no error at all**.

**Bonsai writes the layout more often than you'd think** — `add_drawing`,
`remove_drawing`, `add_document`, and the two `update_*_sizes` reflows. Only
`build()` (i.e. `create_sheets`) leaves it alone. So Bonsai *moves* placements
too, which is why one-way sync was never going to hold.

**`data-drawing` is an IFC GlobalId.** Stable across regeneration, renaming and
re-arrangement — the right thing to anchor to. It is already written into every
placement; nothing has to be invented.

**A sheet has no identity of its own.** A layout SVG's root carries only
`id="root"`, and Bonsai renames the file when a sheet is renamed. Matching on
path therefore reads a rename as a new sheet: the old tab is orphaned and a
duplicate appears, which is exactly what happened in the field. The stable
identity is the *set* of drawing GlobalIds the layout places - that survives
renaming. Filenames also differ from Bonsai's display names, since Bonsai strips
commas when writing them.

**Bonsai renames files at once, but the model only when saved.** Renaming a
sheet moves its layout and built sheet; renaming a drawing moves its SVG and
rewrites its href in every layout - all on disk, immediately. The new names
reach the IFC only on save. Reopen without saving and the model points at files
that are gone: `bim.open_layout` died with `FileNotFoundError`. Ryan's Bonsai
build now puts such files back where the open model expects them - found as
unclaimed files belonging to the sheet, and for drawings through the layout,
which still ties each drawing's GlobalId to the file it was moved to - and says
which files it moved. It does so for every sheet at once, whichever one was
opened: the first version fixed only the active sheet, so the tab for another
kept its unsaved name here. And a drawing placed on several sheets has every
layout repointed, not just the first one processed. SketchSpace sees that as ordinary renames. Still to be
offered upstream, separately from the bridge.

**Renaming a sheet could delete its tab - twice over.** The log said it plainly:
`sheet renamed: "A01 - …" -> "A01 - thingers"`, then on the next line
`removed tab "A01 - …" - its sheet is gone`. The removal step walked a list
taken before the rename, where the page still pointed at its old, now-missing
layout, and deleted the tab it had just renamed. Only tabs with no redlines on
them went, which is why it looked intermittent. Separately, a sheet whose
drawing had been removed earlier was not recognised at all: the page's drawing
set still counted the deleted placement, so it never equalled the renamed
file's. Both are fixed; the removal step now skips every page rebound in the
pass, and drawing sets come from the live store without deleted placements.

**Two writers, one board, one sheet.** With Bonsai now moving a renamed file
back and launching `open-layout.mjs` in the same breath, the script looked for a
tab bound to the restored path before the server had rebound one - found none,
and added a sheet. A second later the server renamed the existing tab onto the
same file: two tabs, one layout. The script now leaves an existing board to a
running server, waiting up to 8 s for it to bind the file and adding the sheet
itself only if it never does. And the server removes any empty duplicate tab on
a layout during reconcile, which also repaired the board this happened on.

**Exact drawing sets are not always available.** An edit made just before a
rename lands in a file that is gone by the time the rename is seen, so the page
is one step behind. A sheet with no drawings has no set at all. For those, the
sheet number ("A01", which a change of name keeps) plus a shared drawing - or
no drawings on either side - identifies it, provided only one page and one file
qualify. A rebound page is then synced against its new file straight away, since
the watcher adopting that file takes its content as already seen. Tested by
removing a drawing and renaming 200 ms later.

**Watch the directory, not just the files.** A watcher bound to a path cannot see
a sibling appear or that path be renamed away, so new sheets never showed up and
renames duplicated. Reconciling the directory on adoption and at startup also
makes a board that drifted while the server was down heal itself.

**`fs.watch` is not recursive, and the thing that changed may not be the thing
you watch.** A redrawn titleblock lives in `layouts/titleblocks/`, which a watch
on `layouts/` cannot see; and even once seen, the layout's own content hash is
unchanged, so the normal sync path short-circuits. Two separate reasons for the
same silence. Watched directories are derived from each layout's resolved hrefs,
so they follow whatever Bonsai actually links to rather than an assumed layout.

**The model and the layout can disagree, and the layout is what we see.**
Bonsai's `remove_drawing` found a drawing's group by matching `data-id`, the
reference's STEP id, which does not survive a merge or any round trip that
renumbers entities. On a renumbered file the removal took the
`IfcDocumentReference` out of the model and left the group in the layout, with no
error - so Bonsai's Sheets panel showed the drawing gone while SketchSpace, which
reads layouts, still showed it. We were the ones who noticed, precisely because
we read the other source. Reported as
[IfcOpenShell#9468](https://github.com/IfcOpenShell/IfcOpenShell/issues/9468) and
fixed in [#9469](https://github.com/IfcOpenShell/IfcOpenShell/pull/9469); the
repair for an already-diverged sheet is to delete the orphaned `<g>` blocks from
the layout, keyed on `data-drawing`.

**Layouts can reference other repositories.** `A000` links into
`OD_Submodules/references/…` via a git submodule, so a board's assets may span
repos.

### Filling templates

**Match Bonsai's output, not what looks right.** pystache renders `None` as the
word `None`, so a sheet with no revision prints `None` in its REV box - on
Bonsai's own built sheet. Rendering it blank here would look better and make the
two disagree, which is the one thing this must not do. `ifc_values.py` converts
every value with `str()`, exactly as pystache would, and the built sheet is the
test oracle: every value was checked against `sheets/*.svg`.

**mustache.js and pystache agree on everything but escaping.** On the real
templates, with names containing `&`, quotes, apostrophes and `/`, the output
was byte-identical once escaping matched. mustache.js escapes `/`, `=` and
backticks by default; pystache uses Python's `html.escape`, which does not. Left
at the default, every imperial scale (`1/4"=1'-0"`) would render differently
from the built sheet. A line-ending mismatch in the comparison was a red
herring - Python's text mode had turned the template's CRLF into LF, which no
XML consumer can see.

**A layout does not say which IFC it belongs to.** Project folders hold merged
copies and exports beside the real model, all referencing the same layouts.
Picking the IFC whose sheet references the layout rules out the unrelated ones;
the most recently saved breaks the remaining tie, and the tie is logged.

**A slow read must stay out of the sync path.** A 75 MB model takes seconds to
open. Extraction runs in the background, results are cached on disk by path,
modified time and size, and a layout renders with raw placeholders until values
arrive. CLIs never extract: a script importing a board would otherwise either
wait for the read or exit and throw it away. They use the server's cache.

**A server that has not opened its port looks exactly like a broken one.**
Everything used to be ready before `listen`: extraction, the bridge, and the
watcher adopting seven projects, sixty sheets and eleven hundred assets. Twelve
seconds with the port shut, and `open-layout.mjs` waits for the port before it
will launch a browser - so Blender's button did nothing at all for twelve
seconds, with no way to tell a slow start from a broken one. Worse at the tail:
`waitForServer` gives up at forty-five, and a start slower than that opened
nothing, the reason going to a log nobody reads because Bonsai runs the script
through `subprocess.Popen`. Listening first put it at 1.5s. Serving before the
boards are adopted is safe because pages come from the database, which is
already right; adoption only re-reads what is on disk.

**Two places catching up means catching up twice.** `refreshWatches` reconciles
each directory as it adopts it, and `startLayoutWatcher` then looped over every
directory and reconciled them all again - so every project was done twice on
the way up, and nobody noticed because both passes are correct. Removing the
second took adoption from about twelve seconds to four. Idempotent work hides
this: it never breaks, it only costs.

**A log with no timestamps cannot answer the question you have.** The one
question ever asked of this log is "why was it slow that time", and it was
unanswerable - working out where the twelve seconds went meant measuring from
outside with the server stopped. Every line is stamped now, and startup says
how long it took to listen and how long adoption ran.

**Arriving early is worse than waiting.** Launching the browser in parallel
with the server looked like free time - the window takes a second or two to
appear anyway. But the page is plain HTML with no retry, so a browser that
beats the port gets the browser's own "connection refused" and stays there
until someone reloads by hand. A wait that ends correctly beats a race that
sometimes ends in an error page.

**Whoever can do the thing decides whether it can be done.** A panel offering
template fields has to know which of them can be written, and it is tempting to
answer that where the panel is - a short list, easy to read. But the operations
that apply an edit are Bonsai's, and a list here would slowly stop matching
them. So the question is asked (`getEditableFields`) rather than answered:
Bonsai says what each field holds, whether it can take a new value, and why not
when it cannot - and that reason is shown as given. Which fields appear is the
other half, and that is SketchSpace's to answer, because it is a property of the
template on the sheet, not of the model: `placeholdersIn` reads the `{{tags}}`
the titleblock or view-title actually uses, so the panel offers what is printed
rather than every attribute of the document behind it.

**A value that is not on the sheet goes into Bonsai first.** A project's address
lives on its `IfcSite` or `IfcBuilding`, not on the sheet, so Bonsai's
titleblock data did not include it. Adding it only to `ifc_values.py` would have shown an address here that
Bonsai's built sheet leaves blank. It went into `SheetBuilder.get_titleblock_data`
instead, which covers the build, the live bridge and editing in one place, and
`ifc_values.py` copies it. Its unset parts are blank rather than `None`. That
breaks the pystache rule above on purpose: "None, None" in an address looks like
a fault, and both sides make the same choice, so they still agree. Bump
`CACHE_FORMAT` in `ifcValues.ts` whenever the extract gains a field, or cached
models go on showing raw placeholders until they are next saved.

**Never number what IFC does not order.** The first design took "the first site
with an address". A request for `{{Site1…}}` and `{{Building2…}}` fields was
turned down for the same reason: `IfcRelAggregates.RelatedObjects` is a `SET`,
so the only order available is file order, and a merge or re-save changes it.
Adding a building would have shifted every number after it, silently, on every
sheet. It also misreads what a titleblock is: one template serves every sheet,
so it wants "this sheet's building", not a building by position. The sheet now
names its site and building with an `IfcRelAssociatesDocument`. Where it names
none and there is more than one candidate, the fields stay blank instead of
guessing. A list for a cover sheet, `{{#buildings}}`, is still open (roadmap),
and would sort by name, since a name is something a person can see and change.

**A link field is a choice, and the rest of the protocol did not change.**
`getEditableFields` answers `Site` and `Building` with `options`, and the panel
draws a `<select>` for any field that has them. SketchSpace asks for the two
only when the template uses a `Site…` or `Building…` placeholder, which is the
same rule as for every other field: the template decides what is offered.
`set_template_values` applies a link before any field in the same save, and
resolves the fields against the new link before writing anything. So "link
South Hall and set its town" is one all-or-nothing edit.

**An edit from SketchSpace has to look like an edit made in Blender.** The web
handler first called `set_template_values` directly, outside any Bonsai
operator, and two things silently went missing. Bonsai refreshes its panels'
cached data only after an IFC operator, so a Site picked here left Bonsai's
Sheets panel showing the old one; a repaint only redrew the cache. And the edit
was in no undo transaction, so Ctrl+Z skipped it and undid whatever came before.
It now runs as an internal operator, `bim.edit_sheet_template_values`, which
gives it both. The operator gets only edits that have already passed
`check_template_values`: a refusal raised inside an operator reaches the caller
as a whole traceback and still leaves an empty undo step. Redo could not be
confirmed from a script. It failed there for Bonsai's own operators too, so the
cause is the harness, not this path.

**A saved edit reads back from the model, not from the box.** Bonsai adjusts what
it is given - a renamed sheet renames files, a reference may take the name
instead of the drawing - so after a save the panel asks again rather than
keeping what was typed. The same reason the sheet itself re-renders from the
bridge: the model is what is true.

**Deleting something the layout still places is not a deletion.** Delete a
drawing on a sheet and the element goes, but the layout has not changed - so
the next sync revives it (`syncPageWithLayout`) and the drawing is back. It
reads as the delete being ignored. Only Bonsai can take a drawing off a sheet:
it removes the sheet's reference and the group from the layout, and the element
then stays gone because nothing places it. What is asked for is found by asking
the layout which of its groups have no living element left, rather than by
remembering what was deleted - so once Bonsai has done it, the group is no
longer in the layout and there is nothing left to ask. Idempotent and
self-limiting, with no state to get out of step.

**Measuring a sheet by image coordinates measures where it used to be.**
Bonsai's `next_drawing_location` chose the next free spot by reading each
drawing's image `x`/`y` and ignoring its group's `transform` - but a move is
written to the transform, precisely because that is what the build preserves.
On a sheet whose drawings had been rearranged, the images still sat at y≈834mm
with their groups lifting them back onto a 594mm page, so a drawing added in
Bonsai landed at 1030mm: on the sheet, correctly linked, and entirely off the
paper. It looked like it had not been added at all. This is not ours alone -
Inkscape writes group transforms when you drag - so the fix composes the
transform before measuring.

**A group's key has to identify a group.** Bonsai writes no `id` on a drawing
group, so the key falls back to `data-id` - the reference's STEP id - and
IfcOpenShell hands out the id of a deleted entity again. Two groups on one
sheet then shared the key 6288, and everything keyed by it collapsed onto one:
the second drawing vanished from the page, its elements joined the first
group's, the writer rewrote whichever came first, and the view-title over a
section read "DETAIL 2", because the map from key to content keeps the first
entry. That last one is what got noticed - the rest had been quietly true for
as long as the duplicate existed. A repeat is now numbered in document order
(`6288`, `6288#2`), and `findGroup` reads the suffix so the writer still
reaches the right one.

**A fix in the build is not a fix in the process.** The above was built,
tested and reported as done while the running server was still the one started
hours earlier. Worse, restarting alone did not show it: adoption seeds a
layout's content hash without re-syncing, so a page stays as it was until
something touches its layout. An affected board needs a change to its layout -
or a deliberate re-sync - before a parsing fix reaches it.

**An unsaved session leaves more than renamed files behind.** Adding a drawing
to a sheet writes the group into the layout at once, while the reference
reaches the IFC only on save - the same two halves as a rename. Close without
saving and the layout places a drawing the reopened model has never heard of:
Bonsai does not list it, anything reading the layout shows it, and it is
indistinguishable from the orphan a failed removal leaves. `restore_all_moved_files`
now takes such groups out as well as putting renamed files back, counting
rather than matching so a drawing placed twice with two references keeps both,
and leaving everything alone when no `data-id` matches at all - which is what a
re-serialised model looks like.

**A half-done removal that reports success compounds.** Bonsai's
`remove_drawing_from_sheet` takes the reference out of the model whether or not
it finds the group in the layout, and answering "removed" either way hid that:
the sheet still showed the drawing while the model had forgotten it. Then
`check_addable` asked only the model whether the drawing was on the sheet, said
no, and let a second copy be added - and two groups placing one file make the
next removal ambiguous, because matching by file returns the first. Four
add/remove cycles left one sheet placing one drawing three times, with two
groups sharing a `data-id` (IfcOpenShell reuses the STEP id of a deleted
entity, so "the group with this id" is not unique either). Each step was a
small silence; the loop was the damage. Now: the add checks the layout as well
as the model, the removal reports whether the group actually went, and a move
after adding targets the group just appended rather than the first with that
id.

**An undo has to undo the thing, not the picture of it.** Deleting a drawing
sends a removal to Bonsai, so Ctrl+Z in the browser restoring the element
achieves nothing on its own - the layout no longer places it, and the next sync
takes it away again. Undo now asks Bonsai to put the drawing back, where it was
and with the number it had: Bonsai's own add places it in the next free spot
and numbers it next, which is right for adding a drawing and wrong for undoing
one. Within the debounce no undo is needed at all - the delete has not been
sent, and the check, being recomputed from current state, simply does not fire.

**Deciding by state alone is wrong when the question is "did I do this?".**
Removals are found by asking the layout, which needs no memory and cannot go
stale. Undo cannot work that way: an element alive that the layout does not
place is *also* what you see for a moment after Bonsai removes a drawing
itself, and re-adding that would be SketchSpace overruling Bonsai. So undo
keeps a record of what it removed, and only puts those back - and the record
expires, because undo is about the thing you just did.

**An edit that moves the thing it edited has to say where it went.** Renaming a
sheet renames its layout, so a moment after the answer arrives the path the
question named is gone. Asking again by that path failed, the fields stayed as
they were, and the boxes fell back to the old values - the edit looked as though
it had been rejected when it had in fact worked. `set_template_values` now
answers with the layout's path afterwards and the panel follows the sheet there.
The route's guard had the same problem in reverse, and checks the layouts folder
rather than the file: the page still names the old one until the watcher catches
up. Anything that identifies a sheet by its path has this window in it.

**A locked element is never selected.** Bonsai locks the titleblock
(`sodipodi:insensitive`), and the editor answers a click on a locked element by
setting `activeLockedId` - the state behind its padlock - and nothing else. A
panel watching `selectedElementIds` therefore never opens on the one view that
is on every sheet. It watches both. Locking is about not dragging the thing, not
about its values.

**A panel that acts on the scene cannot be driven by the scene's selection.**
Saving replaced the page, the editor dropped the locked element's hold, and the
panel closed at the moment it was used - the better the edit worked, the faster
it vanished. It holds its own anchor now, following the group rather than the
selection or the path, and closes when told to.

**A drawing is the size it says it is.** Change a camera's width and regenerate
the drawing, and the new SVG goes into the old box in the layout: Bonsai only
rewrites those numbers when it reflows the sheet, on Open Layout or Create
Sheets. Drawn into the stale box, the drawing is stretched - a redline placed
over it would be in the wrong place. The linked file's own size now wins, and
the view-title moves with the bottom edge exactly as Bonsai's reflow moves it
(`update_sheet_drawing_sizes`). The layout is left alone: Bonsai writes those
sizes when it reflows, and this agrees with it in advance rather than fighting
it. `imgY` follows the title, so the writer sees no move to push back.

**Cheap to check, expensive to fix - so check first.** Reading each drawing's
first 8 KB to compare sizes takes ~90 ms across every sheet of every board;
re-syncing a sheet re-reads and re-hashes megabytes. So adoption checks
first and only re-syncs the sheets that disagree. Done in one synchronous pass
it still held the event loop long enough that the server never reached
`listen()`, so the work is spread one sheet per tick.

**A schedule is not kept in the file it is placed as.** A schedule's
`IfcDocumentInformation` points at the spreadsheet it is authored in
(`DOOR SCHEDULE.ods`); what a sheet places is the SVG Bonsai renders beside it
(`SheetBuilder.add_document`). Both the live bridge and `ifc_values.py` looked a
document up by the file placed, found nothing for a schedule, and a title that
should read `DOOR SCHEDULE` came back as `Unnamed` from the saved file and as
raw `{{Name}}` from Bonsai, which drops the placement rather than naming it
wrong. A reference *is* its SVG, so references were right all along - which is
why this went unseen. Both sides now key a document by its own path and by the
`.svg` beside it. The build never had it: `build_documents` reads the layout's
`data-document` STEP id, which is safe only there, because the build writes the
layout and reads the model in the same breath.

**A fallback must not look like a fault.** Rename a drawing in Bonsai without
saving: the SVG is moved and every layout relinked at once, so the layout names
a file the saved model has never heard of. Matching view-titles by file alone
then found nothing, and a filled title was replaced with raw `{{Name}}` and
`{{Scale}}` - which reads as broken, not as "showing you the last saved state".
Two changes: a drawing's title also matches on its GlobalId, which the layout
carries and a rename does not change, so the saved *name* shows until you save;
and a title that cannot be matched keeps the image it has rather than being
re-rendered raw. It surfaced because the live connection had quietly gone (see
below) and everything fell back to the saved file.

**The live connection is not a given.** It goes when Blender closes, when its
web server dies, and it never existed if nobody turned *Keep Web Connection*
on. Seven dead ports had piled up in `running_pid.json` from earlier sessions.
Whatever the saved file cannot answer has to degrade to something truthful, not
to placeholders.

**On Windows, reading a file is an event.** Node's `fs.watch` there reports
last-access changes, so Python opening an IFC fired the directory watcher on the
very file being read. Two seconds later the watcher looked it up, found no
result yet, and queued it again - every model slower than the settle delay was
read twice. The file being read is now never re-queued; a real save during the
read is caught by comparing the file before and after.

**A change of values is not a change of layout.** Refreshing templates with a
full sync would re-read every drawing on every sheet, and would snap back a
title moved seconds ago but not yet written. `templatesOnly` swaps template
images and nothing else. It also has to happen at adoption, not just on
change: boards imported before values existed would otherwise never fill in.

### The live bridge

**Opening a project quietly broke Bonsai's web connection.** `bim.load_project`
calls `wm.read_homefile`, which replaces the scene - and Bonsai kept its
"connected" flag on the scene, and registered its request timer as an ordinary
one, which Blender removes on file load. The socket stayed open; nothing
answered it any more. It was an existing bug, not ours, but a live bridge is
useless on top of it. Bonsai now judges the connection by the client itself,
registers the timer as persistent, and copies the state back onto the new
scene on `load_post`. Confirmed headless: after a load, an ordinary timer was
gone and the persistent one was not.

**`bpy.app.timers.is_registered` matches by identity.** `cls.method` is a new
bound-method object on every access, so asking about `tool.Web.check_operator_queue`
answers "no" even while it is registered. Keep the registered object and ask
about that one. The first test of the fix above reported failure for this
reason alone.

**Bonsai's web server forwards only events it knows.** A reply emitted under a
new event name is dropped without a word - `sioserver.py` needs a handler that
passes it on. The request direction needs nothing: `web_operator` is routed by
`sourcePage` inside Blender.

**The sheet builder is not one thing.** Ryan's Bonsai build falls back to the
drawing's name for an unnamed view-title and reads a scale for references;
upstream does neither. A copy of the logic is always a copy of *some* version.
That is the real argument for asking Bonsai: the live answer comes from the
code that builds the sheet. `ifc_values.py` mirrors upstream and is only the
fallback.

**`running_pid.json` is a record, not the truth.** Only Bonsai's explicit "kill
server" ever removed an entry, so quitting Blender left one behind and the file
gained a dead server per session - seven of them here. Bonsai now drops entries
whose port no longer answers when a server starts, and removes its own on a
clean exit. SketchSpace still tries every listed port and skips the ones that
refuse: a server can die at any moment, whatever the file says.

**The "stay connected" part belongs in Bonsai, not beside it.** It first shipped
as a small SketchSpace Blender add-on, loaded through OpeningDesign's shared
startup loader - wrong on both counts. The add-on was only a timer calling
Bonsai's own connect operator, and it was useless without the Bonsai changes
anyway, so two separately installed pieces could only drift. It is now an
opt-in Bonsai preference, *Keep Web Connection* - nothing SketchSpace-specific
in it, and useful to Bonsai's own web pages too.

**Blender will not run timers headless.** Everything else in the bridge - the
real `sioserver.py`, the real client, a real model loaded, an unsaved rename -
was tested with `blender --background` by calling the queue processor in a
loop, which is all Blender's timer does.

**Check the branch you meant to check.** The first version of the image-pruning
check stored one image and then synced an empty set — which passes with no
pruning at all, because the empty case removes the folder wholesale and never
reaches the loop. Removing the loop entirely changed nothing and every check
still said ok. Pruning one image of two is the case that exercises it, and
sabotage is what found the gap: a check that cannot fail is not a check.

**An arrowhead is a size, so it is stored, not recomputed.** The first attempt
made it 3 mm of paper at any scale, reasoning that a head is notation and that
drafting standards fix it on the sheet. Ryan's answer was that it should scale
like everything else, and he is right: the rule here is that a markup is one
drawn thing, and an arrow whose head keeps its paper size while its shaft halves
is the same coming-apart that settled the pen and the type size. The fix is the
same shape as those - capture the length when the mark is written, in plane
metres, and let the projection use it verbatim.

What that buys beyond consistency is fidelity, because the number captured is
Excalidraw's own: 25 px for a barbed head, 12 for a diamond, 15 for the rest,
already capped at half the segment the head sits on (a quarter for a diamond).
A head sized from the stored pen instead would have been wrong twice over -
Excalidraw draws the same head whatever pen is chosen, and the cap is against
the segment, not the pen.

**The cap belongs at write time**, because the segment it caps against is the one
on the canvas. Re-capping at projection time would give the same answer only
while nothing has moved, and silently a different one once a drawing is reissued.

Drawing any of it needed no Bonsai change: a head is just more polyline, which
the decorator already draws.

**Say which Bonsai is needed in one place, not in each section that needs it.**
Three sections of the README each stated part of the answer, and when the
redline work was cherry-picked onto #9555 one of them still read "two additions
to Bonsai that no pull request carries yet" - true when written, wrong the
moment the branch was pushed. A requirement restated in three places goes stale
in two of them. There is now a *Which Bonsai you need* table at the top of the
Bonsai section and the rest link to it.

### Launching from Blender

**Bonsai's `layout_svg_command` is `Popen` with no shell.** Every argument is its
own JSON list entry, the executable must be resolvable by `shutil.which`, and the
literal token `path` is substituted with the layout's file path. Anything relative
resolves against Blender's working directory, not ours, so the whole command is
absolute. A shell-style string here fails silently - the button simply does
nothing.

**The same goes for what `.env` says, not only the command.** The default
`SKETCHSPACE_DATA_DIR=./data` resolved against Blender's working directory, so
`open-layout.mjs` tried to create `C:\Program Files\Blender Foundation\Blender
5.1\data`, died with `EPERM`, and the button opened nothing - the error only in
Blender's system console. Run from a terminal it worked, because the terminal was
somewhere writable. A relative data dir is now taken from the project root.

**Do the database work before starting the server, not after.** Creating a board
while nothing is running cannot race the store, and the server's startup
reconcile then meets a finished board rather than one being assembled underneath
it. Ordering, again, rather than locking.

**A detached child needs somewhere to write.** `stdio: "ignore"` on a server
started from Blender means a failure to boot leaves nothing at all to look at -
no window, no console, no exit code anyone sees. Output goes to a log file, and
the "port never answered" message names it. Detached and `unref`'d because the
server must outlive both this script and Blender.

**"Is the server up?" gets exactly one implementation.** `server-control.mjs`
answers it for the autostart in `open-layout.mjs` and for the refusal in
`require-server-stopped.mjs` - the same question wanted both ways round. Two
copies of it is precisely the drift that produced the write-back bug above. A
related trap: the process runs as `node dist/server/index.js`, so matching
command lines for "sketchspace" finds nothing and reports "not running" while it
is plainly serving. Ask the port.

### Sync

**A readable file is not a complete one.** Bonsai and Inkscape truncate the
layout and write it again, so a watcher event can land mid-write. The partial
file still reads without error and still parses - it simply has fewer placements
than it should, and taking that at face value deletes every drawing on the
sheet. Ours did exactly that: 18 placements gone from a live page in one pass.
`readFileSync` succeeding says nothing about whether the writer has finished;
`syncLayout` now requires a closing `</svg>` before it will believe what it read.

**A deleted placement has to be revivable.** Once marked deleted, a placement
that came back in the layout matched on geometry, produced no update, and stayed
deleted forever - so removing a drawing from a sheet in Bonsai and putting it
back would never have worked. `syncPageWithLayout` treats a deleted element whose
placement is present again as a change in its own right.

Those two are a pair, and the second is what made the first survivable: reviving
the page was a matter of touching the layout, not restoring a backup.

**A move the writer declines to save must say so where someone will see it.**
Moving only a view-title saved nothing: the writer skipped any group whose
drawing had not moved, and the "moved separately; it will snap back" warning it
would otherwise have produced went into a result object that autosave never
printed. The title stayed where it was dropped on screen, the layout never
changed, and nothing anywhere recorded why. Autosave now logs its warnings and
errors.

**"The first element of the group" is an accident of array order.** The writer
derived each group's transform from `els[0]`. That was the drawing only because
the drawing happened to be imported first; had the title come first, moving just
the title would have dragged the whole drawing after it. The anchor is now chosen
by role.

**Bonsai's drawing groups have no `id`, and the writer finds them anyway - by
accident.** The parser falls back to `data-id` for a group's key, and the writer
locates the group with `\bid="<key>"`, which matches because there is a word
boundary between the `-` and the `i` of `data-id`. It works and is left as it is,
but it is keyed on the STEP id - the same value that goes stale after a merge
(see *The model and the layout can disagree* above). A renumbered layout still
matches, since the key is read from the same file it is written back to; what it
cannot do is survive Bonsai renumbering the ids *between* our read and our write.

**A write must refresh its own baseline.** After writing `groupTx` to the layout,
the element still held the old value, so the same delta looked pending forever and
every subsequent change rewrote every placement — one move wrote five. Echo
suppression meant the watcher wouldn't refresh it either: two mechanisms each
assuming the other would. If you suppress your own echo, you own the consequences
of it.

**Never write `page_scenes` directly while the server is running.** It caches open
pages in memory and writes them back on a debounce, so a direct database edit is
silently overwritten on the next flush — it appears to work, then vanishes minutes
later. `scripts/lib/require-server-stopped.mjs` exists because this ate a backfill.

**Content-addressed ids collide across boards.** `files.id` was a global PRIMARY
KEY while ids were content hashes, so the same image on a second board hit
`ON CONFLICT DO NOTHING` and was never registered to it — a broken placeholder
with the bytes sitting right there on disk. Keyed `(id, board_id)` now.

### Embedding Excalidraw

**The fallback main menu omits Preferences entirely.** `DefaultMainMenu` in
`LayerUI.tsx` has no `<MainMenu.DefaultItems.Preferences />`, so every preference
— including any you add to your own editor build — renders nowhere unless the host
app supplies its own `<MainMenu>`. Cost an hour of suspecting the vendoring.

**SVG-in-`<img>` is secure static mode.** It cannot fetch external resources at
all: no external images, no external CSS. So a raster underlay referenced
relatively inside a drawing SVG must be inlined as a data URL before the SVG
itself becomes one. Bonsai's `sioserver.py` inlines for exactly this reason.
Rewriting the reference to an HTTP URL does not help — it renders nothing.

**The viewport is readable and settable in scene coordinates.**
`getVisibleSceneBounds(appState)` returns `[x1, y1, x2, y2]` and
`setViewport({ target: bounds, fit })` takes them back, with `onScrollChange` to
know when to look. That is the whole of URL view sharing - no coordinate maths.

**A same-origin URL works as `dataURL`.** Excalidraw does `image.src = dataURL` on
a plain `new Image()`, so assets can be served over HTTP rather than embedded as
base64 in JSON. Same-origin also keeps the canvas untainted, so PNG/SVG export
still works.

**Vendoring the editor means tracking master.** `excalidrawAPI` became
`onExcalidrawAPI` in excalidraw#10870 after 0.18.1. Because `tsconfig` points at
the *vendored* types, `npm run typecheck` catches that class of break at build
time rather than in the browser. Always typecheck after `sync:editor`.

**`buildPackage.js` externalises the workspace siblings.** The 0.18.1 npm release
inlined them, which is why depending on the published package needed none of the
vendoring machinery. Building from master does — five packages plus ~31
third-party runtime imports.

### Working in the editor fork

**Update snapshots one file at a time.** Running `vitest --update` across several
files gave `history.test.tsx` a `number of renders` value of 3 where running it
alone produces 6 — the batch write baked in the wrong number, and the test then
failed on its own afterwards. It looked exactly like a regression from the change
under test, and only stashing and re-running on a clean tree distinguished the
two. Render counts are sensitive to how tests are batched; snapshot them the way
they normally run.

**Fork-only changes stay off the upstream PR branch.** Defaulting `wheelBehavior`
to `zoom` lives on `SketchSpace` and must not reach
`feat/wheel-zoom-preference` — the whole basis on which
[excalidraw#12051](https://github.com/excalidraw/excalidraw/pull/12051) is offered
is that existing behaviour is unchanged. `git log master..SketchSpace` is the
check: everything it lists is ours and deliberate.

### Backing up, and verifying

**Order beats simultaneity.** The database snapshot and the asset mirror do not
need to happen at the same instant - they need to happen in the right sequence.
Snapshot first, mirror after: everything the snapshot references was written
before it was taken, so a later mirror necessarily contains all of it, and the
few extra assets copied in between are harmless. The reverse order loses an asset
written in the gap, and you find out months later when a restore shows a broken
image.

**`VACUUM INTO`, not SQLite's backup API.** The backup API carries the source's
WAL mode across, so the "single file" snapshot grows its own `-shm`/`-wal` the
moment anything opens it, and pruning an old snapshot orphans them. `VACUUM INTO`
writes a plain `journal_mode=delete` database, and compacts it on the way.

**An untested backup is a hope.** Every run verifies with `integrity_check` and a
row count, and the restore procedure in the README was performed, not imagined -
a server booted from a snapshot, boards and tabs recovered, assets served.

**`cmd | tail && echo OK` reports `tail`'s exit code, not the command's.** It
prints OK over a failed build. Redirect to a file and test `$?` instead. This
nearly let a broken build through today.

**A build `EPERM` on `dist/` is not always Dropbox.** The running server serves
static files from `dist/client`, so Vite's `emptyOutDir` cannot delete it. Same
error text as the sync-lock failures, entirely different cause - stop the server
before building.

### Environment

**On Windows, killing the server skips its shutdown.** `Stop-Process -Force`
and `process.kill` both end the process outright. Node's SIGINT and SIGTERM
handlers never run, so pending layout writes and dirty scenes are lost. For a
long time the documented way to stop it was exactly that command. Stop and
Restart are now menu items that go through `shutdown` itself. Restart relaunches
with the same `execPath`, `execArgv` and `argv` once the port is closed, so
`--env-file` and every setting carry over. It is refused under `tsx watch` and
as PID 1, where relaunching would fight the watcher or end the container. The
page waits for the old server to stop answering before waiting for the new one:
reloading on the old one's last answer loads a page from a server about to
disappear.

**Keep the whole checkout out of Dropbox, not just the database.** The first
symptom was SQLite - WAL holds `.db`, `.db-shm` and `.db-wal` open together, and a
sync client locks them and syncs them out of step, giving "Device or resource
busy" on files nothing appears to have open. But the same cause produced
`unable to write file .git/objects/…: Invalid argument` mid-commit, a corrupted
commit-graph chain, and `EPERM` on `dist/client/assets` during a build. Marking a
folder with Dropbox's ignore attribute keeps it on disk while stopping the sync:

```powershell
Set-Content -Path 'D:\Dropbox\GitHub\SketchSpace' -Stream com.dropbox.ignored -Value 1
```

That removes it from Dropbox's cloud copy and other devices, so push first. A
retry usually clears a one-off failure; run `git fsck` afterwards if the failure
touched `.git`.

**"fetch failed" against a just-started server means it is still starting.** The
server adopts every board and registers a watcher per layout and per asset
directory *before* it listens, which on a machine with real projects takes
seconds. Backgrounding it and running straight into a script fails on the first
request, and the message reads like nothing is listening at all - which sent me
looking at IPv6 and `localhost` resolution before I checked the obvious. Both
were fine. `scripts/smoke.mjs` now waits for the port itself; anything else
scripted against a fresh server should too.

**`npm install` here takes minutes**, between Dropbox and native builds. Background
it.

---

## Roadmap

Roughly in order of value.

The first three are worked out in detail in `roadmapping/`:
[annotations-scope-and-way-forward.md](roadmapping/annotations-scope-and-way-forward.md)
scopes the work and phases it, and
[redlining-bonsai-drawings.md](roadmapping/redlining-bonsai-drawings.md) says the
same thing for someone who would use it rather than build it. Two conclusions
there refine what follows: anchors are stored in world metres rather than the
drawing's own space, and the unit of review is a group of marks, not a stroke.

### Anchor redlines to the model

GlobalIds ride on every imported placement, but a redline is still just pixels on
a page. Binding an annotation to a GlobalId — and to a point in the model — is
what makes it survive regeneration, and it is the prerequisite for everything
below it.

**Done — the coordinate bridge** (`viewpoint.ts`, `npm run check:viewpoint`). A
point in sheet millimetres converts to a point in the model and back, for any
drawing on any sheet, from the SVG alone; it also emits the `ifc://` URL for that
view. Checked against the building's own dimensions rather than against itself,
on five drawings at two scales — see *A drawing already knows where it is in the
building* below. Nothing is stored or displayed yet: this is the arithmetic the
rest stands on, deliberately proven before any schema or UI was designed.

**Done — hit-testing** (`readDrawingGeometry`, `pickAt`, `npm run check:pick`).
A point in a drawing returns the elements whose linework it is on, ordered by
enclosure then distance, with a tolerance in paper millimetres. Checked by
pointing at every vertex of every element in five drawings and requiring that
element to answer.

**Done — asking from the canvas** (`pointInspect.ts`, `PointPanel.tsx`,
`POST /api/bonsai/at`). Alt+click a sheet and a panel says where the point is in
the building, which elements it is on, and the `ifc://` URL for it. Read-only,
and from the SVG alone, so it answers with Blender closed. It earns its place
without any of the annotation work landing — "which wall is this?" is a question
reviewers ask — and it is the first thing that proves the whole chain through the
real app rather than through a script.

The click-to-millimetres leg needed nothing new: `Board.tsx` already converts a
canvas click with `scene.x / MM_TO_PX` and no origin offset, because *Add to
Sheet* places drawings where you click. A proven conversion, reused.

**A read of the layout file is a read of a two-second-old layout.** Moving a
drawing is written back on an `AUTOSAVE_MS = 2000` debounce, and the probe reads
the layout - so a click in that window is answered about where the drawing used
to be, confidently and in full detail. Nothing about the answer looks wrong,
which is what makes it bad. The route now flushes that board's pending autosave
first (`flushLayoutAutosave`), which only brings forward a write that was
happening anyway. The alternative - reading the live position out of the board's
scene instead of the file - is more correct still and more coupling; worth doing
if anything else ever needs the current position without the file.

**A resized drawing is the same hazard, and now cannot happen.** The editor let a
drawing be stretched like any image; nothing downstream honoured it, but while it
lasted the probe mapped clicks through the rectangle the drawing used to occupy.
`useCollab` now restores the size when the pointer comes up, and the probe
refuses rather than answers if it ever sees one anyway. See *A stretched drawing
is a lie the probe has to refuse* below.

**Done — the markup store** (`redline.ts`, `redlineWriter.ts`,
`npm run check:redline`). A mark drawn over a drawing is written into the
project repo in plane metres, on its own debounce, and comes back on the same
part of the building after the drawing is moved or regenerated at another
scale. Checked by changing the drawing underneath a stored mark rather than by
round-tripping it, since a round trip only proves the conversion agrees with
itself. Nothing is committed: `npm run export:redlines -- <board> --dry-run`
shows what would be written.

Ids are minted as ULIDs in the browser and stamped into `customData`, so they
survive a regroup and sort by when the remark was made; a group converges on
its oldest id, which is what turns several strokes into one remark.

**Done — marks are reprojected, not tracked** (`reprojectBoard`,
`npm run check:markup-store`). A mark's position *and size* on the paper are
derived from its record whenever the drawing's placement might have changed — on
a client update, when the layout file changes, and when a page is opened. So a
drawing dragged across a sheet takes its marks along, and so does one moved by
Bonsai while the board was closed, or by an undo, or by anything else; a scene
that has drifted is correct again the moment someone opens it. Dragging one on
the canvas moves its marks as soon as you let go, without waiting for the sheet
to be written, because reprojection reads the drawing's rectangle off the canvas
when the canvas has moved it.

**Done — a markup scales with its drawing, all of it.** Regenerate a view at
another scale and the marks on it are redrawn at that scale: geometry, stroke
width and type together. Everything with a size is stored in plane metres; only
style with no size in it rides along verbatim. The decision went the other way
first — type specified in paper height is the drafting convention — and watching
half a markup scale while the other half stood still settled it.

This cost three attempts and a near-miss, all three written up below. The
removal rule first treated a mark it could not anchor as a mark that had been
deleted, which left three real records one keystroke from being destroyed. The
first fix for the drift tracked moves by their delta, which held until the first
undo. And the undo turned out to corrupt the placement's own baseline as well,
which made a working reprojection look broken — so `resyncPlacements` heals that
on page open too.

**Done — a mark need not be inside its drawing.** A remark is anchored to the
drawing its marks cover most, not to whatever sits under the corner of the
first one, and geometry outside the printed crop is captured like any other —
see *A projection has a frame; the plane it projects onto does not* below.

Still to come: attribution, sheet-anchored marks, the manual commit action, and
a label typed inside a shape — Excalidraw bound text, which carries `containerId`
rather than a group id and so is filed as a redline of its own rather than part
of the shape's. The schema decisions they were waiting on are made, in
`roadmapping/markup-record.md`: one folder per redline, everything with a size in
plane metres, the Excalidraw element stored verbatim apart from its size and
position, no automatic committing, and identity deferred to the forge with a
share-link path for reviewers who have no account there.

**Not built, and deliberately: marks on references and schedules.** Only a
placement of `kind: "drawing"` can carry a redline - `drawingUnder` skips
everything else, which is also why Alt+click answers *no drawing is under that
point* over a reference. Looked at in December 2026 and parked; the finding is
worth keeping because the two cases are nothing alike.

A **reference** is three different things wearing one `data-type`, and that is
the finding worth keeping:

1. **A projection from this project's model.**
   `references/DETAIL - PLAN - HANGING SHELF .svg` carries `ifc:plane`,
   `ifc:matrix3`, `ifc:guid` and a `data-scale` of 6"=1'-0". Geometrically it is
   a drawing like any other, and the existing machinery would follow it through
   moves and rescales.
2. **A projection printed from another IFC entirely** - a detail borrowed from a
   different project. Its plane is in that model's world coordinates and its
   guids name that model's entities, so a mark on it is anchored to a building
   this project does not contain. The arithmetic still works; the meaning is the
   problem. *Two models in a project, and which one a redline means* below is
   about choosing between two files that are **both in the project**, and the
   mechanism it settles on deliberately ignores any model that is not one of
   them, because the value arrives over HTTP and reaches `readFileSync`. A
   foreign reference is the case where the right answer is a file nobody has.
   Guids being globally unique means a wrong model yields *nothing* rather than
   a false match, so nothing silently misreports - but a redline whose anchor
   can never be resolved is a different kind of record from one whose anchor
   can, and that probably wants saying on its face rather than being discovered
   when someone tries to open it.
3. **A plain SVG with no `ifc:` anything** - drawn in Inkscape, scanned, taken
   from a manufacturer. Nothing to anchor to at all, exactly like a schedule.

So **`data-type` predicts nothing about what a mark on it can mean.** The file
does, and the test already exists: `readDrawingView` returns null for anything
without a usable plane and matrix, which is how `drawingUnder` would decide if
it were not short-circuiting on `kind` first. Capability belongs to the file;
the placement's category is a label Bonsai wrote for its own reasons.

Which also means one fallback covers more than it looked: a placement-anchored
mark - offset from the top-left corner in the document's own millimetres - is
what a schedule needs *and* what a dumb reference needs, and the same code
would serve a drawing whose SVG turns out to be unparseable.

A **schedule** is not. `schedules/DOOR SCHEDULE.svg` has no plane, no matrix and
no guid - a table at a declared 384.6 x 51.8 mm. There is nothing in the
building to anchor to, so the only honest anchor is the placement itself: an
offset from the document's top-left corner in the document's own millimetres.
That makes a mark follow a schedule moved on the sheet, and stay on the row it
was put on when rows are added below, because the offset is from the corner
rather than a fraction of the box. A schedule regenerated at a different type
size would leave the mark at the same millimetre rather than the same cell,
which is as good as it gets without parsing the table.

Two things either case would have to solve:

- **Identity is weaker than a drawing's.** Bonsai writes
  `data-document = str(document.id())` - an IFC step id, not a GlobalId - and
  IfcOpenShell reuses the id of a deleted entity, which is the exact instability
  the drawing path escaped by anchoring to the GlobalId. The stabler key for a
  document is its file path, which `parseLayout` already resolves.
- **`PlacementKind` does not know about schedules.** Bonsai writes
  `data-type = document.Scope.lower()`, so one arrives as `"other"`. And
  `drawingSizes` overrides the rectangle only for `kind === "drawing"`, so a
  regenerated schedule or reference keeps a stale box on the canvas - the bug
  class fixed for drawings, still live for both of these.

One thing that doc turns up which is this codebase's problem rather than the
schema's: `author` cannot be filled in honestly today. The gate is
one shared password and usernames are self-declared presence labels, so every
mark is a guest's until forge login lands.

### BCF

Once redlines are anchored, export and import them as BCF topics. `src/bcf` in
IfcOpenShell is a working Python implementation to read the semantics off. This
is what makes SketchSpace interoperable with BIMcollab, Solibri, Revizto and
Bonsai's own BCF module, rather than a private format.

### Live bridge to Bonsai

The connection exists now (`bonsaiBridge.ts`): SketchSpace joins Bonsai's
socket.io server on `/web`, found through `running_pid.json`, and Blender is kept
connected by Bonsai's own *Keep Web Connection* preference. It carries template
values (below), the edits made to them, and taking a drawing off a sheet or
putting it back - each applied in Blender as an operator, so Ctrl+Z there
undoes it. Still to ride on it: replacing manual `import:sheets` -
`sourcePage: "drawings"` already answers with the sheet and drawing lists - and
selecting an element in Blender from a redline, which needs its own request in
the `sheets` handler.

**Done — redlines on screen in Bonsai** (`redlineProjection.ts`,
`redlineFeed.ts`, and a `RedlineDecorator` in Bonsai's `decoration.py`). A mark
drawn in SketchSpace appears over the drawing in Blender's viewport, in camera
view, in the colour it was drawn in. The Bonsai half is a `setRedlines` case in
`handle_sheets_operator` and a decorator with no Blender object behind it; the
SketchSpace half projects each record into world-metre polylines keyed by the
drawing's GlobalId and pushes them on the same trigger as a redline write.

The unit split is the whole design: **geometry in world metres, pen widths and
type sizes in paper millimetres**, the paper scale taken from the drawing's own
`ifc:matrix3` rather than from any sheet rectangle. Blender does no plane
arithmetic at all - it receives coordinates it can draw. The projection is a
pure module for that reason, so `npm run check:redline` exercises it with no
password, no port and no Blender: moving the drawing on the sheet changes
nothing in the model, redrawing it at another scale changes nothing either, and
the pen halves, because a pen is paper.

**Arrowheads came next, and cost nothing in Bonsai.** The head *type* was
already in each record - a mark keeps its element verbatim apart from the things
that cannot be - so only its length had to be added, in plane metres beside
`stroke` and `font`. A head becomes polyline geometry of its own, which the
decorator already knows how to draw: barbed heads open, triangle, diamond and
round heads closed, a filled one necessarily an outline, and an unrecognised one
left off with the shaft still drawn. A record written before the length was
stored falls back to a paper-sized head, the same way one written before pens
scaled falls back to the element's pixel width.

**Images are drawn as pictures, which did cost a Bonsai change.** Unlike
arrowheads, filling a box needs new drawing machinery rather than more polyline:
a `GPUTexture` from the file, the `IMAGE_COLOR` builtin shader - chosen over
plain `IMAGE` because it multiplies by a colour uniform, which is where the
reviewer's opacity goes - alpha blending, and two triangles rather than a fan,
which is deprecated on some backends. An unreadable file falls back to the
outline of the same quad.

The transport decision came first and is worth the asymmetry: not base64 through
socket.io, where a site photo is megabytes on a queue meant for small operator
payloads, but a file path - which is honest because Bonsai's server binds
`127.0.0.1`, so SketchSpace and Blender are necessarily on the same machine. The
path has to be one the project repo can offer, which the server's data directory
is not, hence the copy. Worth doing on its own terms: a record that references
bytes it does not carry is not a record.

The datablock question was the one to get right: `bpy.data.images.load()` makes
an ID that shows in the outliner. Holding it only in a Python dict leaves its
user count at zero, so Blender drops it on save or reload and the "nothing is
written to your file" promise holds - by arrangement, so it is a comment in
`RedlineImages` rather than in someone's memory. The image has to be *kept*
rather than released, though: the texture belongs to the image, and freeing the
one invalidates the other.

**Corner order is the bug that looks like a working feature.** A quad has to
carry its corners in the canvas's own order - top-left, top-right,
bottom-right, bottom-left - because the drawing plane's v axis may run either
way against the sheet's. A renderer that derived its own corners from a
bounding box would show the picture upside down or mirrored on some drawings and
correctly on others, which is indistinguishable from a working feature until
someone opens the wrong drawing. The check asserts the first corner is the
anchor and the third is diagonally opposite it; counting four corners would have
passed either way.

**`bpy.data.images.load` succeeds on a file it could not decode.** It returns an
image of size 0 and logs the reason, and handing that to
`gpu.texture.from_image` crashes Blender with an access violation - not an
exception any `except` can catch. Found by feeding it a truncated PNG in a
headless run, which is exactly the case to expect: a redline image comes from
outside, and a half-synced or clipped file is ordinary. Guard on `image.size`
before making a texture. The same call also crashes in `--background`, where the
gpu module is uninitialised, so `bpy.app.background` is refused up front: a draw
handler never runs headless, but a script forcing a redraw would have taken
Blender down.

**A rebuilt `dist/` does nothing for a server already running.** Images did not
appear in the viewport, and the Blender half was not at fault - it had never
been sent an image shape. The server process had started at 18:44 and
`dist/server/redlineWriter.js` was rebuilt at 19:00, so Node was still running
the module it loaded at startup, from before the copying existed. The tell was
on disk rather than in the logs: a record with a valid `fileId` and no `images/`
folder beside it, and *no* warning anywhere, because the code that would have
warned was not in the process. Compare the process's `CreationDate` with the
build's mtime before debugging anything else. This is the same shape as
Bonsai's web server outliving the Blender that started it.

**A push replaces the pictures too.** `RedlineOverlays.replace` lets go of any
texture no remaining overlay refers to, rather than keeping it for the session:
a reviewer deleting and repasting images would otherwise accumulate every one of
them in memory until the file was closed.

Nothing is written to the IFC and no undo step is left: a redline is a remark
*about* the model, held by whoever is reviewing, and promoting one into an
`IfcAnnotation` is a separate and deliberate act. Display is advisory - a Bonsai
without the handler never answers, which is logged once and then dropped, and
nothing is inconsistent as a result, because the records are the truth and the
viewport is a view of them.

Worth upstreaming separately: `drawings_data` currently sends only `{name, path}`.
Adding the GlobalId is a two-line change and obviously useful to any consumer.

**Editing view-title and titleblock values from SketchSpace** rides on this, and
is why the bridge is the long-term source for those values, not the file:

1. **Done - read values from the saved IFC** (`ifcValues.ts`). View-only; works
   with Blender closed, which is how most reviewers will see a board.
2. **Done - the bridge sends the same values live** (`bonsaiBridge.ts`).
   Bonsai's `sourcePage: "sheets"` handler answers `getTemplateValues` with
   `SheetBuilder.get_template_values`, in the same shape as the file reader,
   and those values win while Blender is connected. Lives on Ryan's Bonsai
   build branch; still to be offered upstream.
3. **Done - edits go to Bonsai, never the file** (`bonsaiEdit.ts`). Select a
   view-title or a titleblock and its template's fields are boxes to type in;
   saving sends them to the Blender holding that model, which calls its own
   operations - `rename_sheet`, `update_drawing_name`, `rename_reference` - so
   the layout, the SVG and the model move together. A write to the `.ifc` would
   be invisible to Blender and lost on its next save. Fields are shown but not
   offered when no Blender is connected, and a field Bonsai cannot write says
   why. Each save is one Bonsai operator, so it is one step in Blender's undo
   history. The sheet's site and building, and their names and addresses, are
   editable too. Still to come: fields that are not text at all (a scale is the
   camera's).
4. **Done - deleting a drawing takes it off the sheet** (`scheduleSheetRemovals`).
   The layout is what places a drawing, so a delete that stopped here was
   undone by the next sync. Bonsai removes the sheet's reference and the group;
   the drawing itself, and any other sheet placing it, are untouched. Undo puts
   it back where it was, with the view number it had - and only what SketchSpace
   removed, because an element alive that the layout does not place is also what
   a removal made in Bonsai looks like for a moment.
5. **Done - adding to a sheet** (`AddDrawing.tsx`, *Add to Sheet…*). The model's
   drawings, schedules and references, filtered by typing; the click that
   follows says where it goes. Bonsai places it, reusing the request undo uses -
   which is why placing at an arbitrary point was already solved. The editor has
   no hook for adding a canvas context-menu item (`getContextMenuItems` is a
   hardcoded list and `contextMenu` is internal `AppState`), so this went in the
   main menu we already compose rather than behind a patch to the vendored
   editor. Schedules and references cost almost nothing beyond the listing: a
   sheet places all three as a `<g>` with an `<image>`, and the only differences
   are which Bonsai builder draws it and that a document, having no GlobalId, is
   named by its file.

### An ElementTree element that was found is still falsy

`group.find(foreground) or group.find(content)` looks like a fallback and is a
bug: an `<image>` has no child elements, and `Element.__bool__` is `len(self) !=
0`, so the element it *did* find is discarded and the second `find` runs anyway
(giving `None`, since a drawing has no `content`). Python 3.12 warns about it;
nothing else does.

This shipped inside the change that taught `_move_group_to` about schedules, and
the symptom was that placements stopped landing where they were clicked — they
sat at the next free spot Bonsai's own layout chose, with nothing said. Two
lessons, not one: use `is None` for every `find`, and **a position asked for and
not applied has to be reported** (`add_to_sheet` now answers `moved`), because a
silent fallback to somewhere plausible is indistinguishable from working.

### A sheet is a model and a file, and only one of them is undoable

Both halves came apart in one afternoon. Drawings deleted in SketchSpace were
taken off their sheets — reference out of the model, group out of the layout,
which is right. Then Blender was restarted without the IFC having been saved, so
the model went back to the last save and placed three drawings again. The layout
files are not in the IFC and did not come back: Bonsai listed three drawings, the
sheets were empty, and nothing anywhere said the two disagreed.

Reopening a model rolls back the model and never the files. So the layout has to
be reconciled against the reopened model in **both** directions, and
`restore_all_moved_files` now does: `remove_unreferenced_groups` takes out groups
the model cannot account for, and `restore_unplaced_references` puts back groups
for references that have none. Removals run first, so a group merely in the wrong
place is not counted twice. What goes back lands at the next free spot — where it
sat is not recoverable, because the group that knew is the thing that went.

The empty direction is the harder one to notice, which is why it went unreported
for two hours: a stray drawing looks wrong, and an empty sheet looks like a sheet.

### A layout can be read while Bonsai is writing it

ElementTree's `tree.write` truncates the file and then fills it, so a watcher
reading on the first change event can catch it empty — `has no <svg> root` in the
log. `parseLayout` now retries a few times while the text does not end in
`</svg>`, blocking, because every caller is synchronous and the writer is another
process. It mattered more than it looked: a layout that fails to parse is a
layout that places nothing, which is the same shape as every group having been
deleted.

### Finding where startup time goes

`boards adopted in 324.5s` was true for weeks and never once said which of
sixty-five layouts spent it, so every follow-up question needed a new build. The
log now answers it without one:

- **Each deferred job is named and timed.** `runSoon` takes `{label, run}` rather
  than a bare function, reports anything over a second as it happens, and prints
  a ranked summary when the queue drains.
- **The two inline passes are timed**, since they run before any job and are
  invisible to a per-job breakdown: reading every adopted layout's drawing sizes,
  and priming template values out of the IFCs.
- **A lag watchdog names what blocked the loop.** Everything here is
  synchronous, so a "hang" is one job holding the loop. A 500ms timer that fires
  late by more than 1.5s measures that for nothing.
- **`scanLayouts` counts its own cost.** It runs `LIKE '%"bonsai"%'` over every
  page's whole element array and `JSON.parse`s each row, and it is called once
  per resync *as well as* once per rescan — so at startup it runs once per layout
  adopted, which is quadratic in sheets. Whether that is where the time goes is
  now a line in the log rather than an argument.

One lesson from writing it: the watchdog reported every stall as "no job in
flight" until it was actually run. Jobs are synchronous, so a job that blocks for
five seconds has already cleared its label before the timer gets a turn. It now
also remembers the job that *just* finished and whether it overlapped the stall.
A print statement nobody has watched print is not instrumentation.

Ruled out while looking: the `</svg>` retry in `parseLayout` costs nothing here —
all 65 layouts end correctly, so it never fires, and parsing every one of them
takes 0.06s in total.

### What it found: every open of a Dropbox file costs 135ms when cold

The first run with the instrumentation answered it outright. A cold start and a
warm one, same code, same work:

| | cold | warm |
| --- | --- | --- |
| `drawing size checks` — 245 reads | **28.0s** | **0.1s** |
| adoption job queue, 67 jobs | 13.1s | 4.7s |
| `boards adopted` | **43.1s** | **5.7s** |
| `scanLayouts`, ~69 calls over 4554 page rows | 0.4s | 0.4s |

So `scanLayouts` calling itself once per job — the obvious suspect, and the one
guessed first — is 0.4 of 43 seconds. The quadratic shape is real and does not
matter at this size.

The cost is `intrinsicSizeMm`, which reads the first 8KB of each drawing to find
its width and height. That is deliberately cheap work, and it was 28 seconds,
because **the cost is per `open` and every project file is a Dropbox
placeholder**. Measured directly, on files not touched this session:

| | mean per open | median | p95 |
| --- | --- | --- | --- |
| cold, inside Dropbox (`ReparsePoint`) | **135ms** | 84ms | 683ms |
| cold, plain NTFS on `C:` | **0.80ms** | 0.76ms | 1.2ms |
| warm, either | ~0.1–0.5ms | | |

169x, and it explains the variance that made this hard to pin down: three
restarts in a row went 324s, 47s, 24s as the cache warmed. A startup does 526 of
these reads — 245 in the size pass, 281 in the resync jobs.

`stat` is not affected nearly as much: 0.5–0.7ms cold against 17–18ms for
`open`+read on the same directory. So a size cache keyed on mtime and size pays
off, because validating an entry is ~30x cheaper than rebuilding it.

### And the fix: stat instead of open

`drawingSizes.ts` caches each drawing's declared size against the file's mtime
and size, in memory and in `<dataDir>/drawing-sizes.json`, so a restart starts
warm rather than rebuilding what has not changed. `intrinsicSizeMm` stays the
plain reader and is now only called on a miss; `layoutSync` goes through
`drawingSizeMm`.

The startup then pays one stat per drawing (0.5-0.7ms cold) instead of one open
(17-135ms cold), which is the whole of the 28 seconds. A drawing regenerated at a
new size changes mtime, so it is measured again; a file that cannot be measured is
remembered as unmeasurable so it is not reopened every pass; a missing file caches
nothing. The cache lives in the data directory, which is outside Dropbox, so it is
not itself behind the filter driver.

The one way it can be wrong: a drawing whose dimensions change while its mtime
*and* byte size stay identical. Bonsai rewrites the file when it regenerates one,
so mtime moves. Worst case is a stale box until the next real change, and deleting
the cache file resets it.

`drawing size checks` now reports `N cached, M read`, so whether it is working is
a line in the log rather than a claim here.

Two lessons beyond the numbers. **The counter has to be zeroed by the pass that
reports it** — the first version was global, so a pass that made 245 reads
reported 569 of them, having swept up the resync jobs' reads too. And **a
guessed hot path is worth nothing**: the only reason this took an afternoon
rather than a week was measuring the phases rather than reasoning about them.

### The work that never went through the job runner

With the size checks cached, a cold start still took 198.8s, and the queue said
something impossible: `67 job(s) in 191.4s`, slowest job 0.9s. Sixty-seven jobs
of under a second cannot take three minutes. The time was between them, and the
watchdog had it - blocks of 27.5s, 22.1s, 35.8s and 78.4s.

Two paths did their work in a plain loop outside the runner:

- **Template values arriving.** `onLayoutValuesChanged` resynced every layout that
  uses the model, in one tick. A model covers a dozen sheets, several models land
  during a cold start, and the loop never yielded.
- **The directory watcher**, which called `reconcileDirectory` and then
  `refreshWatches` back to back in one debounced callback. That is also why
  `scanLayouts` went from 69 calls to 339, and why passes with nothing to adopt
  kept appearing in the log.

Both now go through `runSoon`, one item per tick, named and timed like everything
else. **This does not make the work shorter** - roughly three minutes of resyncing
is still three minutes - it stops it being three minutes during which nothing is
served. To actually shrink it, the next lever is why one resync costs ~1s: that is
`syncPageWithLayout` re-reading and re-hashing whole drawings, which the size cache
deliberately does not touch.

And two corrections to the instrumentation itself, both of which had been quietly
misreporting:

- **The watchdog blamed the wrong job.** It named anything that finished within the
  whole stall, so a 78s block accused whatever job ended in the last 78 seconds -
  confident, specific and wrong. A job that blocks the loop itself clears its label
  when it finally returns, which is the *end* of the stall, so the only real suspect
  is one that ended within a tick of the report. Anything older gets "no job in
  flight", which is the more useful answer anyway: the loop was held by something
  outside the queue, which is exactly what was happening here.
- **The second counter was never zeroed.** The pass reports head reads and cache
  hits; only the head reads were reset beforehand, so a pass with nothing to adopt
  reported "401 cached" that belonged to the jobs. The same mistake as the first
  time, in the counter sitting next to it. Zero them together or not at all.

### 1821 MB read to look at five bytes

With the loops queued, a cold start was 14.1s, of which **5.7s was before the port
answered** - the part a browser spends waiting on nothing. It was one synchronous
block, and it was `migrateDataUrlAssets`, which runs before `listen`:

```ts
const head = readFileSync(full).subarray(0, 5).toString("latin1");
```

The comment above it said "cheap probe". It reads the whole file and then takes
five bytes: 1476 assets, **1821 MB**, 4.48s, on every single startup, to discover
what five bytes would have said in 0.88s.

Fixed twice over. It reads five bytes now, and it records that it has run in
`<dataDir>/.assets-migrated`, so after the first pass it does not read at all.
That is safe because nothing writes a data URL any anymore - `storeAsset` writes
raw bytes - and the migration is by definition one-time. The trade-off is real and
deliberate: a backup old enough to contain data URLs, restored after the marker
exists, will not be migrated. Deleting the marker forces another pass, and the
file says so.

Worth naming the general shape, because it is not specific to assets: **a comment
claiming something is cheap is not a measurement.** This one had been wrong for as
long as it had been there, in the one function guaranteed to run before the server
can answer anything.

The remaining pre-adoption block is the watch pass itself, 6.4s of which the timed
passes inside it accounted for only 2.7s - drawing sizes 0.7s, priming values 2.0s.
It now prints its own breakdown (scan, layout dirs, asset dirs, adopt) when it
takes over a second, because ~3.7s was going somewhere unmeasured: 65 layout reads
and hashes, and about a hundred filesystem watchers on Dropbox paths.

### And the drawings themselves: 21 MB a sheet, for the same answer

With the pre-listen work gone, a cold start's remaining cost was single syncs
taking seconds - `sync A750 - ADA RESTROOM PLAN AND ELEVATIONS.svg took 17.6s`,
against 0.0s for that same job warm. `storeLinkedSvg` reads the whole drawing,
reads every image it links to, base64s those into it, hashes the result and writes
the asset. A750 is 14 files and 21.2 MB; A500 is 19 files and 3.1 MB. The asset is
named after its own hash, so when nothing has changed all of that work writes the
same file back over itself.

`linkedAssets.ts` caches the produced fileId against **every file that went into
it** - the drawing and each inlined image. A hit costs one stat per dependency,
~0.5ms each, instead of opening them cold at ~135ms.

The nested list is the interesting part of the design. It comes from reading the
drawing, so the first pass per drawing still pays in full and records what it
depended on; `inlineNestedImages` now returns the paths it read for exactly this.
Keying on the drawing alone would have been simpler and wrong: a redrawn underlay
leaves the drawing's own mtime untouched, and the symptom would have been a stale
image on the sheet with nothing in the log to explain it. That case is the one the
test exists for.

View-titles are deliberately not cached. They are templates filled from model
values, so their output depends on more than the files, and they are a few KB each.
`rendererFor` returns undefined for everything else, which is what the cache keys
off.

### Three more things off the critical path

A cold start after a reboot, with the caches doing their job (`245 cached, 0
read`; `842 cached, 1413 MB not read`), still took 98.1s to adopt, with no single
job over 0.5s. So again: not the jobs.

- **Creating the asset-directory watchers was 6542ms** - about thirty `watch()`
  calls against Dropbox paths, the largest measured item left, and it sat right
  after the port opened. Queued now, one directory per tick. A change arriving in
  the second before its watcher exists is caught by the thirty-second sweep.
- **The sweeps piled up.** Seven directory watchers and a thirty-second interval,
  and after a reboot Dropbox touches everything: `scanLayouts ran 295x over 19470
  page row(s)` against 71x when quiet. Every sweep sees the same directories, so
  all but one is waste. `scheduleRefresh` keeps at most one pending.
- **The watchdog was still naming innocent jobs**, and this is the third time it
  has needed correcting. Node drains the immediate queue before it runs timers, so
  after a stall the watchdog fires *after* the next batch of fast jobs, and blames
  whichever one just finished. It reported "blocked for 20.0s during reconcile
  Bonsai/layouts" for a reconcile the queue had timed at under half a second -
  and there was no `slow:` line for it, which is what gave it away. A job now has
  to have ended just now **and** to have run for at least half the stall, and it
  reports how much of the stall it accounts for.

The general lesson is about instrumentation, not layouts. Each of the three
attribution bugs read as a confident, specific answer, and each sent me looking in
the wrong place for a while. **A measurement that can be wrong should be built so
its wrongness is visible** - here, by cross-checking one source against another:
the job timings contradicted the watchdog, and that contradiction was the finding.

### The sweep that re-read every layout, every thirty seconds

Queueing the asset-directory watchers took adoption from 98.1s to 23.3s, and then
showed that **queueing them** still cost 3479ms. `assetDirsOf` calls `parseLayout`,
so the sweep read and re-parsed all sixty-five layouts to find out which
directories to watch. The give-away was the next sweep:

    watch pass took 1.6s: ... asset dirs queued 1581ms ... for 0 layout(s)

(That field is called `asset dir jobs` now: once the discovery moved into the
queue it measures building the jobs, not doing the work.)

Nothing to adopt, and still 1.58s - on a thirty-second timer, forever. A far
better candidate for the hangs felt mid-session than anything at startup.

`parseLayout` now memoises against the file's mtime and size, which fixes all eight
call sites rather than this one. Sharing the object is safe because nothing mutates
a parsed layout: no caller sorts, pushes to, or assigns into `placements`. That was
checked rather than assumed, and it is worth keeping true - copy before mutating.

It does not help the first pass, and the comment says so: the adopt loop seeds its
change hash with its own `readFileSync`, which does not go through `parseLayout`, so
a newly adopted layout is still read twice. Left alone until a measurement says
otherwise.

On Dropbox: pausing sync would remove the *contention* and give a clean baseline,
which is worth knowing, but it would not remove the per-open cost. The project files
are `ReparsePoint` placeholders, so every open goes through the filter driver whether
sync is running or not - that is the 135ms against 0.80ms measured earlier, and it is
inherent to the files living there.

### How much of it is Dropbox: about half

Same build, same caches, one run with Dropbox running and one without:

| | Dropbox on | Dropbox off |
| --- | --- | --- |
| `boards adopted` | 23.3s | **12.3s** |
| adoption queue, 101 jobs | 14.4s | **5.9s** |
| watch pass | 3.8s | 2.8s |
| `asset dirs queued` (now `asset dir jobs`) | 3479ms | 2165ms |

So roughly eleven of those twenty-three seconds is Dropbox contention, and no
amount of caching reaches it. Worth knowing where the ceiling is.

Note that pausing Dropbox does not remove the *per-open* cost either - the project
files are `ReparsePoint` placeholders, so the filter driver is in the path whether
sync is running or not. What the comparison isolates is contention, not the driver.

The `parseLayout` memo also showed up here by absence: only one `watch pass` line
in the whole run. That line prints only above a second, so the repeat sweeps -
1581ms each, every thirty seconds - are now under it and silent.

### Finding the asset directories meant parsing every layout

Queueing the `watch()` calls left the *discovery* inline, and discovery is
`assetDirsOf`, which parses the layout. So the critical path still read all
sixty-five layouts to learn which directories to watch: 2154ms with Dropbox off,
3479ms with it on, and by then the largest single item left before the queue
starts.

Now one job per layout, each a parse and a handful of watches, tagged with its
layout so an opened sheet brings its own directories forward too.

It opens a window the inline version did not have. A directory watched by one
layout's job can fire before another layout sharing it has registered, so that
second layout misses that one change. Seconds wide, covered by the thirty-second
sweep, and written in the code so the next person does not have to work it out.

### Opening a sheet should not wait for the other sixty-four

Everything above made the work cheaper. This makes it happen in a useful order.

A startup queues work for every layout of every project - sixty-five across seven
here - and someone opening one sheet waited behind all of it. `prioritiseLayout`
moves that layout's pending jobs to the front of every queue still draining, and
`collab` calls it when a page is joined, after the ack so the client is not waiting
on it. Jobs carry an optional `layout` for exactly this.

Relative order among the promoted jobs is kept - a reconcile before a resync is not
the same as the reverse - which is why the loop walks backwards and unshifts.
Several queues can be in flight at once (adoption, values arriving, a directory
changing), so all of them are searched.

What it does not do is make the total shorter. The other sixty-four sheets still
get their work; it just happens after the one being looked at.

### Renaming a sheet lost the Blender that renamed it

Editing a titleblock's Identification and pressing Enter left the panel showing
field names with every value blank. Two suspects were wrong before the right one:
`_find_target` is deterministic for a titleblock so it cannot resolve to the wrong
view, and the inputs do fall back to the fetched value. A log line either side of
the branch settled it in one attempt:

    fields for A1000 - FLOOR  SITE PLAN/titleblock: no Blender has
      D:\...\layouts\A1000 - FLOOR  SITE PLAN.svg open

Editing the Identification **renames the sheet**, which moves its layout file.
The panel follows Bonsai's new path - that was fixed earlier - but
`liveValuesFor` matches a live Blender by finding the layout in the sheet list it
last sent, and that list still holds the old name. So the new name matched nothing,
`fieldsFor` fell back to the saved file, and the saved file knows nothing under the
new name either: every field read-only and empty, which reads exactly like a fault.

`liveSourceForLayout` now falls back to the single Blender with that project
directory open, since a rename moves the layout within the same folder and the
model that renamed it is the one the next edit belongs to. When several models
share the folder - project folders hold merged copies and exports - it still
refuses, because sending an edit into the wrong model is worse than a read-only
panel.

Two things worth keeping. The read-only fallback is **indistinguishable from a
bug** on screen, so it now says so in the log; a state that looks like a fault
should announce itself. And the two diagnostics were written to tell apart the two
ways the panel can look empty - no live Blender, versus a live Blender answering
with nothing - which is what made one attempt enough.

### Bonsai's web server outlives the Blender that started it

Everything read-only in Blender 5.1, editable in 5.2, same sheet. The reason had
nothing to do with the versions:

| | started | from |
| --- | --- | --- |
| the relay (`python.exe`) | 12:15 | Blender **5.2**'s interpreter |
| Blender | 19:51 | **5.1** |

5.2 had been closed for hours and its web server was still running, so 5.1 found
it in `running_pid.json` and reused it. SketchSpace connected, reported success,
and sent `getTemplateValues` into a queue whose `check_operator_queue` timer had
died with the Blender that owned it. No live values, so `fieldsFor` fell back to
the saved file: values visible, every field read-only.

The tell is a relay whose creation time predates the Blender you are using, or a
`python.exe` whose path points at a different Blender's interpreter. Killing it is
the fix; Bonsai starts a fresh one within about ten seconds.

The bridge had noticed all along - "is not answering sheet template requests" was
in the log, at 19:49:54. It just said it where nobody was looking, while the panel
said "Open this model in Blender to edit these values", which is both wrong and
confusing when Blender is open. `whyNoLiveValues` now puts the real reason in the
panel's note.

That is the same lesson as the watchdog and the read-only fallback, for the third
time: **a fault that is detected but only logged is, from the outside,
indistinguishable from the tool simply not doing that.** If the code knows why,
say it where the person is looking.

### The panel's three empty states, and the churn behind them

Read-only values can mean three different things, and they need three different
things done. Until now they all said "Open this model in Blender to edit these
values", which is wrong in two of them:

| what is true | what to do |
| --- | --- |
| no Blender has this model open | open it |
| a web server answers, no Blender behind it | restart the web connection - it outlived its Blender |
| no web server at all | Properties → Scene → Collaboration → Web UI → Connect/Start |

The third is the state Bonsai is left in whenever its server stops: a Blender
sitting right there with the model loaded and nothing listening. It is only
reported when some port was listed, so a machine that has never run Bonsai is not
told its web server is missing.

**And the churn.** Bonsai is polled every three seconds and the answer compared
with the last, so an unchanged model should cost nothing - `setLiveValues` returns
early when the payloads match. It never matches: ten layouts are resynced every
poll, for ever, and `scanLayouts` reads 750 page rows each time. Reading the
payload builder found nothing obviously unstable (the git revisions come from tags
and commit dates; `north` is fixed), so rather than guess again the server now
says which field moved - throttled to once a minute, because the case worth
reporting is exactly the one that would otherwise log endlessly.

That is the same move that found every other cause here: when reading has already
failed twice, make the next run answer it.

### An href is XML before it is a path

`resolveHref` URL-decoded an href and resolved it. It never decoded XML character
references, so a drawing whose name contains a character Bonsai escaped came out
as a path nothing matches: the file is `PARTITION - W4AØF AND W6AØF - HEAD.svg`,
the layout says `PARTITION - W4A&#216;F AND W6A&#216;F - HEAD.svg`, and `&#216;`
is simply how XML spells `Ø`. Any conformant reader has to decode it, so this was
ours, not Bonsai's.

Ten drawings across five projects were silently absent from their A800 sheets.
Nobody had reported a gap on the paper - it was found by a counter added for an
unrelated performance question, which reported `10 missing` while measuring how
many drawings a startup reads. Instrumentation earns its keep in ways it was not
built for.

Now decoded XML-first, then URL: an href can carry both, and `..%5Cdrawings%5CW4A&#216;F%20-%20HEAD.svg` is a real shape. Unknown and malformed references are
left alone rather than mangled, because a filename may legitimately contain an
ampersand. The writer never rewrites hrefs - it edits transforms and coordinates
by string surgery - so there is no round trip that could turn `&#216;` into a
literal `Ø` in the file.

Rejected: turning on entity processing in the `XMLParser` options. It would fix
this and change how every attribute and text node of every layout parses, which
is far too broad a blast radius for a path-resolution bug.

### A drawing already knows where it is in the building

Every view group Bonsai writes carries its own projection, so turning a point on
a sheet into a point in the model needs no IFC, no Blender and no running
anything - which matters, because that is how most reviewers will have it.

```
<g ifc:name="Elevation DETAIL 1" class="section ... scale-4"
   ifc:plane="[[1,0,0,0],[0,0,-1,1.323589],[0,1,0,0],[0,0,0,1]]"
   ifc:matrix3="[[250,0,-978.444778],[0,250,624.793036],[0,0,1]]">
```

`matrix3` is the 2D affine from model metres to the drawing's user units - the
250 is millimetres per metre at 1:4, which `scale-4` and `data-scale` on the same
file also say - and `plane` lifts the flat result back into the model. Paper to
building is the inverse of the first, then the second, **with a sign flip
between them** because SVG's y axis points down. The flip is not a guess:
`ifcopenshell/draw.py` does `xyzw[1] *= -1.0` reading its own output back, and
`viewpoint.ts` is a transcription of that. Get it wrong and every x check still
passes while the wall hangs ten feet below the floor - which is exactly how it
was missed the first time. `drawingPointToModel` takes a `depth` argument for the
same reason `draw.py` has one: projecting a point at 0 and again at -100 is how
you cast a ray to find out which element was clicked.

Two things that cost real time:

**The root `viewBox` is a crop, not the extent of the content.** Product
coordinates are in `matrix3` space and routinely run far outside it - on
`DETAIL 1` the linework spans y -417..1852 while the viewBox is 0..170, because
the file holds the whole view and the frame shows 0.65 m of it. So geometry
off-frame is normal and only *marks* get a bounds test. A point exactly on the
border divides out to 1 plus a float error's worth, which is why that test needs
an epsilon: without one a mark snapped to the edge of a drawing reads as
belonging to the sheet.

**The model is in feet and none of this cares.** `calculate_unit_scale` returns
0.3048 for the troubleshooting project, but `plane` and `matrix3` are written in
metres, so the chain yields metres whatever the project unit is. The unit only
matters when comparing against a placement read from the IFC - which is how the
numbers below were established in the first place.

`npm run check:viewpoint <layout.svg> [drawing]` asserts the result against the
building rather than against itself. In the troubleshooting model every element
on `DETAIL 1` has its placement origin at 14 ft, and all five come back at
4.2672 m from a drawing that records none of that; the window starts at its own
1.000 m sill, and the walls are 3.048 m tall the right way up. It passes on five
drawings across two sheets - two details at 3"=1'-0" and three views at
1/4"=1'-0" - and on a tutorial project's plan and section, which is a different
model at a third scale with 63 and 69 elements. A plan is the better check than
an elevation: all 34 elements land on
z = 1.600, the cut height, with depth off the plane of exactly zero, and the
walls reach the same 14 ft face the elevation found. Different view, same
building.

**Hit-testing is 2D here, and exact.** Every Bonsai drawing checked uses only
`M`, `L` and `Z` - 1,900 paths across a detail, a plan and a section, no curves
at all - so point-to-segment distance is the true distance to the drawn line, not
an approximation of one. `pickAt` orders by what a person pointing at something
means: anything the point is inside first, then nearest. `draw.py` does the same
job in 3D by projecting the point at two depths and asking the spatial tree what
lies between (`tree.select_ray`), which is better about what is in front of what
and needs the IFC open; the drawing already records which element drew each line,
so the 2D answer is in the file.

A bounding box is not a shape, and the first version of the probe used one: it
claimed four elements for a point that turned out to be 5 mm of paper from the
nearest line, in open space. The section plane's box is worse - it covers the
whole drawing, so it claimed every point - and the fix was not to special-case it
but to measure properly, after which it drops out on its own. Where four elements
*do* answer, as at the window head meeting the wall face, they are all within
0.01 mm and the distances say so.

The tolerance is in paper millimetres rather than model units, so a click means
the same size of gesture on a 1:4 detail as on a 1:50 plan. One mm of paper is
4 mm of building on one and 50 mm on the other, and the person is pointing at
paper.

Nothing in any real drawing exercises the closed-subpath branch: the handful of
`Z`s all sit outside the product groups. `npm run check:pick` covers it on a
square - a poor substitute for a building, and the only way to find out whether a
ring's closing segment is counted and whether a point in a filled region reports
as inside rather than as 5 mm from an edge.

The camera falls out of the same matrices. `plane`'s columns are its axes, the
view direction is -z, and BCF's `ViewToWorldScale` is the viewBox height over the
scale factor: 170.24 units at 250 per metre shows 0.681 m. "Up is +Z" is true of
an elevation and false of a plan, where up is north on the paper, so the check is
that the axes are unit length and square to each other.

### Two models in a project, and which one a redline means

The troubleshooting project tracks `SketchSpace Troubleshooting.ifc` and
`testy.ifc` side by side, so "the model beside the layouts" is not a single
thing. Picking by filename would work on this project and be wrong on the next
one, and which model a redline anchors to is not a thing to guess at - it decides
what the anchor means.

There is a way to settle it that is not a guess: the drawing names the elements
it shows, an IFC is text, and a GlobalId occurs in it literally. So ask which
file contains the element. A substring search, no parser, cached by mtime.

It does not settle *this* project, and the reason is worth knowing: `testy.ifc`
is an **older snapshot of the same project** - 2 October from Bonsai 0.8.6-alpha,
beside the live 7 October file from 0.9, committed as "snapshot". Same sheets,
same GlobalIds, same document names. Nothing inside either file says which one is
current, so no amount of reading them will tell you.

So the person is asked, once per sheet: `--ifc` on the command line, a `<select>`
in the panel, remembered in `localStorage`. The question is shown with each
model's **modified date**, newest first, because that is the only thing that
actually distinguishes a live model from a snapshot kept next to it - and a
picker that gives no grounds for the choice is just a more confusing error
message. Asking "which is this?" without saying why it cannot be worked out is
what made it baffling the first time it appeared.

Still better, when it exists: Bonsai knows which file it has open, and the bridge
could be asked. That settles it exactly rather than by date, but only while
Blender is connected - and the whole point of reading the SVG is that it is
usually not.

The model named from the browser is matched against the project's own tracked
models and **ignored if it matches none**, so a value arriving over HTTP can
only ever select one of that project's models and never name a file of its own.
That matters more than it looks: the value is a path, it reaches `readFileSync`,
and the answer leaks one bit about any file it could name.

### ifcurl reads `+` as a space, and `+` is its union separator

`ifcurl` parses its query with `parse_qs`, which form-decodes, so a selector
joined with a literal `+` arrives as one nonsense term and matches nothing. It
has to be `%2B`; their own tests spell it out as `selector=IfcWall%2BIfcSlab`.
`$` has to survive unescaped for the opposite reason - IFC GlobalIds contain it,
`2CDKj$L_n3KOGydkEKFn88` is a window in the test model - and `ifcurl` passes
`safe="$"` for exactly that. `camera` wants nine numbers and is rejected outright
without a `scale` or `fov` beside it; a drawing is always orthographic, so it is
always `scale`.

So `ifcUrlForView` mirrors Python's `quote` rather than using
`URLSearchParams`, whose defaults are wrong in both directions. The first draft
had a `%2B` → `+` rewrite in it, on the reasoning that the scheme uses `+`
literally - true of the specification's prose, false of its parser. Reading
`url.py` cost five minutes and the check script now hands the URL to the real
`IfcUrl.parse` rather than a regex of our own: point `SKETCHSPACE_IFCURL` at a
checkout to turn those on, and they skip rather than fail without it, since
ifcurl is not a dependency.

The URL the script prints names the project's real repository, read from git -
`git.openingdesign.com/OSArch/Community_Troubleshooting@heads/main` with the
model's repo-relative path - because a URL saying `example.org/acme/project` can
be checked for shape and nothing else. Both of Ryan's project trees turned out to
be git repos with the IFC tracked, which is the precondition the whole plan
assumes and was worth confirming rather than taking on trust. It also warns when
the model has uncommitted changes: the URL names a ref, so a dirty working copy
means the thing being looked at is not the thing the URL resolves to. That
distinction is the one the markup store will live or die on.

### A stretched drawing is a lie the probe has to refuse

The editor lets a drawing be resized like any image, and nothing stops it:
`layoutWriter` writes a placement's position but never its width or height, so
the drag never reaches Bonsai, and `layoutSync` restores the size at the next
sync by comparing the two. So the state is temporary and harmless - until
something starts reading coordinates off the drawing.

Which is exactly what `inspectPoint` does. It takes the placement rectangle from
the *layout file*, not from the scene, so while a drawing is stretched the point
is mapped through the rectangle the drawing used to occupy. Every coordinate
comes back wrong and nothing about the answer looks wrong: no warning, no
implausible number, just a confident wall three feet from the one that was
clicked. "It gets fixed at the next sync" is no comfort to whoever read it in
the meantime.

So the probe measures the scene element against the placement first and refuses
if they differ by more than a pixel - a quarter of a millimetre, which is
rounding rather than a drag. Matching needs `groupKey` **and** `role`: a
drawing's group holds its view-title too, and the title is legitimately a
different size from the drawing.

Prevention is a snap-back in the client rather than a patch in the editor fork,
because Excalidraw has no "movable but not resizable" flag - `locked` also
prevents moving and selecting, which is what the titleblock uses. `useCollab`
keeps the rectangle the server last gave each Bonsai-owned image and restores it
when the pointer comes up.

Three things that approach has to get right. It restores the **whole rectangle**,
not just the size: a resize from a corner handle moves the element too, and a
plain move never reaches that branch because the size is what the branch tests.
It refreshes the remembered position on every change where the size is right, so
a move is not later undone along with a resize. And it runs a frame **after**
pointerup, not in the handler, because Excalidraw finalises its own resize on
pointerup as well and the order of two window listeners is not ours to decide.

The server-side check stays regardless. A snap-back is one client's good
behaviour, and the probe answers for whoever asks - a collaborator mid-drag, or
a browser where the correction did not land, still deserves a refusal rather
than a confident wrong wall. Rotation is still unguarded, and would break the
mapping the same way.

### A redline has no layout metadata, which is why it needed its own trigger

The markup writer was wired into the layout autosave, which was wrong in a way
that typechecks, builds and does nothing. `collab.ts` schedules that autosave
only when an accepted element carries `customData.bonsai.layout`:

```ts
const touchesLayout = accepted.some((el) => el.customData?.bonsai?.layout);
```

A mark carries no `bonsai` metadata at all - that is how `pushBoardToLayouts`
knows to skip it, and the comment above the trigger says so outright. So
drawing a redline scheduled nothing, and the only way to find out was to read
the call site rather than the function.

Marks now have their own debounce in `redlineWriter`, triggered on the elements
the layout trigger deliberately ignores. It flushes the layout write first, for
the reason the Alt+click probe does: a mark is anchored against the layout
*file*, so a drawing dragged a second ago has to be where it now is before
anything is anchored to where it was. The probe answering from a stale rectangle
is a wrong answer; the writer doing it persists a wrong anchor.

The reverse does not hold. Moving a drawing never dirties a redline - the whole
point of anchoring in plane metres is that the building did not move - so the
layout side triggers nothing here.

### Width and height look like style and are not

A mark stores its Excalidraw element verbatim apart from its position - except
that `width` and `height` are position too, for some elements, and the first
version of the writer stored them in scene pixels like any other field. A
freehand stroke survived that, because its extent is implied by its points and
the stored numbers were merely stale. A rectangle did not: its width *is* its
geometry, so it would have come back the same size on paper at any scale, which
is the one thing the format exists to prevent.

`check:redline` could not see it, and the reason is worth remembering. The test
drew a `line`, which carries `points` and so never reached the branch where
width and height matter. A check that exercises one representative of a type is
only as good as the representative. It now covers all three cases, which is
what the rule turned out to need:

- **points** - line, arrow, freedraw. Extent is implied; width and height are
  not stored at all and are recomputed on the way back, because a width left
  over from another scale is worse than no width.
- **paper** - text. Its box follows from `fontSize` and the string, both of
  which belong to the page. Text that grew with the building would be
  unreadable on a site plan.
- **model** - rectangle, ellipse, diamond, image. Nothing else says how big it
  is, so the extent converts to plane metres like any other geometry.

**The `paper` case is gone** - see *Everything with a size is geometry* below.
The reasoning above was sound and the decision was still wrong, which is the
part worth keeping: it was argued from legibility, and nobody had yet watched
half a markup scale while the other half did not.

### Excalidraw mints a new group id on every regroup

Which is why a redline's id lives in `customData` on each mark instead of being
read off `groupIds.at(-1)`. Grouping, ungrouping and regrouping is ordinary
tidying - and each regroup would hand the redline a new identity, orphaning its
record and any issue bound to it, for no reason the person would ever connect to
what they did.

So marks carry their own id, and a group converges on the **oldest** id among
its members rather than the first selected, so two people grouping the same
marks in different orders arrive at the same answer. Ungrouping does not split
a redline: the marks keep the id they agreed on, because splitting a remark is a
decision and not a side effect of rearranging a selection.

Stamping runs on pointerup rather than mid-gesture. Bumping an element's
version while Excalidraw is still mutating it invites the same fight the resize
snap-back had, and a stroke is stamped the moment it is finished anyway - well
inside the writer's two second debounce.

### A record is stale when its marks are gone, not when a pass declined to write it

The removal rule in `redlineWriter` first read: remove any record on disk that
this pass did not write. It looks right and it very nearly destroyed three
records on the first real test.

A mark whose drawing has moved out from under it is *skipped* rather than
written - it anchors to nothing, so there is nothing to anchor it to. Under the
first rule that skip was indistinguishable from the mark having been deleted, so
dragging a drawing across a sheet put every record on that sheet one keystroke
from deletion: nothing happened at the time, because moving a drawing does not
trigger a redline write, and then the next stroke anywhere on the board would
have taken all of them.

The test is now whether the marks are still in the scene, which is the question
that was always meant. Written and seen are tracked separately, and only *seen*
decides removal. `check:markup-store` holds the line: it fails against the old
rule and passes against this one.

The general shape of this mistake is worth remembering, because it will recur
anywhere a derived store is reconciled against a source: **"I could not produce
it" and "it is not there" are different answers**, and only the second one
licenses a delete.

### Derive the position, do not track the move

The record needs nothing when a drawing moves - a redline is anchored in the
building, so where the drawing sits on the paper does not enter into it. That is
the whole point of the plane-metre anchor. But the copy of the mark in the
*scene* is paper coordinates, and a drawing dragged across the sheet leaves its
marks behind, stranded over blank paper.

The first fix shifted the marks by the same delta the layout write had just
computed, matching them to drawings by their old rectangles. It passed its
tests, it worked when a drawing was dragged, and it was the wrong design: it only
holds if **every** move is caught. One undo later the scene and the records were
out by exactly one move, with nothing to notice or repair it. The same hole
swallows a drawing Bonsai moves while the board is closed, a move that arrives
while no client is open, and any mark that happens to fall outside the old
rectangle.

So a mark's paper position is **derived**, not maintained. `reprojectBoard`
recomputes it from the record's plane coordinates against the drawing's current
placement, and patches anything that disagrees. It runs after a layout write and
when a page is opened. There is no delta, no event to miss, and a scene that has
drifted for any reason at all - including reasons not yet invented - is correct
again the moment someone opens it.

The guard that makes it safe has to separate drift from someone's own edit, and
the first attempt at it compared the mark's `updated` with the mtime of
`marks.json`. That is one machine's clock against another's: `updated` comes from
whichever browser drew the mark. A laptop running a minute fast would have its
marks look permanently newer than their records and quietly stop being corrected
at all - a silent, total failure of the feature, on one person's machine, for a
reason nobody would ever think to look for. It also made the tests flaky, which
is how it was caught.

The guard is now `drawnOn.at`: where the drawing sat when the marks were last
written. If the drawing has moved since, the paper coordinates in the scene are
stale by definition and the record wins; if it has not, any disagreement is
someone's edit and the scene wins until its write lands. No clocks.

`at` is refreshed by the reprojection as well as by a write, and that matters:
it means "the placement these paper positions correspond to". Leaving it to the
writer alone breaks the moment a drawing is moved and then moved *back* - the
placement would match a stale `at`, the check would conclude the drawing had
never moved, and the marks would sit stranded wherever the previous reprojection
put them. That was a real failure, caught by the test for exactly that sequence.

The general lesson, and it is not about redlines: **when one value can be
computed from another, computing it is a smaller surface than keeping the two in
step.** A tracker has to be right every time; a derivation only has to be right
once.

### Inkscape renames every group it saves, and that was a placement's identity

Moving a drawing in Inkscape - which is the intended way to move one, and what
the write-back is built to mimic - made every mark on the board invisible. They
were still there and still selectable, which read as a rendering bug and is not.

Inkscape gives every group an `id` of its own the first time it saves a layout:
`<g data-type="drawing" data-id="6291" ... id="g3">`. Bonsai's groups have none,
so `parseLayout` had been falling back to `data-id` for the group key. With a
real `id` present the key changed for every placement on the sheet - and
`data-id` is no better, because Bonsai reassigns it whenever it regenerates a
sheet. On the board this was found on the Floor Plan's had already gone from
6290 to 7374 while its GlobalId never moved.

So a sync saw thirteen new drawings and thirteen that had vanished. It rebuilt
the page, and the rebuilt placements were stacked on top of everything that was
already there - the titleblock image alone covers the whole sheet.

Two separate faults, and each is worth fixing on its own:

- **Identity is the GlobalId**, which survives both a regeneration and an
  Inkscape save, and is the whole reason the format carries it. The group key
  stays what the write-back addresses a group by, and is refreshed from the file
  on every sync - it was never fit to be an identity. A titleblock has no
  GlobalId and there is exactly one per sheet, so it identifies itself by being
  the titleblock.
- **A drawing is background and belongs under the marks.** New placements are
  inserted below the lowest mark rather than on top of the stack, and a page
  that is already in the bad state is restacked when it is next opened. Proved
  independent: with identity deliberately broken again, the page still rebuilds
  but the marks stay visible.

The reason this took so long to see is worth naming. "The marks are invisible
but selectable" sounds like a rendering problem, so that is where I looked. The
z-order was in the data all along - every mark at `aT`…`ad`, every drawing at
`af`…`ar`, all of them above - and one dump of the element indices would have
said so. **When something is invisible, print the stacking order before
anything else.**

### An undone note is still a text element, and it was being filed

Undoing a note does not remove it. Excalidraw's undo reverts what was typed and
leaves the text element live with an empty string; the element itself only goes
on a second undo. That is Excalidraw's behaviour and arguably fine - but it meant
every undone note wrote a folder into the project repo holding an invisible,
zero-size mark, and left it there. Two of them were on the first board this ran
on, among five real marks: seven records for five remarks.

The visible symptom - "the undo leaves an empty text object" - is cosmetic and
not ours. The consequence was not. So `isMark` excludes text with nothing in it,
which also removes any record one already had, because a redline is removed
exactly when its marks stop being marks. The client declines to mint an id for
one too, so the churn never starts.

The habit worth keeping: **when a report is about something looking wrong, check
what it wrote.** The keystroke count was the part that could be seen; the junk in
the project repo was the part that mattered, and nothing on screen said so.

### An undo can revert the server's own bookkeeping

Reprojection fixed the marks and the undo still looked broken, because the marks
were not the only thing drifting. `groupTx`/`groupTy` - the layout transform a
move is measured against - live in a placement's `customData`, because that is
the only per-placement store there is. Which means they ride along inside a
scene element that a client can revert.

An undo reverts the position *and* that metadata, so position minus baseline
comes back to zero and the writer concludes nothing moved. The scene and the
layout then disagree permanently: the drawing is rendered where the scene says
and its marks where the layout file says, 160 mm apart on the board this was
found on. Reloading does not help, because the server is the confused party -
which is what made it look like reprojection had failed when reprojection was
working perfectly, against a placement that was lying to it.

**There are three places a placement can change, and marks have to be put back
at every one of them.** Missing one is invisible until someone uses that path:
reprojection was wired to a layout write and to opening a page, and a drawing
moved in Inkscape with the board open left its marks standing, because the
watcher is a third door. It is now wired at the watcher's broadcast in
`index.ts`, which is above both modules and so needs no import cycle. If a
fourth way to move a placement is ever added, it needs the same line.

Two of those entry points also resolve a stale baseline, in opposite directions,
and that is the design: **whoever just spoke is the authority.** A client
sending a placement is saying *put it here*; a layout file changing is saying
*it is here*.

- `rebaseFromLayout`, on an update from a client, keeps the position it sent and
  refreshes the baseline from the file - so the difference becomes the real move
  it is and the next write puts it in the layout. That is what makes undo work
  rather than silently do nothing. It touches only the groups that client
  actually sent, which is what stops it writing a drawing Bonsai had just
  reflowed back to where it used to be.
- `resyncPlacements`, on page open, does the reverse: an element that claims not
  to have moved and yet does not sit where the layout puts it is wrong, and the
  file wins. This is the backstop for a baseline left stale by anything at all.

A genuine un-written move has a non-zero position-minus-baseline, so neither of
them ever snaps back a real drag - that distinction is the whole check.

The lesson is narrower than the one above and worth keeping separate: **do not
keep server state in a client's undo stack.** Anything a client can revert will
eventually be reverted, at the worst moment, and the revert will look like a bug
somewhere else entirely. This one took three rounds to find because each round
fixed something real and the symptom never changed.

### A rescale is a change of size, and the trigger was watching position

Marks follow a drawing that is *redrawn at a different scale* as well as one that
is moved, and they do it for free: a mark is stored in the view plane's own
metres, and the plane is the camera placement, which does not change when the
scale does. `check:redline` has proved that arithmetic since the first week - the
same point of the building, at half the paper size.

What was not free was anything *asking*. Reprojection runs only when the drawing
is judged to have changed, and that judgement was `drawnOn.at`: the placement's
corner. A rescale changes a drawing's size and only incidentally its position.
In practice Bonsai re-centres a resized image, so the corner does move and the
marks did follow - but **nearly always is not a guarantee**, and the failure it
leaves is the quiet kind: right place, wrong size. The guard now compares
`drawnOn.scale` with the drawing's `data-scale` as well. The same reasoning
applies one level down, where a mark was called settled if its origin had not
moved; a mark sitting on the fixed corner would have passed that test at twice
the size it should be, so size is compared there too.

Writing the test taught its own lesson. The first version halved `ifc:matrix3`
and nothing else, and the mark did not change size at all - correctly, because
that is not a rescale. **A drawing redrawn at half scale halves two things
together:** the matrix that maps the model onto the paper and the SVG's viewBox.
Halve only the matrix and the sheet stretches the content straight back to its
old size; the two cancel and the test proves nothing while appearing to fail.

The third thing a reader expects in that list - the rectangle the sheet gives
the drawing - is the trap, and the next section is about it. Halving it by hand
in the test is what hid a real bug for an afternoon.

And a smaller trap in the same half hour: `ifc:matrix3` is written as nested
lists, `[[a,b,tx],[c,d,ty],[0,0,1]]`, not as nine bare numbers like `ifc:plane`
is parsed into. Splitting it on whitespace and commas yields `[[10.4` and a
matrix of `NaN`, and `readDrawingView` answers `null` for a file it had read a
moment earlier. A null from a parser that worked a second ago means the file
changed, not the parser.

### Two answers to how big a drawing is, and only the canvas was using the right one

The scale guard above was correct and the marks still did not scale, and the
reason is the oldest kind of bug there is: two code paths asking the same
question of different sources.

A drawing regenerated at another scale **keeps its old rectangle in the layout**
until Bonsai reflows the sheet - `update_sheet_drawing_sizes`, which only
`bim.open_layout` and `bim.create_sheets` call, so neither regenerating a drawing
nor saving the IFC updates it. SketchSpace has known this since the canvas
existed: `layoutSync` overrode the layout's box with the drawing's own declared
size, moved the view-title to follow the new bottom edge, and left the layout
file alone so Bonsai's eventual reflow would agree with it.

The redline store and the Alt+click probe did not know it. Both read
`parseLayout(...).placements` raw. So after a rescale the new half-size viewBox
was mapped onto the old full-size rectangle - a two-times stretch - and the two
halvings cancelled *exactly*. Marks came back at the very paper positions they
already occupied, while the drawing beneath them visibly halved. There is no
symptom that looks more like reprojection never running, and reprojection was
running perfectly, against a rectangle nothing else on the server believed in.

**When a value has an override, the override belongs below every caller, not
beside one of them.** `resizeToDrawings` now lives in `drawingSizes.ts` with the
cache it depends on, and `placementsAsDrawn` is the only way anything gets a
sheet's placements for conversion - canvas, store, probe and `check:viewpoint`
alike. The comment on it says so, because the next thing that needs placements
will be written by someone who has not read this.

Two smaller things fell out of it:

- Bonsai's reflow writes the rectangle to **two decimals**, so a drawing
  declaring 70.2736 mm gets a box of 70.27. That is a stretch of one part in
  twenty thousand, three microns on the paper, and `drawingDeltas` has always
  ignored anything under 0.01 mm for exactly that reason. `check:viewpoint`
  had not, and started failing the moment a sheet was reflowed - testing float
  noise rather than the design. The threshold is now one exported constant that
  both the code and the check read.
- The test that was supposed to catch all this halved the layout rectangle by
  hand, in the name of simulating a regeneration faithfully. It was simulating
  a regeneration *plus a reflow Bonsai had not done*, which is the one state the
  bug could not occur in. **A fixture that does the system's work for it proves
  the system can be right, not that it is.** It now leaves the rectangle stale,
  and a second check follows the reflow afterwards and asserts nothing moves.

### Everything with a size is geometry

Stroke width and font size used to be kept verbatim in pixels, on the argument
that they belong to the page: type specified in paper millimetres is how
drafting has always worked, and Bonsai's own annotation text stays the same
height whatever scale a view is drawn at. The reasoning was fine. It was also
decided at a desk rather than in front of a sheet.

In front of a sheet, a cloud that halves beside a note that does not is simply
wrong - the markup is one drawn thing, and half of it rescaling changes the
composition every time a view is reissued. So **a markup is a drawing on the
building, and everything in it scales**: position, extent, stroke width, type.
Only style with no size in it - colour, fill, roughness, font family, opacity -
still rides along verbatim.

The cost is accepted, not avoided: a note drawn on a detail at 3"=1'-0" and
reissued at 1/4" comes back a twelfth of its size, and unreadable. That is the
trade, and a clamp to some legible minimum would only mean a note whose
relationship to its cloud silently changes at one particular scale, which is the
original problem wearing a disguise.

Mechanically, the factor is **measured through the mapping, not read off
`ifc:matrix3`** - the square root of the Jacobian's determinant, which is the
conventional scalar for a stroke under an affine map and the only single number
that can be right for a stretched one. Reading the matrix would have missed the
rectangle the sheet gives the drawing, which is a second independent factor, and
missing it is the bug in the section above.

Two things that had to be true together: a text box and the type inside it scale
by the *same* factor, or the string no longer fits the box it is drawn in, which
is a more visible wrong than either alone. `extentOf` therefore lost its `paper`
case entirely - text is sized like a rectangle now - and `check:redline` asserts
the two ratios are equal rather than merely both halved.

Records written before this have no `stroke` or `font` field and still carry the
pixel values in `element`, which are used as-is. So the first rescale after the
change leaves old marks' pen weights at their old paper size, and every rescale
after that scales them. Not worth a migration: the alternative is guessing what
scale a record was drawn at from a string like `1/4"=1'-0"`.

`head` was added later on exactly these terms - an arrowhead's length in plane
metres, absent on anything written before it - and takes the same fallback: a
paper-sized head rather than no head. An arrowhead is the one of the three whose
size was never in the element to fall back to, since Excalidraw derives it from
the head type.

### The scene was right and the store was a version behind

All of the above was in place and text still did not scale, which took a third
look at the files to explain. `reprojectBoard` rewrites a record **in place**:
new bookkeeping, *the same marks it read off disk*. That is deliberate - a
reprojection is not an edit and must not re-derive geometry from a canvas it has
just moved. But it means nothing about a mark's own stored fields can change on
that path, and `pushBoardToRedlines`, which is the only thing that re-derives a
mark from the scene, ran only on a client edit.

So a sheet rescaled in Bonsai, with nobody touching a mark, left every record
holding the font size and stroke width it was first written with - while the
canvas had been reprojected perfectly. The tell was in the files: `units.size`
read `plane-metres`, which only the new code writes, beside marks with
`fontSize` still in `element`, which only the old code leaves. **A record
half-written by two versions means something rewrote the wrapper without
rebuilding the contents.**

The Bonsai-side paths - the layout watcher and opening a page - now schedule a
redline write after they reproject. Opening a page is also what brings an old
record up to date, since it is the one path that runs without anybody editing
anything.

Two smaller things the same read turned up:

- `drawnOn.scale` was refreshed by a write but not by a reprojection, while
  `drawnOn.at` was refreshed by both. So after a rescale the record disagreed
  with the drawing's `data-scale` for ever, and every later pass concluded the
  placement had changed again. Harmless, being idempotent, and wrong in the way
  that eventually costs an afternoon. **If two fields are compared together,
  they are refreshed together.**
- The end-to-end check went through `markFromElement` directly, so it proved the
  conversion and not the store. It now files a note through
  `pushBoardToRedlines` and reads the record back off disk, which is the only
  version of the test that could have failed.

### A record can be self-consistent and wrong, and then nothing will fix it

Scaling down worked; scaling up left the marks small. An asymmetry like that is
never arithmetic - the only difference between the two directions is the sign -
so it was a question of *when* something ran, and the files said which.

`pushBoardToRedlines` re-derives every mark from the scene and believes what it
finds. Run it against a scene that has not been reprojected yet and it writes
the stale geometry into the record as though a person had drawn it that way.
The record is then **self-consistent at the wrong size**: `drawnOn` matches the
drawing, so reprojection sees nothing to do, and nothing corrects it ever again.
On the sheet this was found on, every record read `scale: "1/4\"=1'-0\""`
against a drawing at 1/4" with marks a quarter of the size they should be - a
state no later pass can distinguish from someone having drawn small marks on
purpose.

The window was mine, added the same afternoon. `scheduleRedlineAutosave`
reprojected only `if (flushLayoutAutosave(boardId))`, on the reasoning that a
layout write is the only thing that moves a drawing under its marks. It is not:
a drawing regenerated in Bonsai moves and resizes under them with no layout
write at all. And wiring the Bonsai-side paths to schedule a write - the fix for
the previous section - is what gave that reasoning something to be wrong about.

**Where getting an order wrong is unrecoverable, make it one function.** There
is now a single `writeBoardRedlines`, which reprojects and then writes, and
every caller uses it: the autosave, the shutdown flush, the checks. A rule that
has to be remembered at four call sites is a rule that will be forgotten at one,
and the cost here is not a bad frame - it is a record that is quietly wrong for
ever.

The check that covers it leaves the scene deliberately uncorrected, asks for the
whole write in one call, and asserts both that the canvas comes back right and
that the record's stored size is untouched. Reverting the fix makes it fail with
exactly the symptom that was reported: type stuck at its old pixel size.

### Display follows the screen, the store follows the file

Marks arrived about two seconds after a drawing was let go of, and the reason
was structural rather than slow: reprojection ran *inside the layout write's
callback*. A mark is anchored against the layout file, so until the file was
written there was nothing new to anchor to - and the layout write is debounced
two seconds past the last update of a drag.

The fix is to notice that two different questions were being answered from one
source. **Where a mark belongs on the building** is the record's to answer, and
nothing about that is urgent. **Where the drawing it sits on is on the paper
right now** is the canvas's to answer, because the canvas is where it is drawn.
Reprojection now reads the placement rectangle off the scene, so it needs
nothing on disk to have changed and runs on the client update itself. The write
still happens on its own debounce and still measures the record against the
file, flushing the layout first so the two agree. No extra file writes, and the
marks move with the drawing.

Two corrections were needed before it was right, both the same shape - the
canvas is not a faithful copy of the file:

- **Size must still come from the drawing.** The canvas's rectangle lags a
  regenerated drawing by however long it takes something to resize it, and
  mapping a new half-size viewBox onto the old full-size rectangle cancels the
  rescale exactly. Taking width and height from the canvas reintroduced,
  immediately and in full, the bug two sections above. Only x and y are taken.
- **And only when they differ.** A canvas rectangle is millimetres that have
  been through pixels, so preferring it unconditionally put a few thousandths
  of a pixel of drift into every single reprojection to no purpose. It is used
  only when it disagrees with the file by more than `PLACEMENT_EPSILON`, which
  is exactly the case where the canvas knows something the file does not.

### A projection has a frame; the plane it projects onto does not

A mark half on a drawing and half off it — a cloud round the corner of a plan,
an arrow from a note in the margin — did not appear in Bonsai, and the reason
was two independent refusals, both of them a bounds check doing a job that was
never asked of it.

`sheetPointToPlane` returned null outside the placement, on the stated
reasoning that "extrapolating a projection past the edge of what it describes
is worse than saying so". That is right for the Alt+click probe, which asks
*what is at this point* and must not answer about a point off the drawing. It
is wrong for capturing geometry, because the thing being extrapolated is not
the projection, it is the **view plane**: the camera's placement, which is
infinite. The viewBox is only the crop that was printed. A point beyond it is a
real place on that plane, and it converts back identically after a move or a
rescale, because `ifc:matrix3` is affine everywhere and not just inside the
frame. The mirror direction, `planePointToSheet`, had already worked this out —
it returns coordinates plus an `inside` flag. The two now match.

The damage was worse than a refusal. `markFromElement` turned a null vertex
into `[0, 0]`, and `[0, 0]` is not "unknown" — it is the anchor. Every vertex
that left the drawing was quietly moved onto the stroke's own first point, so a
mark that did get written came back mangled rather than missing. A fallback
value drawn from the same space as the real values cannot be told apart from
one.

The second refusal was the writer's. A redline was anchored to the drawing
under the **top-left corner of its first mark**, so a mark whose corner hung
into the margin was filed as a sheet mark — not written, not projected, not
sent. From the canvas that is indistinguishable from the feature not working.
`drawingForMarks` asks the question the remark actually poses: which drawing do
these rectangles cover most. A corner that does land on a drawing still settles
it, taken in scene order, so the common case is decided exactly as before and a
zero-area mark still has a say.

The general shape: **`drawingUnder` was answering a question nobody had asked
it.** It was written for a click, reused for a remark, and a remark is not a
point.

### A push has to carry everything, because it replaces everything

`setRedlines` replaces whatever Blender is showing: a push is the whole truth,
not a delta, which is the only way a deleted mark ever leaves the screen. That
makes two obvious implementations wrong.

The first is scope. Two boards can look at the same model - nothing stops it,
and a per-discipline board is a reasonable way to work - and pushing one board's
marks would have wiped the other board's off the viewport, silently, until
somebody drew on the other board again.

So the push answers two different questions from two different scopes. **Which
Blenders to tell** comes from the board that changed, because no other model's
content changed and no other Blender should be bothered. **What to tell each of
them** comes from every board, because what arrives is the complete picture for
that model. The same reasoning puts a source into the projection with an empty
list as soon as its layout is matched, rather than only when it has marks:
without that, deleting the last mark on a model projects to nothing, pushes
nothing, and leaves it on screen forever.

The second mistake bit later and is the subtler one. A layout being rewritten
makes `parseLayout` throw, and the projection skipped that sheet and carried on
- `continue`, under a comment reading "mid-write; the next push carries it".
That was true when a push was a delta. What it carries now is that sheet's marks
*missing*, and a layout is rewritten precisely when Bonsai regenerates, which is
when the marks matter most. A source whose projection could not be completed is
now sent nothing at all, so it keeps showing what it has until it can be told
everything. **A partial truth and the whole truth have the same type**, which is
what makes this class of bug invisible at the call site.

An unreadable *drawing* goes the other way deliberately: it costs its own marks
rather than every mark on the model, because one permanently broken SVG should
not take the rest of the feature down with it. Logged once per file, since the
alternative is a redline that looks like it was never made.

### A feature that does nothing should say that it is doing nothing

The push-on-appear hook above was built, tested and correct, and a restarted
Blender still showed no marks until `bim.open_layout` was run by hand. The
reason had nothing to do with redlines: **Bonsai's *Keep Web Connection*
preference was off**, so the restarted Blender never reconnected to its own web
server. `Web.keep_connection` returns `None` and unregisters its timer when that
preference is off; what reconnects a Blender after that is a sheet operator
calling `ensure_web_connection()`, and `open_layout` is one. So the "fix" was
connecting Blender, by a side effect of an unrelated operator.

Diagnosis took three wrong theories before any measurement, which is the real
lesson. What settled it in one read was asking the running Blender what it
held - `RedlineOverlays.by_drawing` empty, handler installed, camera right,
viewport in camera view - because that immediately ruled out the whole drawing
half and pointed back at the wire. **A state dump beats a hypothesis.**

Two things worth keeping:

- **`WebProperties.is_connected` lied, and now does not.** It read `True` while
  `tool.Web.is_connected()`, which asks the socket.io client, read `False` - the
  flag lives on the scene and is restored from the file, and Bonsai's own panel
  shows that flag, so it said *connected* when nothing was.
  `restore_connection_state` exists precisely to stop the panel misreporting
  and handled only the other direction: it returned early when there was no
  client, leaving whatever the file held. It now writes both props from the
  client either way. Fixed in OpeningDesign's Bonsai build, not upstream;
  `check_operator_queue` already carried a comment about not trusting the flag,
  so someone had met this before.
- **The only trace of this was an absence.** No connected Blender holding a
  model meant no source in the projection, meant no push, meant no log line -
  and "no log line" is indistinguishable from the feature being broken. It now
  says so once per board, and names the preference. A silent no-op is the
  hardest kind of bug to report and the cheapest kind to make loud.

### Pushed data needs a way in for a listener that arrives late

Everything else on the bridge is pulled - a panel asks, Bonsai answers - so a
Blender that starts late catches up on its first poll. Redlines are pushed, on a
write, so a Bonsai opened after the last write would show nothing at all until
somebody happened to draw the next mark. It looks exactly like the feature not
working.

`blender_connect` is the obvious hook and it is too early: a connection says
which Blender, not which file it holds, and nothing can be sent until a layout
can be matched to a path. The announcement therefore hangs off the template
values instead, which carry the model path - fired when that path *changes*,
since the values themselves arrive every couple of seconds and are usually
identical. Clearing the remembered path when a Blender goes silent or
disconnects is what makes a recovery announce itself again.

### Bonsai's decorators measure in paper metres and call them millimetres

`get_camera_width_mm` returns `scale * camera.data.ortho_scale` - a 1:100 view
20 m wide gives 0.2 - so its "mm" are paper *metres*, and the `0.00025` that
every decorator multiplies by is not a magic constant at all: it is a 0.25 mm
pen. `get_viewport_drawing_scale` answers in pens, not in millimetres.

Worth knowing before writing a decorator that carries real millimetres on the
wire. `px_per_paper_mm` does the conversion once and says why, rather than
carrying the 0.00025 around; `draw_label`'s `font_size_mm` already takes true
millimetres, so text needed no conversion at all. The asymmetry is the trap.

### Reading a projection is a file open, and the same ones get opened over and over

`readDrawingView` parses a dozen numbers off the front of a file that is usually
hundreds of kilobytes, and it is asked the same question repeatedly: once per
mark on every autosave, once per Alt+click, once per placement while looking for
the drawing under a point. It now caches by mtime and size, the way
`parseLayout` and `modelContains` already do, because on a Dropbox path the open
is what costs - this codebase measured 135 ms cold - and not the parsing.

Null results are cached too. A titleblock is asked about exactly as often as a
drawing and is never going to become one.

### Git as the issuance log

Ryan's project repos already encode issuances as commits
(`20260423 - to owner - design development review`). A redline belongs to a
commit; "which redlines were addressed between two issuances" should be a query,
not bookkeeping. Forgejo at hub.openingdesign.com is the host.

### Asset weight

Assets are now served as raw bytes over HTTP and cached immutably, which took a
sheet's metadata response from ~26 MB of base64 JSON to 1.7 KB. What remains is
the bytes themselves: one site plan is still 19.7 MB because its raster underlay
must be inlined into the SVG.

Two levers, neither pulled: gzip the asset endpoint (`node:zlib`, no new
dependency — SVG linework compresses ~80%, base64-of-PNG barely at all), and
downsample underlays at import, which is almost certainly the bigger win.

### Smaller things

- **Site and building lists for cover sheets.** `{{#sites}}…{{/sites}}` and
  `{{#buildings}}…{{/buildings}}` sections, sorted by name, with a `y` step per
  row as the revisions table has. Goes into Bonsai's `get_titleblock_data`
  first, like every other titleblock value.
- **A new sheet waits eight seconds before its tab appears.** `open-layout.mjs`
  gives a running server `SERVER_BIND_WAIT_MS` to bind the layout itself,
  because the file may have just been renamed and adding a tab here as well
  produced two on one sheet. When the sheet really is new - just made in Bonsai
  - none of that applies and the wait is spent in silence, polling a lookup
  that costs ten milliseconds. It should end as soon as the server says it has
  seen the directory rather than guessing at a duration.
- **The watcher fires two sync passes per external edit.** Converges correctly,
  but does twice the work. Likely Windows `fs.watch` plus Dropbox touching the
  file.
- **Undo history is not partitioned per page.** Switching pages uses
  `CaptureUpdateAction.NEVER` so the switch itself is not an undo step, but the
  histories are shared.
- **No offline queue.** A disconnected client keeps drawing; its changes are not
  replayed on reconnect.
- **Board management.** No way to delete or rename boards from the UI, and test
  imports accumulate.
- **Auth is one shared password.** Fine for a small trusted group; not
  multi-tenant. Real accounts would be a substantial piece of work.
- **Cross-page element links** — the other half of what
  [#6460](https://github.com/excalidraw/excalidraw/issues/6460) asked for, and
  natural for a drawing set where a section marker points at another sheet.
- **Backups go to one destination on one machine.** Nightly snapshots and the
  asset mirror both land in Dropbox, which covers the failure modes that actually
  happen - a bad migration, a deleted board, a dead disk. It does not cover the
  account itself. `BACKUP_DEST` is just a path, so a second scheduled run to
  another target is the whole of the fix; nobody has set one up.
- **Archiving finished projects.** Old boards keep their assets on disk and in
  every nightly mirror forever. Exporting a board to a self-contained file and
  removing it would keep the data directory proportional to live work.
