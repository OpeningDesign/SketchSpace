# The Markup Record

Ryan Schultz · 2026-12-27

Phase 2 of [annotations-scope-and-way-forward.md](annotations-scope-and-way-forward.md):
what a redline is on disk. Phase 1 — the coordinate bridge — is built and
proven, so every number in the worked example below is read from a real sheet
rather than invented.

## Decisions this record assumes

| Question | Decision |
| --- | --- |
| Anchor classes in v1 | **Model-anchored and sheet-anchored.** Element-anchored geometry is deferred: a drawing SVG carries `ifc:guid` per product but no placements, so an offset from an element needs the IFC — which would forfeit Phase 1's ability to work with Blender closed |
| Element association | Kept, and free: the `ifc://` selector already says *which elements this redline is about* |
| Does a redline follow its drawing onto a second sheet | **Yes.** It binds to the drawing's GlobalId, not to the sheet. Rare enough to need no UI, just no code preventing it |
| Does a redline print on an issued sheet | **Not for now.** The sheet renderer stays single-path. Reversible later at no cost, because geometry is stored in plane space |
| Merging two redlines | Not built. Two redlines stay two; `id` is stable and merge can be a later verb |
| Is a redline tied to an issue | **No.** An issue is optional and added later. See *Lifecycle* |
| Is a note required | **No.** Too much friction in a quick markup. The title is asked for at promotion instead |
| Does SketchSpace commit | **No.** The server writes files; a person commits when they judge the moment worth capturing |
| A redline whose drawing is gone | Kept. Orphanhood is derived at read time, never stored |
| Attribution | A stable user id, not a display name. SketchSpace users **are** forge users — one login for both. See *Identity* |
| Reviewers without forge accounts | **Supported.** Guests arrive on a revocable per-board share link and can mark up; they cannot resolve, commit or file issues |

That last one drives the shape of everything else. On a small project nobody
will file an issue — one person marks up drawings, another picks them up — so
the record has to stand alone, and carry enough lifecycle of its own that
"picked up" is recordable with no forge involved.

## Where the files live

In the project repo, beside the model and the layouts that the redline refers
to:

```
SketchSpace/
  layouts/        A01 - this and that.svg
  drawings/       Floor Plan.svg
  redlines/
    01JGQ8F3K2ZB7X9W4NRYT6VHMC/
      redline.json     the reviewable part: intent, anchor, viewpoint, status
      marks.json       the machine-owned part: the marks themselves
```

One folder per redline, named with a ULID so the directory sorts by creation
time. Two files rather than one, because they have different readers: a pull
request diff should show *what the remark is* without drowning in a freehand
stroke's four hundred points. `redline.json` stays small and legible;
`marks.json` is allowed to be noisy.

## redline.json

```json
{
  "schema": "sketchspace.redline/1",
  "id": "01JGQ8F3K2ZB7X9W4NRYT6VHMC",
  "note": "Closet needs 30\" clear, not 24\"",
  "author": { "forgeId": 1234, "login": "theoryshaw" },
  "guest": null,
  "created": "2026-12-27T20:14:03Z",
  "status": "open",
  "resolved": null,
  "issue": null,

  "anchor": {
    "kind": "model",
    "drawing": "38CEOBsSb4qQZGynYpbvBs",
    "visibility": "this-view",
    "plane": [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 1.6], [0, 0, 0, 1]]
  },

  "viewpoint": {
    "repo": "git.openingdesign.com/OSArch/Community_Troubleshooting",
    "ref": "heads/main",
    "commit": "39251b5",
    "model": "SketchSpace/SketchSpace Troubleshooting.ifc",
    "elements": ["1z9L78bn95xhhuqLMKrrC1", "2iqPqAFCj3WAdGQN9pTZAg"],
    "camera": {
      "position": [4.267201, 2.743201, 1.6],
      "direction": [0, 0, -1],
      "up": [0, 1, 0],
      "scale": 8.745762
    },
    "url": "ifc://git.openingdesign.com/OSArch/Community_Troubleshooting@heads/main?path=SketchSpace/SketchSpace%20Troubleshooting.ifc&selector=1z9L78bn95xhhuqLMKrrC1%2B2iqPqAFCj3WAdGQN9pTZAg&camera=4.267201,2.743201,1.6,0,0,-1,0,1,0&scale=8.745762"
  },

  "drawnOn": {
    "layout": "SketchSpace/layouts/A01 - this and that.svg",
    "scale": "1/4\"=1'-0\"",
    "at": [66.6, 240.0]
  }
}
```

Field by field, with the reasoning that is not obvious:

