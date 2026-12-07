import HeavenProofs
import Lean.Data.Json

/-!
Prints test cases from the proven models, as JSON, one case per line:
`lake exe cases > ../control-panel/test/unit/proven-cases.json`

`control-panel/test/unit/proofs.test.ts` runs the TypeScript on every case and fails if it ever answers
differently from the model the proofs are about. CI regenerates this file and fails if it is out of date.
-/

open HeavenProofs

def ofChars (cs : List Char) : String := cs.foldl String.push ""
def jsonStr (s : String) : String := (Lean.Json.str s).compress

/-! ## CPU alert: minute averages in tenths of a percent, and the event (if any) after each minute -/

/-- Levels around the thresholds: 69.9% is calm, 70% is not; 89.9% is not busy, 90% is. -/
def levels : List Nat := [0, 350, 699, 700, 800, 899, 900, 950, 1000]

def lcg (x : Nat) : Nat := (1103515245 * x + 12345) % 2147483648

/-- A made-up CPU history: the level mostly stays the same from one minute to the next, so there are
    long busy and calm stretches as well as short ones. -/
def cpuSequence (seed len : Nat) : List Nat := Id.run do
  let mut x := seed
  let mut cur := 0
  let mut out : Array Nat := #[]
  for _ in [0:len] do
    x := lcg x
    if (x / 65536) % 100 < 15 then
      x := lcg x
      cur := levels.getD ((x / 65536) % levels.length) 0
    out := out.push cur
  return out.toList

def cpuEvents (tenths : List Nat) : List (Option CpuAlert.Event) := Id.run do
  let mut s := CpuAlert.State.initial
  let mut out : Array (Option CpuAlert.Event) := #[]
  for t in tenths do
    let r := CpuAlert.step s (CpuAlert.classify t)
    s := r.1
    out := out.push r.2
  return out.toList

def eventJson : Option CpuAlert.Event → String
  | none => "null"
  | some .busy => "\"busy\""
  | some .calm => "\"calm\""

def cpuCase (tenths : List Nat) : String :=
  "{\"tenths\":[" ++ ",".intercalate (tenths.map toString) ++ "],\"events\":["
    ++ ",".intercalate ((cpuEvents tenths).map eventJson) ++ "]}"

def cpuCases : List String :=
  (List.range 300).map fun i => cpuCase (cpuSequence (i * 7919 + 1) 90)

/-! ## Storage paths: every combination of up to three awkward pieces, plus limits -/

def pieces : List (List Char) :=
  ["a", "b.txt", ".", "..", "", "...", "..a", "a..", "%2e%2e", "x\\y", " ", "é", "😀", "a\x00b"].map String.toList

def combos : Nat → List (List (List Char))
  | 0 => [[]]
  | n + 1 => (combos n).flatMap fun c => pieces.map fun p => p :: c

def join (segs : List (List Char)) : List Char := List.intercalate ['/'] segs

def emoji : List Char := "😀".toList

def specials : List (List Char) :=
  [ "", "/", "///", "a/b/", "//a//", "/a", "\x1f", "\x7f", "a\nb", "a\tb", "..\\..", "a/..../b", "a/ /b",
    "../../etc/passwd", "a/../../b", "./a", "a/.", "C:\\x" ].map String.toList ++
  [ List.replicate 255 'a', List.replicate 256 'a',
    join (List.replicate 4 (List.replicate 255 'a')) ++ ['/', 'b', 'c'],   -- 1024 characters
    join (List.replicate 4 (List.replicate 255 'a')) ++ ['/', 'b', 'c', 'd'], -- 1025
    (List.replicate 127 emoji).flatten, (List.replicate 128 emoji).flatten,  -- 254 and 256 in JavaScript
    join (List.replicate 4 (List.replicate 127 emoji).flatten),               -- 1019
    join (List.replicate 5 (List.replicate 127 emoji).flatten) ]              -- 1274

def pathInputs : List (List Char) :=
  ((combos 1 ++ combos 2 ++ combos 3).map join) ++
  ((combos 2).map fun c => '/' :: join c) ++
  ((combos 2).map fun c => join c ++ ['/']) ++
  specials

def pathCase (input : List Char) : String :=
  match StoragePath.check input with
  | .ok segs => "{\"input\":" ++ jsonStr (ofChars input) ++ ",\"ok\":" ++ jsonStr (ofChars (join segs)) ++ "}"
  | .error e => "{\"input\":" ++ jsonStr (ofChars input) ++ ",\"error\":" ++ jsonStr e ++ "}"

def main : IO Unit := do
  IO.println "{\"cpu\":["
  IO.println (",\n".intercalate cpuCases)
  IO.println "],\"paths\":["
  IO.println (",\n".intercalate (pathInputs.map pathCase))
  IO.println "]}"
