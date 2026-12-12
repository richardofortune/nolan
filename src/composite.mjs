/**
 * Post-compositing — frame a finished recording and draw captions ON TOP of it.
 *
 * The expensive part of a demo is driving the real app through every
 * interaction. The captions are the part you restyle. So `post` mode records
 * the app CLEAN (cursor and clicks burned in, no caption bar) plus a segment
 * manifest, and this module paints the captions back on afterwards with ffmpeg.
 *
 * The payoff is the README's biggest-remaining-win: restyling captions — new
 * colours, a different preset, a variant tweak — becomes a re-encode (seconds)
 * instead of a re-film (minutes), because the clean master and the segments are
 * kept and only this pass re-runs.
 *
 * The rasteriser reuses the SAME browser that films, so composited captions are
 * pixel-identical in look to the burned-in ones — but painting captions on a
 * blank page has no app and no interactions, so it is the fast pass.
 *
 * Word-level animation (karaoke / the pill highlight) survives compositing: a
 * highlighted caption is rendered as a SEQUENCE of stills — one per word-state
 * plus a resting frame — each overlaid on its own sub-window. Word timing is
 * derived from length, mirroring the burn-mode reveal. (Per-character typewriter
 * is not sequenced in post; a plain caption composites as a single resting still.)
 */
import { chromium } from "playwright";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { paintPalette } from "./caption.mjs";

/* ------------------------------ word timing ------------------------------- */

/**
 * The sequence of highlight states for one word-animated caption, tiling
 * [segStart, segEnd]. Each state names the active word index: -1 is the settle
 * frame with nothing lit yet, and the final state is the resting frame with
 * every word lit. Pure — the timing is unit-testable without a browser. Mirrors
 * the burn-mode reveal: total sweep = text.length * readingSpeed, split across
 * words by their length, after an optional `sweepDelay` seconds of settle.
 */
export function wordSchedule(text, readingSpeed, segStart, segEnd, sweepDelay = 0) {
  const words = text.split(/\s+/).filter(Boolean);
  const n = words.length;
  if (!n) return [{ active: 0, start: segStart, end: segEnd }];
  const totalWordChars = words.reduce((a, w) => a + w.length, 0) || 1;
  const totalMs = text.length * readingSpeed;
  const states = [];
  // The settle sits in front of the sweep rather than eating into it, so a
  // delay never makes the words go by faster.
  let cum = Math.max(0, sweepDelay) * 1000;
  if (cum > 0) states.push({ active: -1, start: segStart, end: segStart + cum / 1000 });
  for (let i = 0; i < n; i++) {
    const start = segStart + cum / 1000;
    cum += Math.max(90, (words[i].length / totalWordChars) * totalMs);
    states.push({ active: i, start, end: segStart + cum / 1000 });
  }
  states.push({ active: n, start: segStart + cum / 1000, end: segEnd }); // resting
  // Clamp into [segStart, segEnd] and keep each window non-negative.
  for (const s of states) {
    s.start = Math.max(segStart, Math.min(s.start, segEnd));
    s.end = Math.max(s.start, Math.min(s.end, segEnd));
  }
  return states;
}

/* -------------------------------- the frame ------------------------------- */

/**
 * Where the film sits when the style frames it: scaled to fit inside `inset`
 * pixels of border on every side, aspect kept, centred on a canvas that stays
 * the size of the viewport. Null when the style has no frame. Pure.
 *
 * The inset and radius are clamped rather than rejected, so a style that asks
 * for too much still produces a film.
 */
export function frameBox(viewport, frame) {
  if (!frame?.show) return null;
  const { width: W, height: H } = viewport;
  const inset = Math.max(0, Math.min(frame.inset ?? 48, Math.floor(Math.min(W, H) / 2) - 8));
  const k = Math.min((W - 2 * inset) / W, (H - 2 * inset) / H);
  // Even numbers throughout: the recording is 4:2:0, where ffmpeg snaps an odd
  // pad offset to the pixel before it and leaves a dark line down one edge.
  const even = (n) => 2 * Math.floor(n / 2);
  const w = even(W * k);
  const h = even(H * k);
  return {
    x: even((W - w) / 2),
    y: even((H - h) / 2),
    w,
    h,
    radius: Math.max(0, Math.min(frame.radius ?? 12, Math.min(w, h) / 2)),
    color: frame.color ?? "#16181D",
  };
}