**`note`** is the remark in one line, and is **not required** — it may be
`null`. Demanding a title is friction at exactly the moment the author wants to
scribble and move on, which is the workflow this is for. Default it to the
longest text mark in the group when there is one, and leave it empty otherwise.

It carries a lot when it is there: in the CTR project, 23 of 152 issue titles
*were* the entire issue — "Relocate washer/dryer", "tubs to shower". So the
friction belongs at **promotion**, not at creation. Filing an issue is already
a deliberate act, so that is the moment to ask for a title, offering the
longest text mark or a generated `Redline on Floor Plan (A01)` as the starting
point.

**`anchor.drawing`** is the drawing's IFC GlobalId, taken from `data-drawing` on
the layout's placement group. It survives renaming, regeneration and being
moved to another sheet, which is why the redline binds to it rather than to the
sheet or to a file path.

**`anchor.plane`** is the `ifc:plane` the redline was drawn against, stored even
though it is recoverable from the drawing SVG. Storing it makes the record
self-contained and, more usefully, lets a reader detect that the drawing's
camera has since changed — a redline drawn against a different view plane is
not merely stale, it is in the wrong place.

**`anchor.visibility`** is `this-view` by default. A revision cloud drawn on a
plan is nonsense seen edge-on in a section, so the cross-view behaviour —
genuinely useful, and the main benefit of model anchoring — is opt-in.

**`viewpoint`** is written as explicit fields *and* as the assembled URL. The
duplication is deliberate: it makes the record fully readable with ifcurl
absent, which is the hedge against coupling to a single-maintainer project. The
URL is the convenience; the fields are the truth.

**`viewpoint.commit`** is what BCF cannot do. `Header/Files` offers a filename
and a date, which cannot reliably detect staleness; a commit hash can, and
ifcurl's visual diff can then show what changed between then and now.

**`drawnOn`** is provenance, not binding. It records which sheet the author was
looking at and at what scale, which matters when a redline turns out to be
wrong and someone needs to know what was on screen.

Its one load-bearing field is **`at`**: where the drawing sat on the sheet, in
millimetres, when these marks were last written. A mark's position on the paper
is derived from the plane coordinates above, and `at` is what says whether the
copy currently in the canvas was derived against *this* placement or an older
one. The alternative — comparing when a mark was edited against when the record
was written — means comparing one machine's clock with another's, which no
amount of care makes reliable: a laptop running a minute fast would have its
marks look permanently newer than their records and silently stop being
corrected. The sheet can answer what two clocks cannot.

**`scale`** is load-bearing for the same reason, in the other dimension. A
drawing regenerated at a new scale changes size, and only incidentally its
position; Bonsai re-centres a resized image so in practice the corner moves too,
but that is a convention, not a rule. Comparing the recorded scale against the
drawing's `data-scale` means a rescale is noticed as a rescale, and the marks
are redrawn at the right size rather than merely the right place.

## marks.json

```json
{
  "schema": "sketchspace.marks/1",
  "redline": "01JGQ8F3K2ZB7X9W4NRYT6VHMC",
  "units": { "position": "plane-metres", "size": "plane-metres" },
  "marks": [
    {
      "id": "qW3r5T7y9U1i3O5p7A9s",
      "kind": "model",
      "at": [1.330600, 4.736600],
      "points": [[0, 0], [1.440000, 0], [1.440000, -1.440000], [0, -1.440000], [0, 0]],
      "stroke": 0.006350,
      "element": {
        "type": "line",
        "strokeColor": "#e03131",
        "backgroundColor": "transparent",
        "fillStyle": "solid",
        "strokeStyle": "solid",
        "roughness": 1,
        "roundness": { "type": 2 },
        "opacity": 100,
        "angle": 0
      }
    },
    {
      "id": "zX8c6V4b2N0m8Q6w4E2r",
      "kind": "model",
      "at": [2.850000, 4.900000],
      "size": [0.279400, -0.050800],
      "font": 0.044450,
      "element": {
        "type": "text",
        "text": "30\" clear min.",
        "fontFamily": 1,
        "strokeColor": "#e03131",
        "textAlign": "left",
        "verticalAlign": "top",
        "angle": 0
      }
    }
  ]
}
```

**The one rule that makes this work:** a mark stores the Excalidraw element
verbatim *except for anything with a size in it*, which is the part that cannot
be verbatim. Scene pixels are sheet-relative, and the entire point of anchoring
is that the mark moves when the drawing does — so `at`, `points`, `size`,
`stroke` and `font` live in the anchor's frame, and the element's `x`, `y`,
`points`, `width`, `height`, `strokeWidth` and `fontSize` are derived on load
from the drawing's current placement. Everything else — `roughness`, `text`,
`fontFamily`, `roundness`, freehand `pressures`, arrow bindings — rides along
untouched, so reopening a redline is lossless and editing it is not
destructive.

