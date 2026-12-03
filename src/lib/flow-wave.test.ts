import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_WAVE_PARTICLES,
  DEFAULT_WAVE_STRANDS,
  evaluateParticlePosition,
  evaluateWaveY,
  resolveActivitySpeedMultiplier,
  resolveWavePalette,
  wrapUnit,
} from "./flow-wave.ts";

test("resolveWavePalette returns distinct light and dark RGB triplets", () => {
  const dark = resolveWavePalette(true);
  const light = resolveWavePalette(false);

  assert.notEqual(dark.teal, light.teal);
  assert.notEqual(dark.dotCore, light.dotCore);
  for (const val of Object.values(dark)) {
    assert.match(val, /^\d+,\s*\d+,\s*\d+$/);
  }
  for (const val of Object.values(light)) {
    assert.match(val, /^\d+,\s*\d+,\s*\d+$/);
  }
});

test("resolveActivitySpeedMultiplier scales idle < hover < active", () => {
  const idle = resolveActivitySpeedMultiplier("idle");
  const hover = resolveActivitySpeedMultiplier("hover");
  const active = resolveActivitySpeedMultiplier("active");

  assert.ok(idle > 0);
  assert.ok(hover > idle);
  assert.ok(active > hover);
});

test("wrapUnit keeps normalized coordinates in [0, 1)", () => {
  assert.equal(wrapUnit(0), 0);
  assert.ok(Math.abs(wrapUnit(1.25) - 0.25) < 1e-9);
  assert.ok(Math.abs(wrapUnit(-0.2) - 0.8) < 1e-9);
});

test("evaluateWaveY produces finite bounded coordinates and reacts to pointer", () => {
  const strand = DEFAULT_WAVE_STRANDS[3];
  const height = 320;
  const base = evaluateWaveY(strand, 0.5, height, 1.0);
  assert.ok(Number.isFinite(base));
  assert.ok(base > 0 && base < height);

  const deflected = evaluateWaveY(strand, 0.5, height, 1.0, {
    xNorm: 0.5,
    yNorm: strand.baseYRatio - 0.05,
    active: true,
    strength: 1,
  });
  assert.ok(Number.isFinite(deflected));
  assert.notEqual(deflected, base);
});

test("evaluateParticlePosition tracks strand curves and wraps horizontally", () => {
  const width = 640;
  const height = 300;
  const strandParticle = DEFAULT_WAVE_PARTICLES.find((p) => p.strandIndex !== null)!;
  const ambientParticle = DEFAULT_WAVE_PARTICLES.find((p) => p.strandIndex === null)!;

  const pos1 = evaluateParticlePosition(
    strandParticle,
    DEFAULT_WAVE_STRANDS,
    width,
    height,
    10,
    2.5,
  );
  assert.ok(pos1.x >= 0 && pos1.x < width);
  assert.ok(pos1.y >= 0 && pos1.y <= height);
  assert.ok(pos1.alpha >= 0.2 && pos1.alpha <= 1);

  const expectedY = evaluateWaveY(
    DEFAULT_WAVE_STRANDS[strandParticle.strandIndex!],
    pos1.x / width,
    height,
    2.5,
  );
  assert.ok(Math.abs(pos1.y - expectedY) < 1e-6);

  const posAmbient = evaluateParticlePosition(
    ambientParticle,
    DEFAULT_WAVE_STRANDS,
    width,
    height,
    250,
    4.0,
  );
  assert.ok(posAmbient.x >= 0 && posAmbient.x < width);
  assert.ok(posAmbient.y >= 0 && posAmbient.y <= height);
  assert.ok(posAmbient.alpha >= 0.2 && posAmbient.alpha <= 1);
});
