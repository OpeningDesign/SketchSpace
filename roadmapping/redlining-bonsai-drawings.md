# Redlining Bonsai Drawings

Ryan Schultz · 2026-12-05

The idea: mark up a Bonsai sheet in your browser, and watch those marks appear
live in Blender's drawing view. Each mark knows which part of the building it
points at, travels with the drawing if you move it on the sheet, and is tracked
in git alongside the model — so you can see who drew what, when, and against
which version.

## What you would actually do

1. In Blender, hit **Open Layout** on a sheet as you do now. It opens in
   SketchSpace in your browser instead of Inkscape.
2. Draw on it. A cloud round a detail, an arrow, a note — the usual redlining
   marks, with the usual drawing tools.
3. As you draw over a wall or a door, the mark quietly picks up which element it
   landed on. You do not have to tell it.
4. Back in Blender, the marks are **already there**, drawn over the drawing
   view. No export, no reload, no round trip.
5. Group the marks that say one thing, the ordinary way you group anything on a
   canvas — the cloud, the leader and the note — and that group becomes one
   issue on your git server: a thread you can assign, comment on and close, like
   any other. One remark, one issue, however many strokes it took to make it.
6. When the redline is agreed, you can turn it into real drawing content: a
   revision cloud that actually prints on the sheet.

Step 6 is the part worth dwelling on. A redline and a drawing annotation are
different things. A redline is somebody saying *look at this*; an annotation is
part of the document. Today those collapse into each other — you draw a cloud in
Blender and it is instantly part of the drawing, whether or not anyone agreed to
it. Keeping them apart, with a deliberate step between, is most of the point.

## Why the marks stay put

```text
  ┌─ A01 ─────────────────┬────┐        ┌─ A01 ─────────────────┬────┐
  │  ┌───────────────┐    │    │        │                       │    │
  │  │  DETAIL 1  ◌  │    │    │  ───▶  │    ┌───────────────┐  │    │
  │  │               │    ├────┤        │    │  DETAIL 1  ◌  │  ├────┤
  │  └───────────────┘    │    │        │    │               │  │    │
  │                       │    │        │    └───────────────┘  │    │
  └───────────────────────┴────┘        └───────────────────────┴────┘
       you cloud a detail                 someone relays the sheet;
                                                the cloud follows
```

The trick is that a mark is not stored as a position on a piece of paper. It is
stored as a position in the building. Where it lands on the sheet is worked out
afterwards, from wherever the drawing happens to sit — so moving the drawing
moves the mark, and nobody has to maintain that.

The same logic has a useful side effect: a cloud round a window can show up in
the plan *and* in the elevation, because both views look at the same window.
Whether you want that is per mark, so you can say this view only.

## If you know GitHub issues, you already know this part

Your model lives in a git repo. The sheets and drawings are in there too. The
marks would go in the same repo, so the whole review has one history.

| What you know | What it is here |
| --- | --- |
| An issue | A redline thread — title, status, assignee, comments |
| A comment with a screenshot | A comment with a live link that reopens the exact drawing view |
| A commit hash | Which version of the model the mark was drawn against |
| A pull request diff | The redlines that changed, next to pictures of what changed in the model |
| Closing an issue | Agreeing the redline, and optionally promoting it to real drawing content |

The link in row two is the interesting one. It is an `ifc://` URL, a short piece
of text that encodes the repo, the exact commit, the camera position and which
elements are selected. Paste it in an issue and your git server renders a
preview image. Click it and the model opens at that view. It is a permalink for
a viewpoint.

Because the link carries a commit, a mark drawn three weeks ago can tell you it
was drawn against an older model — and show you what has changed since. That is
the bit that is genuinely hard to do any other way.

None of this is a new standard. It is **BCF**, the format Revit, Navisworks and
Solibri already speak, served straight out of your issues. Somebody on Revit can
pull the redlines into their tool without knowing SketchSpace exists.

## What it would not do

- **It is not a 3D markup tool.** Marks are drawn on a drawing, in the plane of
  that drawing. Scribbling in mid-air in the 3D viewport is a different problem.
- **It does not edit the model.** A cloud round a wall says the wall needs
  looking at. It does not move the wall.
- **A mark tied to a deleted element loses its anchor.** It will still show
  where you drew it, but it can no longer say what it pointed at.
- **Not every mark should follow the building.** A general note in the corner of
  the sheet belongs to the sheet, not to a drawing, and stays put when drawings
  move around it.
- **BCF cannot carry everything.** The format has no concept of a sheet, and its
  only drawing primitive is a straight line segment. Other tools will see your
  redlines as an approximation; SketchSpace and Bonsai see them properly. That
  is a limit of the standard, not of the implementation.

## Where it stands today

Most of the hard parts already exist, built by other people for other reasons.
That is what makes this feel reachable rather than speculative.

| Piece | State |
| --- | --- |
| Sheets open from Blender into SketchSpace in the browser | Working today |
| Bonsai drawings already record their camera and tag each element with its IFC id | Working today — it is in every drawing file, unused |
| Blender can already draw custom overlays in a drawing view | Working today, used for dimensions and clouds |
| `ifc://` viewpoint links, previews in issues, BCF served from issues | Working today, in the ifcurl project |
| Marks that know where they are and stay there | **The missing piece** |

So the work is one component, not a system: taking a point you clicked on a
sheet and working out where that is in the building. Everything else is already
sitting there waiting to be connected.

The first step is small and provable: click a spot on a sheet and get back a
link that opens the model at that view, with the element you clicked already
selected. If that lands on the right pixel, the rest follows. If it does not,
better to find out in an afternoon than after building on top of it.
