/-!
# Storage paths never leave their bucket

The rule in `control-panel/src/storage.ts` (`resolvePath`): a path a user sends ("images/2026/cat.png") is

1. stripped of slashes at the start and end, then refused if it is empty, longer than 1024 characters, or
   contains a control character or a backslash;
2. split on "/", and refused if any piece is empty, "." or "..", or is longer than 255 characters;
3. joined to the bucket's folder.

What is proven here: **every path that `resolvePath` accepts stays inside its bucket**, and it lands exactly
on the folders the user named (`accepted_stays_inside`). So no path, however strange, can reach another
bucket, the server's own files or anything else on disk. The opposite also holds: a ".." that would climb out
is always refused (`climbing_out_is_refused`).

Characters are counted the way JavaScript counts them (UTF-16 units), so the limits match the TypeScript.
`Cases.lean` prints thousands of paths with the answer this model gives, and a unit test checks that
`resolvePath` gives the same answer for every one of them.
-/

namespace HeavenProofs.StoragePath

/-- A file or folder name, as characters. -/
abbrev Segment := List Char

/-- What Node's `path.resolve(bucket, …)` does with each piece of a path. `here` is the folder reached so
    far, deepest first. `none` means a ".." climbed out of the bucket. -/
def resolveIn (here : List Segment) : List Segment → Option (List Segment)
  | [] => some here
  | s :: rest =>
    if s = [] ∨ s = ['.'] then resolveIn here rest
    else if s = ['.', '.'] then
      match here with
      | [] => none
      | _ :: up => resolveIn up rest
    else resolveIn (s :: here) rest

/-- A piece `resolvePath` refuses outright. -/
def badSegment (s : Segment) : Bool := s.isEmpty || s == ['.'] || s == ['.', '.']

/-- JavaScript's `.length`: characters outside the Basic Multilingual Plane count twice. -/
def jsLength (cs : List Char) : Nat := cs.foldl (fun n c => n + if c.val > 0xFFFF then 2 else 1) 0

/-- `/[\u0000-\u001f\u007f\\]/` -/
def badChar (c : Char) : Bool := c.val < 0x20 || c.val == 0x7f || c == '\\'

/-- `"a//b".split("/")` is `["a", "", "b"]`. -/
def splitSlash : List Char → List Segment
  | [] => [[]]
  | c :: cs =>
    match splitSlash cs with
    | [] => [[c]]
    | first :: rest => if c = '/' then [] :: first :: rest else (c :: first) :: rest

/-- `input.replace(/^\/+|\/+$/g, "")` -/
def trimSlashes (cs : List Char) : List Char :=
  ((cs.dropWhile (· == '/')).reverse.dropWhile (· == '/')).reverse

/-- `resolvePath(bucket, input)`: the pieces of the path, or the error it answers with. -/
def check (input : List Char) : Except String (List Segment) :=
  let raw := trimSlashes input
  if raw.isEmpty then .error "Path is required"
  else if 1024 < jsLength raw then .error "Path is too long"
  else if raw.any badChar then .error "Path contains invalid characters"
  else
    let segs := splitSlash raw
    match segs.find? (fun s => badSegment s || decide (255 < jsLength s)) with
    | some s => if badSegment s then .error "Path contains an invalid segment"
                else .error "A file or folder name is too long"
    | none => .ok segs

/-! ## Proofs -/

theorem not_bad {s : Segment} (h : badSegment s = false) : ¬(s = [] ∨ s = ['.']) ∧ s ≠ ['.', '.'] := by
  simp only [badSegment, Bool.or_eq_false_iff, List.isEmpty_eq_false_iff, beq_eq_false_iff_ne, ne_eq] at h
  obtain ⟨⟨h1, h2⟩, h3⟩ := h
  exact ⟨fun h => h.elim h1 h2, h3⟩

/-- Pieces that are not empty, "." or "..": each one goes one folder deeper, so the walk never climbs. -/
theorem valid_walk (segs : List Segment) :
    ∀ here, (∀ s ∈ segs, badSegment s = false) → resolveIn here segs = some (segs.reverse ++ here) := by
  induction segs with
  | nil => intro here _; rfl
  | cons s rest ih =>
    intro here hv
    obtain ⟨h12, h3⟩ := not_bad (hv s (by simp))
    simp only [resolveIn]
    rw [ite_eq_right h12, ite_eq_right h3, ih (s :: here) (fun x hx => hv x (by simp [hx]))]
    simp

/-- Every piece of an accepted path is a real name. -/
theorem accepted_segments_good (input : List Char) (segs : List Segment) (h : check input = .ok segs) :
    ∀ s ∈ segs, badSegment s = false := by
  unfold check at h
  simp only at h
  split at h
  · simp at h
  · split at h
    · simp at h
    · split at h
      · simp at h
      · split at h
        · split at h <;> simp at h
        · rename_i hfind
          simp only [Except.ok.injEq] at h
          subst h
          intro s hs
          have := List.find?_eq_none.mp hfind s hs
          simp only [Bool.or_eq_true, decide_eq_true_eq, not_or] at this
          simpa using this.1

/-- **An accepted path stays in its bucket**, and lands exactly on the folders it names. -/
theorem accepted_stays_inside (input : List Char) (segs : List Segment) (h : check input = .ok segs) :
    resolveIn [] segs = some segs.reverse := by
  simpa using valid_walk segs [] (accepted_segments_good input segs h)

/-- A path whose ".." would climb out of the bucket is always refused. -/
theorem climbing_out_is_refused (input : List Char) (segs : List Segment)
    (climbs : resolveIn [] segs = none) (pieces : splitSlash (trimSlashes input) = segs) :
    ∀ ok, check input ≠ .ok ok := by
  intro ok h
  have hv := accepted_segments_good input ok h
  have same : ok = segs := by
    rw [← pieces]
    unfold check at h
    simp only at h
    split at h
    · simp at h
    · split at h
      · simp at h
      · split at h
        · simp at h
        · split at h
          · split at h <;> simp at h
          · simp only [Except.ok.injEq] at h
            exact h.symm
  subst same
  rw [valid_walk ok [] hv] at climbs
  simp at climbs

end HeavenProofs.StoragePath