/**
 * The frame as one still the size of the canvas: the frame colour everywhere,
 * with a transparent rounded hole where the film shows through. Laid OVER the
 * film, so the corners are rounded by covering them, which costs an overlay
 * instead of a per-pixel alpha mask on every frame.
 */
async function shootFrame(page, box, file) {
  await page.evaluate((b) => {
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";
    const hole = document.createElement("div");
    hole.id = "film-frame";
    hole.style.cssText =
      `position:fixed;left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;` +
      `border-radius:${b.radius}px;box-shadow:0 0 0 99999px ${b.color}`;
    document.body.appendChild(hole);
  }, box);
  await page.screenshot({ path: file, omitBackground: true });
  await page.evaluate(() => document.getElementById("film-frame").remove());
}

/* ----------------------------- the filtergraph ---------------------------- */

/**
 * Build the ffmpeg `-filter_complex` that frames the base video (if `box`) and
 * lays each caption clip over it for its own [start, end] window. Pure — no I/O.
 * Inputs are [0]=base video, then the frame still when there is a `box`, then
 * the clip PNGs in order. Returns null when there's nothing to draw.
 *
 * Captions go on after the frame, so they keep their full size and sit on the
 * canvas rather than shrinking with the film.
 *
 * @param {{y:number,start:number,end:number}[]} clips
 * @param {ReturnType<typeof frameBox>} [box]
 * @param {{width:number,height:number}} [viewport] required with `box`
 */
export function overlayFilterComplex(clips, box = null, viewport) {
  if (!clips.length && !box) return null;
  const chains = [];
  let prev = "[0:v]";
  let input = 1;
  if (box) {
    chains.push(
      `[0:v]scale=${box.w}:${box.h}:flags=lanczos,pad=${viewport.width}:${viewport.height}:${box.x}:${box.y}[film]`,
      `[film][${input++}:v]overlay=0:0[framed]`,
    );
    prev = "[framed]";
  }
  clips.forEach((c, i) => {
    const out = i === clips.length - 1 ? "[capd]" : `[v${i}]`;
    chains.push(
      `${prev}[${input + i}:v]overlay=x=0:y=${c.y}:enable='between(t,${c.start.toFixed(3)},${c.end.toFixed(3)})'${out}`,
    );
    prev = out;
  });
  return { filter: chains.join(";"), out: prev };
}

/* ------------------------------ rasterising ------------------------------- */

/** DOM identical to the burned-in rig, so composited captions match pixel-for-pixel. */
const PAINTER_INIT = `(() => {
  if (document.getElementById('film-cap')) return;
  document.documentElement.style.background = 'transparent';
  document.body.style.background = 'transparent';
  const bar = document.createElement('div');
  bar.id = 'film-cap';
  bar.innerHTML =
    '<span id="film-chip" style="display:none;align-items:center;gap:8px;flex:none">' +
    '<span id="film-av" style="width:26px;height:26px;display:flex;align-items:center;justify-content:center;font:600 12px ui-monospace,Menlo,monospace"></span>' +
    '<span id="film-name" style="font-size:14px;color:#c9cdd4;white-space:nowrap"></span>' +
    '<span style="color:#3a3e46">|</span></span><span id="film-text"></span>';
  document.body.appendChild(bar);
})()`;

