/**
 * The frame's geometry and its filtergraph are the pure half of compositing.
 * These pin what a wrong number would cost: a film that no longer fits the
 * canvas, or captions overlaid from the wrong input once the frame takes one.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { frameBox, overlayFilterComplex } from "../src/composite.mjs";

const VIEWPORT = { width: 1000, height: 700 };

test("no frame unless the style turns it on", () => {
  assert.equal(frameBox(VIEWPORT, undefined), null);
  assert.equal(frameBox(VIEWPORT, { show: false, inset: 40 }), null);
});

test("the film keeps its aspect and sits centred inside the inset", () => {
  const b = frameBox(VIEWPORT, { show: true, inset: 50, radius: 10, color: "#083344" });
  assert.deepEqual(b, { x: 72, y: 50, w: 856, h: 600, radius: 10, color: "#083344" });
  assert.ok(Math.abs(b.w / b.h - 1000 / 700) < 0.005);
});

test("every edge lands on an even pixel, at any inset", () => {
  for (let inset = 0; inset <= 400; inset += 7) {
    const b = frameBox(VIEWPORT, { show: true, inset });
    for (const n of [b.x, b.y, b.w, b.h]) assert.equal(n % 2, 0, `inset ${inset}`);
    assert.ok(b.x + b.w <= VIEWPORT.width && b.y + b.h <= VIEWPORT.height, `inset ${inset}`);
  }
});

test("an inset too large for the canvas still leaves a film", () => {
  const b = frameBox(VIEWPORT, { show: true, inset: 5000 });
  assert.ok(b.w > 0 && b.h > 0);
  assert.ok(b.x >= 0 && b.y >= 0);
});

test("the radius cannot exceed half the film's short side", () => {
  const b = frameBox(VIEWPORT, { show: true, inset: 50, radius: 9999 });
  assert.equal(b.radius, 300);
});

test("nothing to draw gives no graph", () => {
  assert.equal(overlayFilterComplex([]), null);
});

test("captions alone overlay from input 1, as before", () => {
  const g = overlayFilterComplex([{ y: 646, start: 1, end: 2 }]);
  assert.equal(g.filter, "[0:v][1:v]overlay=x=0:y=646:enable='between(t,1.000,2.000)'[capd]");
  assert.equal(g.out, "[capd]");
});

test("a frame takes input 1 and captions are laid over it at full size", () => {
  const box = frameBox(VIEWPORT, { show: true, inset: 50 });
  const g = overlayFilterComplex([{ y: 646, start: 1, end: 2 }], box, VIEWPORT);
  assert.equal(
    g.filter,
    "[0:v]scale=856:600:flags=lanczos,pad=1000:700:72:50[film];[film][1:v]overlay=0:0[framed];" +
      "[framed][2:v]overlay=x=0:y=646:enable='between(t,1.000,2.000)'[capd]",
  );
  assert.equal(g.out, "[capd]");
});

test("a frame with no captions is its own output", () => {
  const box = frameBox(VIEWPORT, { show: true, inset: 50 });
  const g = overlayFilterComplex([], box, VIEWPORT);
  assert.equal(g.out, "[framed]");
});
