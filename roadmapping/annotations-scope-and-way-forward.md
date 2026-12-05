# SketchSpace Annotations: Scope and Way Forward

Ryan Schultz · 2026-12-05

Drawing redlines in SketchSpace and seeing them live in a Bonsai drawing view
requires building **one** new component: 2D markup geometry anchored to a
drawing view. Viewpoint addressing, BCF topic exchange, live viewport overlay
and git-versioned models all already exist — in ifcurl, BCF 3.0, Bonsai's
decorator system, and our own forge respectively.

## What already exists

An annotation system splits into three layers. Two of them are already built by
someone else, which is what makes this scope small.

| Layer | Where it lives | Status |
| --- | --- | --- |
| Conversation — topic, status, assignment, replies | Forge issues, exposed as BCF 3.0 by ifcurl | Built. Stateless translation: topic to issue, comment to comment, no new storage |
| Viewpoint — which view, which elements, which commit | `ifc://` URL | Built and specified, including a documented bidirectional BCF viewpoint mapping |
| 2D markup geometry and its anchor | Nothing | **The gap** |

Three supporting pieces are also already in place. Bonsai embeds the full
transform chain in every drawing SVG — `ifc:plane` (a 4x4 model-space matrix)
and `ifc:matrix3` (model metres to paper millimetres) — plus `ifc:guid` on each
product group, so a clicked point can be lifted into model coordinates and
hit-tested to an IFC element. Bonsai also has a 2,143-line GPU decorator system
drawing polylines in the viewport, so live display is a new subclass rather than
new machinery. And the model, its 6 layouts and its 56 drawing SVGs are already
tracked together in one git repo on our own forge.

## Proposed scope

SketchSpace owns three things and borrows everything else.

1. **A coordinate bridge.** Invert `ifc:matrix3` and `ifc:plane` to convert a
   point clicked on a sheet into world-space metres, and hit-test it against
   `ifc:guid` geometry to identify the element under it. Metres is also BCF's
   fixed unit, so the output needs no further conversion.
2. **A markup store.** Git-tracked text in the project repo beside the model and
   the layouts, one folder per redline, a redline being the group of marks drawn
   as one remark: each mark's own geometry and anchor, the group's `ifc://`
   viewpoint, and the commit it was drawn against.
3. **A live display path.** Push markup to Bonsai over the socket channel
   SketchSpace already has, drawn by a new decorator subclass in the drawing
   camera view.

The unit of review is a redline, not a stroke. A reviewer draws a cloud, a
leader and a note to make one remark, so the **group** is what carries the
viewpoint, becomes a BCF topic and opens an issue; individual marks carry only
their own geometry and anchor. That is also why BCF's topic-folder layout fits
without forcing: one folder, many marks, one conversation.

Excalidraw already models the grouping, so there is nothing to invent. Every
element carries an ordered `groupIds` array, innermost first, which means
`groupIds.at(-1)` names the redline while any inner groups stay the author's own
sub-structure. A mark with no group is a redline of one. The hazard to design
around is that ungrouping and regrouping mints a fresh id, which would orphan
the topic bound to the old one — so the topic binding has to survive a regroup
rather than being the group id itself.

Explicitly out of scope: a BCF server (ifcurl is one), a viewpoint format
(`ifc://` exists), writing redlines into the IFC (that becomes an optional later
verb, not the architecture), and storing BCF as the native format.

That last exclusion matters. A freehand stroke is hundreds of points with
pressure; a BCF `Line` is a two-point segment. Treating BCF as a lossy **export
projection** rather than the storage format resolves the tension between spec
alignment and markup fidelity. Any BCF tool opens the topic and sees the right
camera with the right elements highlighted; SketchSpace sees the real strokes.

The BCF ceiling is worth stating plainly, because it bounds what alignment can
mean. BCF 3.0 has no concept of a sheet, a drawing or 2D — zero occurrences
across its schemas, documentation and changelog — and the schemas are closed,
with no `xs:any` anywhere. A `.bcf` file is also a zip, so git-friendliness
requires storing exploded and zipping only on export. buildingSMART do exactly
that in their own test cases.

## Anchoring: the decision that drives the build

The requirement that annotations stay locked to a drawing is satisfied by
choosing the right coordinate system, not by writing follow logic. Store markup
in world metres and moving the drawing on the sheet changes only the placement
transform — the annotation follows for free.

That hides three distinct anchor classes, and naming them explicitly matters
more than any file-format choice:

| Anchor | Stored as | Behaviour |
| --- | --- | --- |
| Model-anchored | World metres | Follows the drawing when it moves on the sheet; appears in every view that sees it |
| Element-anchored | Offset from a GlobalId's placement | Also follows the element when it moves *in the model*; breaks if the element is deleted |
| Sheet-anchored | Paper millimetres | Deliberately does not follow a drawing — general notes, titleblock marks |

All three are needed. Model-anchored annotations appearing in plan *and*
elevation is both the main benefit and a hazard, so each annotation also needs a
visibility scope: this view only, or every view.

