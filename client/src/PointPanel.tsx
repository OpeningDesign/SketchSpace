/**
 * What is at this point on the sheet.
 *
 * Alt+click anywhere on a sheet and this says where that point is in the
 * building and which elements it is on. It is the question a reviewer asks out
 * loud - "which wall is this?" - and the one an anchored redline has to be able
 * to answer, so it is worth having on its own and worth having first.
 *
 * Everything shown comes from the drawing SVG, which means it answers with
 * Blender closed and the model unloaded. That is how most people will read a
 * board.
 *
 * Distances are in paper millimetres, because that is what the pointer is
 * pointing at: 1 mm on a 1:4 detail is 4 mm of building and on a 1:50 plan it is
 * 50, and a click should mean the same gesture either way. A point in open paper
 * says what was nearest and how far, so a near miss reads differently from empty
 * space.
 */
import { useEffect, useState } from "react";

import type { PointAnswer } from "./api";

type Props = {
  answer: PointAnswer | null;
  error: string | null;
  busy: boolean;
  onClose: () => void;
  /** The model chosen for this sheet, when the project tracks more than one. */
  model: string | null;
  onModel: (model: string) => void;
};

const metres = (n: number) => n.toFixed(4);
/** A convenience conversion, not a claim about the model's own units. */
const feet = (n: number) => (n / 0.3048).toFixed(3);

/** When a model was last written - the usual tell between a live one and a snapshot. */
const day = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

export const PointPanel = ({ answer, error, busy, onClose, model, onModel }: Props) => {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [answer]);

  // Escape closes it, like any other transient thing on the canvas.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  if (!answer && !error && !busy) {
    return null;
  }

  return (
    <aside className="pointinfo" aria-label="What is at this point">
      <header>
        <strong>At this point</strong>
        <button type="button" onClick={onClose} aria-label="Close">
          ×
        </button>
      </header>

      {busy && <p className="pointinfo__note">looking…</p>}
      {error && <p className="pointinfo__note pointinfo__bad">{error}</p>}

      {answer && !error && (
        <>
          <p className="pointinfo__note">
            {answer.sheet.x.toFixed(1)} , {answer.sheet.y.toFixed(1)} mm on the sheet
          </p>

          {answer.reason && <p className="pointinfo__note pointinfo__bad">{answer.reason}</p>}

          {answer.drawing && (
            <p className="pointinfo__note">
              <strong>{answer.drawing.name}</strong>
              {answer.drawing.scale ? ` · ${answer.drawing.scale}` : ""}
            </p>
          )}

          {answer.model && (
            <dl className="pointinfo__coords">
              <dt>in the model</dt>
              <dd>
                {metres(answer.model.x)} , {metres(answer.model.y)} , {metres(answer.model.z)} m
              </dd>
              <dd className="pointinfo__dim">
                {feet(answer.model.x)} , {feet(answer.model.y)} , {feet(answer.model.z)} ft
              </dd>
            </dl>
          )}

          {answer.hits.length > 0 ? (
            <ul className="pointinfo__hits">
              {answer.hits.map((hit) => (
                <li key={hit.guid}>
                  <span className="pointinfo__class">{hit.ifcClass ?? "?"}</span>
                  <span className="pointinfo__name">{hit.name ?? ""}</span>
                  <span className="pointinfo__dim">
                    {hit.inside ? "inside" : `${hit.distance.toFixed(2)} mm`}
                  </span>
                  <code>{hit.guid}</code>
                </li>
              ))}
            </ul>
          ) : (
            answer.model && (
              <p className="pointinfo__note pointinfo__dim">
                {answer.nearest
                  ? `nothing on that point; nearest is ${
                      answer.nearest.ifcClass ?? "?"
                    } at ${answer.nearest.distance.toFixed(2)} mm`
                  : "nothing drawn near that point"}
              </p>
            )
          )}

          {/* The URL names the model at a ref. If the file on disk has moved on
              from that ref, the URL resolves to something other than what is
              being looked at - which has to be said, not buried. */}
          {answer.repo?.dirty && (
            <p className="pointinfo__note pointinfo__bad">
              {answer.repo.model} has uncommitted changes, so {answer.repo.ref} is not what you
              see
            </p>
          )}
          {/* Several tracked models and nothing to tell them apart: `testy.ifc`
              is a variant of the real one, down to the GlobalIds, so asking
              which file holds the element does not settle it. Which model a
              redline anchors to is not a thing to guess at, so it is asked. */}
          {answer.repo && answer.repo.candidates.length > 1 && (
            <label className="pointinfo__model">
              <span>{answer.repo.model ? "model" : "which model is this sheet from?"}</span>
              <select
                value={answer.repo.model ?? model ?? ""}
                onChange={(event) => onModel(event.target.value)}
              >
                {!answer.repo.model && <option value="">choose…</option>}
                {answer.repo.candidates.map((candidate) => (
                  <option key={candidate.path} value={candidate.path}>
                    {candidate.path.split("/").pop()} — {day(candidate.modified)}
                  </option>
                ))}
              </select>
              {!answer.repo.model && (
                <small>
                  {answer.repo.candidates.length} models are committed beside this sheet and
                  nothing in them says which is current — an old snapshot has the same sheets
                  and the same GlobalIds. The newest is usually the live one. Asked once per
                  sheet.
                </small>
              )}
            </label>
          )}
          {!answer.repo && answer.model && (
            <p className="pointinfo__note pointinfo__dim">this project is not in git, so there is no URL</p>
          )}

          {answer.url && (
            <div className="pointinfo__url">
              <code>{answer.url}</code>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(answer.url!).then(() => setCopied(true));
                }}
              >
                {copied ? "copied" : "copy"}
              </button>
            </div>
          )}
        </>
      )}
    </aside>
  );
};
