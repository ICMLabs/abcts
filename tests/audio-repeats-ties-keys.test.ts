import { describe, expect, it } from "vitest";

import { flattenAudio } from "../src/audio/flatten.js";
import { parse } from "../src/parser/parser.js";

/**
 * Small tunes and the notes abcjs 6.7.3 plays for each, as `pitch@start x length` in eighths.
 * The expected values are abcjs's own output, not derived here.
 */
const CASES: readonly (readonly [string, readonly (readonly [string, string])[]])[] = [
 [
  "an open tie waits for its pitch",
  [
   [
    "X:1\nL:1/8\nK:C\nC-DC-DC\n",
    "60@0x2 62@1x1 62@3x1 60@4x1"
   ],
   [
    "X:1\nL:1/8\nK:C\nC-D|C-|C\n",
    "60@0x3 62@1x1"
   ],
   [
    "X:1\nL:1/8\nK:C\nC-z C-\n",
    "60@0x2"
   ],
   [
    "X:1\nL:1/8\nK:C\n[CE]-[EG]-[CE]\n",
    "60@0x2 64@0x3 67@1x1"
   ],
   [
    "X:1\nL:1/8\nK:C\n[C-E-]D[EC]\n",
    "60@0x2 64@0x2 62@1x1"
   ],
   [
    "X:1\nL:1/8\nK:C\n[Ce-g-]2[egG]2\n",
    "60@0x2 76@0x2 79@0x4 67@2x2 76@2x2"
   ],
   [
    "X:1\nL:1/8\nK:C\nC-D{e}C-\n",
    "60@0x2 62@1x1"
   ],
   [
    "X:1\nL:1/8\nK:C\n[C-E] C- [CE]\n",
    "60@0x3 64@0x1 64@2x1"
   ],
   [
    "X:1\nL:1/8\nK:C\n-CDEF|\n",
    "60@0x1 62@1x1 64@2x1 65@3x1"
   ]
  ]
 ],
 [
  "a tie into an ending",
  [
   [
    "X:1\nL:1/8\nK:C\nC-|1CD:|2CD|\n",
    "60@0x2 62@2x1 60@3x2 62@5x1"
   ],
   [
    "X:1\nL:1/8\nK:C\nC|1D-:|2D|\n",
    "60@0x1 62@1x1 60@2x1 62@3x1"
   ],
   [
    "X:1\nL:1/8\nK:C\nC F-|[1D F-:|\n[2F|\n",
    "60@0x1 65@1x4 62@2x1 60@4x1"
   ]
  ]
 ],
 [
  "grace notes with no note left in the bar",
  [
   [
    "X:1\nL:1/8\nK:C\nCDE{c}|G\n",
    "60@0x1 62@1x1 64@2x1 67@3x1"
   ],
   [
    "X:1\nL:1/8\nK:C\nCDE{c}|]\n",
    "60@0x1 62@1x1 64@2x1"
   ]
  ]
 ],
 [
  "a second ending at the end of a line",
  [
   [
    "X:1\nL:1/8\nK:C\nA|A:|2\ng|\n",
    "69@0x1 69@1x1 79@2x1"
   ],
   [
    "X:1\nL:1/8\nK:C\nA|A:|2\ngab|a|]\n",
    "69@0x1 69@1x1 79@2x1 81@3x1 83@4x1 81@5x1"
   ]
  ]
 ],
 [
  "an ending no repeat closes",
  [
   [
    "X:1\nL:1/8\nK:C\n|1|2d\n",
    "74@0x1 74@1x1"
   ],
   [
    "X:1\nL:1/8\nK:C\nC|1D|2E|]\n",
    "60@0x1 62@1x1 64@2x1 60@3x1 64@4x1"
   ],
   [
    "X:1\nL:1/8\nK:C\nC|1D:|2E||F|1G||2A|]\n",
    "60@0x1 67@1x1 69@2x1 60@3x1 69@4x1"
   ]
  ]
 ],
 [
  "going back restores the opening key",
  [
   [
    "X:1\nL:1/8\nK:G\nf|[K:Am]f:|\n",
    "78@0x1 77@1x1 78@2x1 77@3x1"
   ],
   [
    "X:1\nL:1/8\nK:G\nf|1[K:D]c|[K:Am]c:|2c|\n",
    "78@0x1 73@1x1 72@2x1 78@3x1 72@4x1"
   ]
  ]
 ],
 [
  "a line that opens with a note and a colon",
  [
   [
    "X:1\nL:1/8\nK:C\nd:|\n",
    "74@0x1 74@1x1"
   ],
   [
    "X:1\nL:1/8\nK:C\nf|\nd:|\n",
    "77@0x1 74@1x1 77@2x1 74@3x1"
   ],
   [
    "X:1\nL:1/8\nK:C\nc:|e\n",
    "72@0x1 72@1x1"
   ]
  ]
 ],
 [
  "the bagpipe keys",
  [
   [
    "X:1\nL:1/8\nK:HP\ncfg\n",
    "73@0x1 78@1x1 79@2x1"
   ],
   [
    "X:1\nL:1/8\nK:Hp\ncfg\n",
    "73@0x1 78@1x1 79@2x1"
   ],
   [
    "X:1\nL:1/8\nK:Hp =c\ncfg\n",
    "72@0x1 78@1x1 79@2x1"
   ]
  ]
 ],
 [
  "a bar rest is as long as the first meter",
  [
   [
    "X:1\nL:1/8\nM:C\nK:C\nc4|\nM:6/8\nE2Z:|D\n",
    "72@0x4 64@4x2 72@14x4 64@18x2"
   ],
   [
    "X:1\nL:1/8\nM:3/4\nK:C\nZ|D\n",
    "62@6x1"
   ]
  ]
 ],
 [
  "chord names",
  [
   [
    "X:1\nL:1/8\nK:C\n\"Db7#11\"C4\n",
    "60@0x4"
   ],
   [
    "X:1\nL:1/8\nK:C\n\"Dm9\"C4\n",
    "60@0x4"
   ],
   [
    "X:1\nL:1/8\nK:C\n\"G7sus4\"C4\n",
    "60@0x4"
   ],
   [
    "X:1\nL:1/8\nK:C\n\"Cmaj13\"C4\n",
    "60@0x4"
   ],
   [
    "X:1\nL:1/8\nK:C\n\"Fadd9\"C4\n",
    "60@0x4"
   ]
  ]
 ]
];