**Everything is plane metres, positions and sizes alike.** A markup is a drawing
on the building: it scales with the drawing, all of it, stroke width and type
included. Regenerate a view at another scale and the cloud still surrounds the
right closet, drawn with the same pen, labelled in the same type — all three a
matching fraction of their old size on the page. The first version of this kept
stroke width and text size in paper millimetres, on the drafting convention that
type is specified in paper height; that is a fine convention and it made half a
markup scale while the other half stood still. A note on a detail reissued at
1/4" is now unreadably small, which is the accepted cost.

A text box and the type inside it are scaled by the same factor, necessarily:
a box sized for 20 px type around 10 px type is a more visible wrong than either
alone. The factor itself is measured through the full paper mapping rather than
read off `ifc:matrix3` — the root of the Jacobian's determinant — because the
rectangle the sheet gives a drawing is a second, independent factor, and only
the product of the two is what anybody sees.

Positions and sizes are rounded to six decimals — a micron, far below anything
meaningful — so that float noise never shows up in a diff.

`stroke` and `font` are absent on records written before sizes scaled, and
absent when the placement is too degenerate for a metre to have a length on the
paper. In both cases the verbatim pixel value is still in `element` and is used,
so an old record is read correctly and gains the fields the next time it is
written.

**Why plane metres rather than world metres.** A mark has no natural depth, and
storing three coordinates invites a false precision about where in space a 2D
remark sits. Plane coordinates are scale-independent (the plane comes from the
view's camera, which a re-render does not change, whereas `ifc:matrix3` does),
and world coordinates stay derivable at any moment — `drawingPointToModel` with
depth 0 already does it. Nothing is lost, including the cross-view case.

**`kind` per mark**, not just per redline, so a model-anchored cloud and a
sheet-anchored note can belong to the same remark. A `sheet` mark stores `at`
in sheet millimetres and does not follow the drawing.

## Not stored, deliberately

- **Neutral geometry for Bonsai.** The projection to polylines happens on the
  wire when markup is pushed, not on disk. Same reasoning the scope doc applies
  to BCF: a projection, not a storage format. Storing both would duplicate and
  churn.
- **BCF.** An export projection, generated on demand.
- **The conversation.** Comments, replies and assignment live in the forge. The
  CTR issues run to 13 and 14 comments with pasted screenshots throughout;
  that is a database's job, not git's.
- **A rendered thumbnail.** Generated at promotion time, attached to the issue,
  not committed. 53 of 152 CTR issue bodies contain a hand-pasted screenshot,
  which is exactly the step this removes — but the image is an artifact of the
  record, not part of it.

## Lifecycle

A redline is `open` or `done`. That is the whole vocabulary, and 152 CTR issues
never needed more than open/closed plus a discipline label.

```
open ──(someone picks it up)──> done
  │
  └──(optional, larger projects)──> promoted: issue filed
```

**Picking up a redline sets `status: "done"` and records who and when.** It does
not delete the redline: the audit trail is half the reason for git-tracking
this. Done redlines are hidden on the canvas by default, with a toggle, or
sheets silt up.

**On promotion, the forge issue becomes authoritative for status.** The record
keeps `issue` as a reference plus a cached state, explicitly labelled a cache,
so the redline is still readable with the forge unreachable. Two mutable status
fields that can disagree is a bug factory; naming one of them a cache is the
cheapest way out.

```json
"issue": { "url": "https://git.../issues/153", "number": 153, "cachedState": "open", "cachedAt": "2026-12-27T20:31:00Z" }
```

## Orphans: when the drawing goes away

A redline binds to a drawing's GlobalId, so removing that drawing from every
sheet leaves the record intact but displayed nowhere. **Nothing is deleted as a
side effect of a layout change** — removing a drawing from a sheet is often
temporary, and an open remark is not the layout system's to discard.

**Orphanhood is derived, never stored.** A redline is orphaned if no sheet
currently places its `anchor.drawing`; that is a question to ask at read time,
not a flag to write. A stored flag would go stale the moment the drawing is
re-placed, and it would collide with the lifecycle — a `done` redline whose
drawing is gone is both at once. Same reasoning as the issue-status cache:
one source of truth, and compute the rest.

Orphans are surfaced in a per-project list, filtered to `open` so finished work
does not nag. Two degrees of it, and the record survives both:

- **Removed from every sheet.** The drawing SVG is still in `drawings/`, so the
  redline renders fully in a review list — just not on a sheet.
- **Drawing deleted outright.** `anchor.plane` is stored, so coordinates still
  resolve into the model. The redline degrades to *a remark about these
  elements at this point in the building* — still meaningful, still
  promotable. This is the case that justifies storing the plane.

## Identity

**A SketchSpace user is a forge user.** One login for both, which collapses what
looked like two problems — who drew this, and who can file an issue as
themselves — into one. Forgejo acts as an instance-wide OAuth2 provider with
OIDC on top, so SketchSpace registers as an application at `/admin/applications`
and signs people in against the forge. Authorization comes free with it:
whoever can read the project repo can read its redlines, and the forge already
knows.

`author` stores the forge **user id**, with the login kept beside it as a
convenience — `{ "forgeId": 1234, "login": "theoryshaw" }`. The id is
authoritative because a login can be changed; the login is stored so the record
reads without the forge reachable, the same pattern as the viewpoint's explicit
fields beside its URL. Exactly one of `author` and `guest` is set.

### One hazard, and it decides the design

**Forgejo's OAuth2 has no scopes.** The documentation is explicit: scopes "are
not yet implemented", and a token obtained this way "can perform any action on
the user's behalf". A redlining tool holding an omnipotent forge token for every
reviewer who ever signed in is not a tradeoff worth making — that token could
delete their repositories.

So the two concerns are split:

- **Authentication** uses OIDC. SketchSpace takes the identity from the
  `id_token`, and **discards the access token**. It never stores one.
- **Filing an issue** does not use a token at all. *Promote* opens the forge's
  own pre-filled new-issue page in the author's browser, with the title, the
  body and the `ifc://` link as query parameters. The issue is then created by
  them, in their own session, with their own credentials — correct authorship,
  no stored secret, and a review step before anything is filed. Confirmed
  working on the instance (2026-12-28): `issues/new?title=&body=` prefills both
  fields, and `%0A` in the body survives as a real line break — so the
  viewpoint URL and any further lines can go in the body as written.

That second point is worth stating as a principle rather than an implementation
note: **SketchSpace never acts as a user against the forge.** It hands them a
prepared action and gets out of the way. If filing ever has to be automated,
that wants a scoped application token — a separate Forgejo mechanism that does
support scopes — supplied deliberately, not an OAuth2 token swept up at login.

### Guests: reviewers without forge accounts

**A reviewer with no forge account must still be able to mark up**, because
handing a consultant or a client a link and asking them to scribble on it is
much of the appeal. Forge login is therefore the *member* path, not the only
path.

Guests arrive through a **per-board share link**, not the shared password. A
link is issued for one board, can expire, and can be revoked on its own — so
one consultant's access ends without changing anything for anyone else, which
a shared password cannot do. The existing password gate stays only as the
administrative way in.

**Guests author; members curate.** The line follows from what each action
needs rather than from a permission table invented for its own sake:

| Action | Guest | Why |
| --- | --- | --- |
| Draw, edit and delete their own redlines | Yes | The entire point |
| Mark someone else's redline `done` | No | "Picked up" is a claim about work having been done to the model |
| Commit | No | A commit needs a git author, and a guest has none |
| Promote to an issue | No | Filing opens the forge's own page, which needs an account. A member can promote a guest's redline later |

### Three degrees of attribution

A share link carries something a self-typed name does not: the person who
issued it said who it was for. That gives three tiers, and the record should
not flatten them:

```json
"author": null,
"guest": {
  "label": "Dana — Acme Structural",
  "source": "invite",
  "link": "sl_01JGQ8H2M9P4R6T8"
}
```

- **`author`** — a forge user id. Verified by the forge.
- **`guest.source: "invite"`** — the label came from the link, so whoever
  issued the link vouches for who holds it.
- **`guest.source: "self"`** — the guest typed their own name. Worth recording,
  worth never trusting.

`guest.link` is what makes a guest's markup accountable without an account: it
answers *these eleven redlines came in through the link sent to Acme on the
3rd*. Revoking the link does not erase them, but it does explain them.

**Git attribution covers members; the record covers everyone.** A member who
commits sweeps up guest redlines, and `Co-Authored-By` cannot name someone with
no git identity. So the commit credits the members involved and the records
credit everyone — which is the honest division, and a reason not to treat git
history as the attribution story on its own.

**A share link is a bearer credential.** It grants sight of the whole board —
every drawing on it — to anyone who has the URL, and URLs leak through
history, referrers and pasted chats. Default to expiring links, make revocation
one click, and treat issuing one as the disclosure decision it is.

## Concurrency

SketchSpace is already a real-time collaborative editor, so two or more people
marking up the same sheet from different places is the normal case, not an edge
case. The record has to hold up under that, and mostly it does.

**What needs no new work, and why.** The server is the single writer:
`layoutWriter` builds files from its own `getElements(page.id)`, which is the
scene *after* reconciliation. The file layer therefore sits downstream of
Excalidraw's own conflict resolution — per-element `version` and `versionNonce`
— so two people editing one redline is settled where it should be, and no two
processes ever race for a file. Redline ids are ULIDs minted client-side, which
do not collide. None of this is luck, but none of it was stated either.

**A drawing that moves under someone else's mark.** This is the real gap. A
mark is anchored in its *stored* form — plane metres, tied to the drawing — but
in the live scene it is an independent element. So if one person drags a
drawing across the sheet while another is drawing a cloud on it, the drawing
slides out from under the cloud, and nothing corrects it until a reload, at
which point the cloud visibly jumps onto the drawing because the stored form
was anchored all along. Canvas and store disagree in between.

Single-user this is rare — you move the drawing, then you mark it up.
Collaboratively it is routine. The fix is the same shape as the resize
snap-back, and belongs in the same place: when a placement moves, translate
every element anchored to that drawing by the same delta, within the same
change.

**Attribution, until forge login lands.** Today the server is gated by one
shared password, and usernames are self-declared presence labels defaulting to
`Guest 1a2b`, set by the client and held only in memory. Everyone is therefore
a guest in the sense defined above: `author` is `null` and the name goes to
`guest.label` with `source: "self"`.

That is not a stopgap to be thrown away — it is the same path guests keep using
afterwards, so building it now builds the permanent one. What forge login adds
is the `author` tier above it, not a replacement for it. Keeping the tiers
apart is the point: an unverifiable name in an audit trail invites exactly the
false confidence the record exists to prevent, and a redline by "someone
calling themselves Guest 1a2b" should never read as a redline by a known
person.

**Per-mark attribution.** A redline's `author` is whoever created it; a mark
carries its own `by` *only* when that differs, which is why the example above
has none. Without it, one person extending another's cloud silently
reattributes the whole remark.

**Concurrent resolution** is last-write-wins on `status` and `resolved`. Two
people marking the same redline done is not a conflict worth machinery.

**Deletion.** Excalidraw deletion is soft, so a redline's folder is removed only
when every one of its marks is deleted *and* it has not been promoted. A
promoted redline keeps its folder, because an issue points at it.

## Writing and committing

Files are written by the server, through the same path as `layoutWriter`, on
the same debounce — so the working tree always matches the canvas.

**SketchSpace does not commit.** Writing and committing are split: the server
keeps the files current, and a person commits at the points they consider
worth capturing, through an explicit action in the UI with a message they
write. Automatic committing may come later; it is not the thing to build
first.

This is the conservative answer to a known failure. The scope doc names it from
ifcurl's own tracker: noop commits, auto-export disabled by a guard, and a
commit titled *"Export issues.jsonl without memories (all memories
forgotten)"*. Machine-written git state churns unless something decides when a
change is meaningful, and a person deciding is both the simplest such thing and
the only one that cannot be wrong about intent.