/** Paint one caption state into the bar and screenshot it. `active` null → plain text. */
async function shoot(page, paint, text, actor, active, vh, file) {
  await page.evaluate(
    ([paint, text, actor, active]) => {
      const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
      const bar = document.getElementById("film-cap");
      bar.style.cssText = paint.bar;
      bar.style.transition = "none"; // a screenshot is a still — never catch a mid-transition frame
      const el = document.getElementById("film-text");
      el.style.cssText = paint.text;
      el.style.transition = "none";
      if (active === null) {
        el.textContent = text; // resting: full text, no caret
      } else {
        const pill = paint.highlightStyle === "pill";
        let wi = -1;
        el.innerHTML = text.split(/(\s+)/).map((w) => {
          if (/^\s+$/.test(w) || !w) return esc(w);
          wi++;
          const on = wi === active, past = wi < active;
          let s = "border-radius:.32em;padding:0 .16em;margin:0 -.16em;opacity:" + (past || on ? 1 : paint.dimOpacity) + ";";
          if (on) s += pill ? "background:" + paint.highlightColor + ";color:" + paint.color + ";" : "color:" + paint.highlightColor + ";";
          else if (past) s += "color:" + paint.color + ";";
          return '<span style="' + s + '">' + esc(w) + "</span>";
        }).join("");
      }
      const chip = document.getElementById("film-chip");
      if (paint.showChip && actor) {
        chip.style.display = "flex";
        const av = document.getElementById("film-av");
        av.style.background = actor.bg;
        av.style.color = actor.ink;
        av.style.borderRadius = actor.kind === "agent" ? "5px" : "50%";
        av.textContent = actor.kind === "agent" ? "▸" : actor.name[0];
        document.getElementById("film-name").textContent = actor.name;
      } else {
        chip.style.display = "none";
      }
    },
    [paint, text, actor, active],
  );
  const el = await page.$("#film-cap");
  const box = await el.boundingBox();
  await el.screenshot({ path: file, omitBackground: true });
  return paint.position === "top-center" ? 0 : Math.round(vh - box.height);
}

/**
 * Render every caption to timed clips. A plain caption → one resting clip; a
 * word-highlighted caption → one clip per word-state plus a resting clip, each
 * with its own sub-window.
 *
 * @returns {{file:string,y:number,start:number,end:number}[]}
 */
export async function renderCaptionClips(page, style, segments, dir) {
  const { paints } = paintPalette(style);
  const { height: vh } = style.encode.viewport;
  const readingSpeed = style.timing?.readingSpeed ?? 22;
  await page.evaluate(PAINTER_INIT);

  const clips = [];
  let idx = 0;
  for (const seg of segments) {
    const P = paints[seg.as || ""] || paints[""];
    if (P.activeWordHighlight) {
      const states = wordSchedule(seg.text, readingSpeed, seg.start, seg.end, P.sweepDelay);
      for (const st of states) {
        const file = join(dir, `${seg.id}-${idx}.png`);
        // active -1 is the settle frame, the last state is the resting frame
        const y = await shoot(page, P, seg.text, seg.actor, st.active, vh, file);
        clips.push({ file, y, start: st.start, end: st.end });
        idx++;
      }
    } else {
      const file = join(dir, `${seg.id}.png`);
      const y = await shoot(page, P, seg.text, seg.actor, null, vh, file);
      clips.push({ file, y, start: seg.start, end: seg.end });
    }
  }
  return clips;
}

/* ------------------------------ orchestration ----------------------------- */

const q = (s) => `"${s}"`;

/**
 * Frame `master` and draw `segments` onto it using `style`, returning the path
 * to a video the encode step can read. With no frame and no segments the master
 * is returned untouched — nothing to composite.
 *
 * The intermediate is lossless (ffv1) so the per-output encodes (gif palette,
 * h264) start from a clean frame, exactly as they did from the raw recording.
 */
export async function composeFilm(master, segments, style, { say = () => {} } = {}) {
  const box = frameBox(style.encode.viewport, style.frame);
  if (!segments.length && !box) return { path: master, cleanup: () => {} };

  const work = mkdtempSync(join(tmpdir(), "nolan-cap-"));
  const cleanup = () => rmSync(work, { recursive: true, force: true });
  try {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: style.encode.viewport });
    const stills = [];
    if (box) {
      stills.push(join(work, "frame.png"));
      await shootFrame(page, box, stills[0]);
    }
    const clips = segments.length ? await renderCaptionClips(page, style, segments, work) : [];
    await browser.close();

    const graph = overlayFilterComplex(clips, box, style.encode.viewport);
    const composed = join(work, "composed.mkv");
    const inputs = [...stills, ...clips.map((c) => c.file)].map((f) => `-i ${q(f)}`).join(" ");
    if (box) say(`· framing the film (${box.w}×${box.h} on ${box.color})`);
    if (clips.length) say(`· compositing ${segments.length} caption(s)${clips.length > segments.length ? ` (${clips.length} frames)` : ""}`);
    execSync(
      `ffmpeg -y -loglevel error -i ${q(master)} ${inputs} ` +
        `-filter_complex ${q(graph.filter)} -map ${q(graph.out)} -c:v ffv1 ${q(composed)}`,
      { stdio: "inherit" },
    );
    return { path: composed, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}