One detail already solved by borrowing `ifc://`: its `@<commit>` component pins
a redline to the exact model state it was drawn against. BCF's own
`Header/Files` offers only a filename and a date, which cannot reliably detect
staleness. With a commit hash, ifcurl's visual diff can show what changed
between then and now.

## How the parts fit

```mermaid
flowchart LR
    B["<b>Bonsai</b>
    Drawing SVG: 4x4 plane,
    paper transform, guids
    GPU decorator overlay"]

    S["<b>SketchSpace</b> — the new work
    Coordinate bridge
    Markup store, anchors
    Canvas and socket link"]

    I["<b>ifcurl</b>
    ifc:// viewpoints
    BCF 3.0 via forge issues
    Visual diffs per commit"]

    R["<b>Project repo on our own forge</b>
    IFC, layouts and drawings already tracked together,
    with the markup records beside them"]

    B -- "geometry" --> S
    S -- "markup" --> B
    S -- "ifc://" --> I
    S -- "writes records" --> R
    I -- "resolves at a commit" --> R

    style S fill:#e7f1fb,stroke:#1a73e8,stroke-width:2px
```

Bonsai already publishes the geometry and the transforms; ifcurl already turns a
view into a URL and a topic into a forge issue; the repo already holds the
model, the sheets and the drawings together. SketchSpace adds the markup layer
in the middle and writes its records into that same repo.

## Steps forward

Each phase ends in something demonstrable, and each is independently useful if
the next never happens.

1. **Prove the coordinate bridge.** Given a sheet and a clicked point, emit an
   `ifc://` URL that opens that drawing's view with the hit-tested element
   selected. No Blender, no forge, no schema decisions. If the round trip does
   not land back on the clicked pixel, everything downstream needs rethinking —
   so this goes first. ifcurl's repo discovery resolves the URL to our actual
   local clone rather than a cache copy.
2. **Decide the anchor model and markup record.** Pick the three anchor classes,
   then define the on-disk record: one folder per redline, holding each mark's
   geometry and anchor, plus the group's viewpoint and commit. Write it next to
   the layouts in the project repo. Reviewable in a pull request at this point,
   with no Bonsai work at all.
3. **Live display in Bonsai.** A decorator subclass drawing markup in the
   drawing camera view, fed over the existing socket channel. This is the moment
   the original request is actually satisfied.
4. **BCF projection and promotion.** Emit `Lines`, `Components` and an
   `OrthogonalCamera` for external tools, and add an optional *promote to
   drawing content* verb that converts an accepted redline into real
   `IfcAnnotation` — Bonsai already has `REVISION_CLOUD`, `TEXT_LEADER` and
   `LINEWORK` types waiting.

Phase 1 is also the highest-leverage contribution upstream. ifcurl's own *Copy
view URL* issue has been deferred twice, while SketchSpace can generate
drawing-view URLs from the SVG metadata with Blender closed. Delivering that
primitive is the best argument for getting the two parameters we need added to
the spec.

## Risks and open decisions

**Where the conversation lives is a real trade, not an oversight.** ifcurl's BCF
API stores nothing — topics are forge issues, projected on demand. That is
reviewable, notifiable and BCF-exposed, but it is a database, not git. The
resolution proposed here is to split the two: markup geometry in git, where
diffing it is genuinely valuable, and the conversation in the forge, where
review conversation belongs anyway.

**Two upstream gaps.** An `ifc://` URL has no aspect ratio and no way to say
*sheet A01, drawing DETAIL 1*, so paper extents and drawing identity have to be
carried in the markup record until the spec gains them. BCF does have
`AspectRatio`, so the omission is addressable upstream.

**Moving targets.** Bonsai's ifcurl integration is active and a JSON-RPC
connector protocol is in flight, with its specification not yet published in the
repo. Build against the URL spec, the URL parser and the BCF REST routes, which
are stable. Do not couple to the connector yet.

**Machine-written state in git churns.** ifcurl's own issue tracker shows the
failure mode: noop commits, auto-export disabled by a guard, and a commit titled
*"Export issues.jsonl without memories (all memories forgotten)"*. A markup
store needs a deliberate answer to what gets written and when, or it will churn
and occasionally lose things. One folder per redline keeps diffs legible and
conflicts rare; debouncing to a meaningful unit of work keeps history
meaningful.

**Deployment is no longer a blocker.** The Forgejo Go patch was deleted — all
features now work with an asset-only deploy plus an nginx proxy, which are
conventions Gitea shares. Whether the BCF and access routes work against Gitea's
API is an afternoon's test, not a rebuild.

### Needs deciding before Phase 2

- [ ] Does a redline print on an issued sheet? If yes, the sheet renderer needs
      a second compositing path kept in step with the canvas.
- [ ] Commit granularity: per edit, debounced, or on topic close?
- [ ] Does the markup store stay readable with ifcurl absent? Recommended as the
      hedge against coupling to a single-maintainer project.