Two constraints on that action when it is built:

- **It stages `SketchSpace/redlines/` and nothing else.** Never `commit -a`. A
  project repo holds the model, the layouts and whatever else the author has in
  flight; sweeping unrelated work into a redline commit would be the kind of
  damage that is noticed days later.
- **It does not push.** Committing and pushing are separate permissions, and
  the remote is someone else's problem until a person says otherwise.
- **It captures everyone's current redlines**, including half-drawn ones,
  because the files are written on a debounce regardless of who is drawing. The
  confirmation should say so and name who else is active, rather than letting
  one person believe they are committing only their own work.

Once identity lands, the commit is authored by **the person who clicked**, with
`Co-Authored-By` trailers for anyone else whose redlines it sweeps up. Git
already has the right vocabulary for "I captured this, they drew it", and
without it `git blame` would attribute a whole session's markup to whoever
happened to press the button.

## Dependencies and still open

The record can be built from what is decided here. Two things it leans on that
are not its own:

- **Forge login.** `author` is specified against it and degrades honestly
  without it, so this does not block Phase 2 — but every attribution claim is
  provisional until it exists. The *Identity* section settles how promotion
  works without it costing a stored credential.
- **Marks following a moved drawing.** The live-scene delta described under
  *Concurrency*. The store is already correct; it is the canvas that lags.