const TEMPOS: readonly (readonly [string, number])[] = [["X:1\nL:1/8\nQ:1/2=75\nM:2/2\nK:C\nQ:1/4=150\nM:3/4\nC|\n",150],["X:1\nL:1/8\nQ:3/8=100\nM:6/8\nK:C\nM:3/4\nC|\n",150]];

const play = (abc: string) => {
  const score = parse(abc, { mode: "abcjs-strict" }).scores[0];
  if (score === undefined) throw new Error("no score");
  return flattenAudio(score);
};

const eighths = (x: number): number => +(x * 8).toFixed(3);

const heard = (abc: string): string =>
  play(abc)
    .tracks.flat()
    .flatMap((e) => (e.cmd === "note" ? [e] : []))
    .sort((a, b) => a.start - b.start || a.pitch - b.pitch)
    .map((e) => `${e.pitch}@${eighths(e.start)}x${eighths(e.duration)}`)
    .join(" ");

for (const [rule, tunes] of CASES) {
  describe(rule, () => {
    it.each(tunes)("%j", (abc, expected) => {
      expect(heard(abc)).toBe(expected);
    });
  });
}

describe("the tempo counts beats of the first music's meter", () => {
  it.each(TEMPOS)("%j", (abc, qpm) => {
    expect(play(abc).tempo).toBe(qpm);
  });
});
