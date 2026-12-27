/**
 * Which repository, commit and model a project's sheets belong to.
 *
 * An `ifc://` URL names a model *at a ref*, so a redline that points at one is
 * only meaningful if the repo and the commit are the real ones. A URL saying
 * `example.org/acme/project` can be checked for shape and nothing else.
 *
 * Both of Ryan's project trees turned out to be git repositories with the IFC
 * tracked, which is the precondition the whole annotation plan rests on. A
 * project that is not in git still works everywhere else in SketchSpace, so this
 * answers with `inRepo: false` rather than failing.
 *
 * Nothing here opens the IFC. It only asks git where things are.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export type ProjectRepo = {
  inRepo: boolean;
  /** The repository root on disk. */
  root: string | null;
  /** `host/org/repo`, or `user@host/org/repo` for an ssh remote. */
  repo: string | null;
  /** `heads/<branch>`, or a commit hash on a detached head. */
  ref: string;
  /** The short hash the ref currently points at, for display. */
  head: string | null;
  /** The model's path inside the repository, if exactly one was identified. */
  model: string | null;
  /**
   * Every tracked `.ifc` beside the layouts, newest first, with when it was
   * last written - which is usually what tells a live model from an old
   * snapshot kept beside it. Nothing in the files themselves says which is
   * current: a snapshot has the same sheets and the same GlobalIds.
   */
  candidates: { path: string; modified: number }[];
  /** The model has uncommitted changes, so `ref` is not what is on screen. */
  dirty: boolean;
};

/**
 * `https://host/org/repo.git` and `git@host:org/repo.git` both become the
 * scheme's `host/org/repo`. An ssh remote keeps its user, which is how ifcurl
 * tells the two transports apart.
 */
const repoFromRemote = (remote: string): string | null => {
  const https = /^https?:\/\/([^/]+)\/(.+?)(?:\.git)?$/.exec(remote);
  if (https) {
    return `${https[1]}/${https[2]}`;
  }
  const ssh = /^([^@]+)@([^:]+):(.+?)(?:\.git)?$/.exec(remote);
  return ssh ? `${ssh[1]}@${ssh[2]}/${ssh[3]}` : null;
};

/**
 * Which of several models holds a given element.
 *
 * A project can track more than one `.ifc` - Ryan's troubleshooting project has
 * the real model and a `testy.ifc` beside it - and which one a redline anchors
 * to is not something to infer from a filename. But it is not a guess either:
 * the drawing names the elements it shows, an IFC file is text, and a GlobalId
 * appears in it literally. So ask which file contains the element and the answer
 * is definitive.
 *
 * A plain substring search, with no IFC parser, because the question is only
 * "does this string occur". Results are cached per file and invalidated by
 * mtime, since a click should not re-read the model and a model being written by
 * Blender will have moved on.
 *
 * Large files are skipped rather than loaded: this runs on a click, and reading
 * a few hundred megabytes to disambiguate two candidates is the wrong trade. A
 * project that big can name its model explicitly.
 */
const HUGE = 128 * 1024 * 1024;
const containsCache = new Map<string, { mtimeMs: number; size: number; guids: Map<string, boolean> }>();

const modelContains = (file: string, guid: string): boolean | null => {
  let stats;
  try {
    stats = statSync(file);
  } catch {
    return null;
  }
  if (stats.size > HUGE) {
    return null;
  }

  let entry = containsCache.get(file);
  if (!entry || entry.mtimeMs !== stats.mtimeMs || entry.size !== stats.size) {
    entry = { mtimeMs: stats.mtimeMs, size: stats.size, guids: new Map() };
    containsCache.set(file, entry);
  }
  const remembered = entry.guids.get(guid);
  if (remembered !== undefined) {
    return remembered;
  }

  try {
    const found = readFileSync(file, "latin1").includes(guid);
    entry.guids.set(guid, found);
    return found;
  } catch {
    return null;
  }
};

const mtimeOf = (file: string): number => {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};

const empty: ProjectRepo = {
  inRepo: false,
  root: null,
  repo: null,
  ref: "HEAD",
  head: null,
  model: null,
  candidates: [],
  dirty: false,
};

/**
 * Read the repository behind a layout file.
 *
 * `modelOverride` names the model for a project holding more than one. Without
 * it, a single tracked `.ifc` beside the layouts is taken as the model and
 * several are reported as candidates rather than guessed between - which model a
 * redline anchors to is not a thing to infer from a filename.
 */
export type RepoOptions = {
  /**
   * Which model to use, as a repo-relative or absolute path.
   *
   * Matched against the models actually found beside the layouts, and ignored if
   * it matches none - so a value arriving from a browser can only ever select
   * one of this project's own tracked models, never name a file of its own.
   */
  prefer?: string | null;
  /** A GlobalId from the drawing, used to tell several models apart. */
  identify?: string | null;
};

export const readProjectRepo = (
  layoutPath: string,
  { prefer, identify }: RepoOptions = {},
): ProjectRepo => {
  const dir = dirname(layoutPath);
  const git = (...args: string[]): string | null => {
    const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  };

  const root = git("rev-parse", "--show-toplevel");
  if (!root) {
    return empty;
  }

  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  const head = git("rev-parse", "--short", "HEAD");
  const remote = git("remote", "get-url", "origin");

  // Bonsai keeps the model beside the layouts directory, so the project is the
  // directory holding it.
  const projectDir = dirname(dir);
  let candidates: string[];
  try {
    candidates = readdirSync(projectDir)
      .filter((f) => f.toLowerCase().endsWith(".ifc"))
      .map((f) => join(projectDir, f));
  } catch {
    candidates = [];
  }

  const tracked = candidates.filter((f) => git("ls-files", "--error-unmatch", f) !== null);
  const asRepoPath = (f: string) => relative(root, f).split("\\").join("/");
  const same = (a: string, b: string) => a.split("\\").join("/").toLowerCase() === b.split("\\").join("/").toLowerCase();

  let model: string | null = null;
  if (prefer) {
    model =
      tracked.find((f) => same(f, resolve(prefer)) || same(asRepoPath(f), prefer)) ?? null;
  }
  if (!model && tracked.length === 1) {
    model = tracked[0]!;
  }
  if (!model && identify && tracked.length > 1) {
    // Exactly one model holding the element is an answer. Two means the same
    // GlobalId is in both files - which happens, `testy.ifc` being a variant of
    // the project's own model - and is a question this cannot settle. Better to
    // say so and be told than to pick the wrong model silently: which model a
    // redline anchors to is not a thing to guess at.
    const holding = tracked.filter((f) => modelContains(f, identify) === true);
    if (holding.length === 1) {
      model = holding[0]!;
    }
  }

  return {
    inRepo: true,
    root,
    repo: remote ? repoFromRemote(remote) : null,
    ref: branch && branch !== "HEAD" ? `heads/${branch}` : (head ?? "HEAD"),
    head,
    model: model ? asRepoPath(model) : null,
    // Always listed, so a caller can offer the choice rather than only report
    // that there was one to make. Newest first: an old snapshot committed
    // beside the live model is the usual reason there is more than one.
    candidates: tracked
      .map((f) => ({ path: asRepoPath(f), modified: mtimeOf(f) }))
      .sort((a, b) => b.modified - a.modified),
    dirty: model ? Boolean(git("status", "--porcelain", "--", model)) : false,
  };
};
