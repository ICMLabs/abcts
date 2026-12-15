/**
 * **FIVE DIVERGENCES THE MusicNotationUI OPEN EDITION FOUND, EACH PINNED TO abcjs'S OWN BYTES.**
 *
 * The open edition renders abcts strict as-is and promises abcjs's output, so every case it
 * reported was diffed against abcjs 6.7.3 (2026-12-14). These are the ones that were ours:
 *
 *   - a chord symbol written AFTER an annotation was drawn before it (`layout.ts`, the
 *     `chordGroup` sort);
 *   - an inline `[Q:]` written after a `[K:]`, `[M:]` or clef was drawn ahead of them
 *     (`layout.ts`, `tempoIfBefore`);
 *   - a PostScript face (`Times`, `Times-Bold`) did not override `bold`/`italic`, and
 *     `%%titlefont`, `%%subtitlefont` and `%%annotationfont` dropped their weight and style
 *     altogether (`parseFontSpec`'s `strict`, the title and annotation rows);
 *   - `midiTranspose` moved a `clef=perc` voice (`transposeOfFactory`);
 *   - a mid-voice `%%MIDI channel 10` was ignored (`flatten.ts`, `case 'channel'`).
 *
 * The oracle is `open-edition-parity.json`, written by RUNNING abcjs — `dump-svg.js` at
 * `{staffwidth: 670}` for the SVGs and `getMidiFile(abc, {midiOutputType: 'encoded', …})`
 * for the MIDI files. The ABC and the expected output are abcjs's results, MIT.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { flattenAudio } from "../src/audio/flatten.js";
import { synth } from "../src/compat/index.js";
import { parse } from "../src/parser/parser.js";
import { renderAll } from "./render-all.js";

const oracle = JSON.parse(
  readFileSync(join(import.meta.dirname, "open-edition-parity.json"), "utf-8"),
) as {
  svg: Record<string, { abc: string; expected: string }>;
  midi: Record<string, { abc: string; options: Record<string, unknown>; expected: string }>;
};

describe("open-edition parity cases vs abcjs 6.7.3", () => {
  for (const [slug, c] of Object.entries(oracle.svg)) {
    it(`SVG is byte-exact — ${slug}`, () => {
      expect(renderAll(c.abc, { staffwidth: 670 })[0]?.svg).toBe(c.expected);
    });
  }
  for (const [slug, c] of Object.entries(oracle.midi)) {
    it(`MIDI is byte-exact — ${slug}`, () => {
      const got = synth.getMidiFile(c.abc, { ...c.options, midiOutputType: "encoded" } as never);
      expect(Array.isArray(got) ? got[0] : got).toBe(c.expected);
    });
  }
});

/**
 * `FlatAudio.voiceIds` — which voice each `voicesOff` index names. Checked against what abcjs silences:
 * `voicesOff: [3]` on this tune silences A's overlay (69, 71, 72, 74) and nothing else (measured 2026-12-14).
 */
describe("voiceIds", () => {
  it("is staff-major in %%score order, each staff's overlays after its voices", () => {
    const abc =
      "X:1\nM:4/4\nL:1/4\n%%score B (A C)\nV:A\nV:B clef=bass\nV:C\nK:C\n" +
      "[V:A] c d e f & A B c d|\n[V:B] C, D, E, F,|\n[V:C] G A B c|\n";
    const score = parse(abc, { mode: "abcjs-strict" }).scores[0];
    if (score === undefined) throw new Error("no tune");
    expect(flattenAudio(score).voiceIds).toEqual(["B", "A", "C", "A&1"]);
  });
});

