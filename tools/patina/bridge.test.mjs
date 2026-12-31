import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { applyPatinaToGlb, buildPatinaExportArgs, encodeImageBytes, ensurePatinaExport } from './bridge.mjs';
import { blendRnm, compositeMaterial, dilateGutters, evalColorMask, rgbToHsv } from './compositor.mjs';
import { inspectGlb, readAccessor, readGlb, repackGlbWithImages, writeGlb } from './glb.mjs';

function makeFlatRgba(w, h, r, g, b, a = 255) {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
  }
  return out;
}

// Build a minimal valid rigged-style GLB (1 textured quad, 2 bones, 1 animation channel) for round-trip tests.
function makeTestGlb(filePath, tmpDir) {
  const pos = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    1, 1, 0,
    0, 1, 0,
  ]);
  const norm = new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
  ]);
  const uv = new Float32Array([
    0.1, 0.9,
    0.9, 0.9,
    0.9, 0.1,
    0.1, 0.1,
  ]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const animTimes = new Float32Array([0, 1]);
  const animTrans = new Float32Array([0, 0, 0, 0, 0.5, 0]);

  // 32x32 baseColor: left half purple, right half glowing orange
  const baseRgba = new Uint8Array(32 * 32 * 4);
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      const o = (y * 32 + x) * 4;
      if (x < 16) {
        baseRgba[o] = 65; baseRgba[o + 1] = 45; baseRgba[o + 2] = 90; baseRgba[o + 3] = 255;
      } else {
        baseRgba[o] = 240; baseRgba[o + 1] = 140; baseRgba[o + 2] = 25; baseRgba[o + 3] = 255;
      }
    }
  }
  const normRgba = makeFlatRgba(32, 32, 128, 128, 255, 255);
  const ormRgba = makeFlatRgba(32, 32, 255, 180, 0, 255);

  const basePng = encodeImageBytes(baseRgba, 32, 32, 'png-rgb', tmpDir);
  const normPng = encodeImageBytes(normRgba, 32, 32, 'png-rgb', tmpDir);
  const ormPng = encodeImageBytes(ormRgba, 32, 32, 'png-rgb', tmpDir);

  const blobs = [];
  const views = [];
  const addView = (buf) => {
    const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
    const pad = (4 - (raw.length % 4)) % 4;
    const off = blobs.reduce((s, b) => s + b.length, 0);
    blobs.push(pad ? Buffer.concat([raw, Buffer.alloc(pad)]) : raw);
    views.push({ buffer: 0, byteOffset: off, byteLength: raw.length });
    return views.length - 1;
  };

  const bvPos = addView(pos);
  const bvNorm = addView(norm);
  const bvUv = addView(uv);
  const bvIdx = addView(indices);
  const bvTimes = addView(animTimes);
  const bvTrans = addView(animTrans);
  const bvBase = addView(basePng);
  const bvNrm = addView(normPng);
  const bvOrm = addView(ormPng);

  const json = {
    asset: { version: '2.0', generator: 'patina-bridge-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      { name: 'root', children: [1] },
      { name: 'quad', mesh: 0 },
    ],
    meshes: [
      {
        name: 'body',
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
            indices: 3,
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        name: 'body',
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1],
          roughnessFactor: 1,
          metallicFactor: 1,
          baseColorTexture: { index: 0 },
          metallicRoughnessTexture: { index: 2 },
        },
        occlusionTexture: { index: 2 },
        normalTexture: { index: 1, scale: 1 },
      },
    ],
    textures: [{ source: 0 }, { source: 1 }, { source: 2 }],
    images: [
      { bufferView: bvBase, mimeType: 'image/png' },
      { bufferView: bvNrm, mimeType: 'image/png' },
      { bufferView: bvOrm, mimeType: 'image/png' },
    ],
    accessors: [
      { bufferView: bvPos, componentType: 5126, count: 4, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: bvNorm, componentType: 5126, count: 4, type: 'VEC3' },
      { bufferView: bvUv, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: bvIdx, componentType: 5123, count: 6, type: 'SCALAR' },
      { bufferView: bvTimes, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
      { bufferView: bvTrans, componentType: 5126, count: 2, type: 'VEC3' },
    ],
    bufferViews: views,
    animations: [
      {
        name: 'Idle',
        samplers: [{ input: 4, output: 5, interpolation: 'LINEAR' }],
        channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
      },
    ],
    buffers: [{ byteLength: blobs.reduce((s, b) => s + b.length, 0) }],
  };

  writeGlb(filePath, json, Buffer.concat(blobs));
}

test('blendRnm preserves identity and stays unit-length', () => {
  const [x1, y1, z1] = blendRnm(0.3, -0.4, Math.sqrt(1 - 0.09 - 0.16), 0, 0, 1);
  assert.ok(Math.abs(x1 - 0.3) < 1e-5);
  assert.ok(Math.abs(y1 + 0.4) < 1e-5);
  assert.ok(Math.abs(Math.hypot(x1, y1, z1) - 1) < 1e-5);

  const [x2, y2, z2] = blendRnm(0, 0, 1, 0.25, 0.35, Math.sqrt(1 - 0.0625 - 0.1225));
  assert.ok(Math.abs(x2 - 0.25) < 1e-5);
  assert.ok(Math.abs(y2 - 0.35) < 1e-5);
  assert.ok(Math.abs(Math.hypot(x2, y2, z2) - 1) < 1e-5);
});

test('evalColorMask isolates warm orange from purple and supports hue wrap-around', () => {
  const [hOrange] = rgbToHsv(240 / 255, 140 / 255, 25 / 255);
  assert.ok(hOrange > 20 && hOrange < 45);

  const orangeSpec = { hue: [15, 50], sat_min: 0.4, val_min: 0.3, feather: 0.1 };
  assert.ok(evalColorMask(240 / 255, 140 / 255, 25 / 255, orangeSpec) > 0.95);
  assert.ok(evalColorMask(65 / 255, 45 / 255, 90 / 255, orangeSpec) < 0.05);

  const redWrapSpec = { hue: [345, 15], sat_min: 0.5, feather: 0.05 };
  assert.ok(evalColorMask(1, 0.05, 0.05, redWrapSpec) > 0.95);
  assert.ok(evalColorMask(0.05, 1, 0.05, redWrapSpec) < 0.01);
});

test('dilateGutters bleeds covered island colors outward into uncovered pixels', () => {
  const w = 8, h = 8;
  const buf = makeFlatRgba(w, h, 0, 0, 0, 255);
  const covered = new Uint8Array(w * h);
  covered[4 * w + 4] = 1;
  buf[(4 * w + 4) * 4] = 200;
  buf[(4 * w + 4) * 4 + 1] = 100;
  buf[(4 * w + 4) * 4 + 2] = 50;
  dilateGutters([buf], covered, w, h, 2);
  assert.equal(buf[(4 * w + 5) * 4], 200);
  assert.equal(buf[(4 * w + 6) * 4], 200);
  assert.equal(buf[(4 * w + 7) * 4], 0);
});

test('Patina CLI export args and content-hash caching work with a decoupled runner stub', () => {
  const dir = mkdtempSync(join(tmpdir(), 'patina-cache-test-'));
  try {
    const recipe = join(dir, 'scales.pat');
    writeFileSync(recipe, 'material(base=surface(albedo="#332244", roughness=0.6))\n');

    const logFile = join(dir, 'invocations.log');
    const stub = join(dir, 'fake-patina');
    writeFileSync(
      stub,
      `#!/bin/sh
echo "$@" >> "${logFile}"
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi
done
mkdir -p "$out"
echo '{"ok":true}'
`
    );
    chmodSync(stub, 0o755);

    const runner = { mode: 'bin', cmd: stub, argsPrefix: [], patinaDir: dir };
    const args = buildPatinaExportArgs(runner, recipe, join(dir, 'out'), { size: 512, supersample: 2, device: 'cpu' });
    assert.deepEqual(args, ['export', recipe, '-o', join(dir, 'out'), '--size', '512', '--supersample', '2', '--profile', 'png', '--normal', 'gl', '--json', '--device', 'cpu']);

    const cacheRoot = join(dir, 'cache');
    const first = ensurePatinaExport({ recipePath: recipe, cacheRoot, size: 512, supersample: 2, device: 'cpu', patinaRunner: runner });
    assert.equal(first.cached, false);

    const second = ensurePatinaExport({ recipePath: recipe, cacheRoot, size: 512, supersample: 2, device: 'cpu', patinaRunner: runner });
    assert.equal(second.cached, true);
    assert.equal(second.mapsDir, first.mapsDir);

    const invocations = readFileSync(logFile, 'utf8').trim().split('\n');
    assert.equal(invocations.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('applyPatinaToGlb runs triplanar multi-layer PBR + emissive and preserves animations & geometry verbatim', () => {
  const dir = mkdtempSync(join(tmpdir(), 'patina-glb-e2e-'));
  try {
    const inGlb = join(dir, 'in.glb');
    const outGlb = join(dir, 'out.glb');
    makeTestGlb(inGlb, dir);

    // Create two synthetic Patina PNG map sets (scales + molten emissive)
    const scalesDir = join(dir, 'maps_scales');
    const moltenDir = join(dir, 'maps_molten');
    mkdirSync(scalesDir);
    mkdirSync(moltenDir);

    writeFileSync(join(scalesDir, 'scales_albedo.png'), encodeImageBytes(makeFlatRgba(16, 16, 160, 150, 170), 16, 16, 'png-rgb', dir));
    writeFileSync(join(scalesDir, 'scales_normal.png'), encodeImageBytes(makeFlatRgba(16, 16, 170, 140, 240), 16, 16, 'png-rgb', dir));
    writeFileSync(join(scalesDir, 'scales_roughness.png'), encodeImageBytes(makeFlatRgba(16, 16, 100, 100, 100), 16, 16, 'png-rgb', dir));
    writeFileSync(join(scalesDir, 'scales_metallic.png'), encodeImageBytes(makeFlatRgba(16, 16, 40, 40, 40), 16, 16, 'png-rgb', dir));
    writeFileSync(join(scalesDir, 'scales_ao.png'), encodeImageBytes(makeFlatRgba(16, 16, 220, 220, 220), 16, 16, 'png-rgb', dir));

    writeFileSync(join(moltenDir, 'molten_albedo.png'), encodeImageBytes(makeFlatRgba(16, 16, 255, 170, 40), 16, 16, 'png-rgb', dir));
    writeFileSync(join(moltenDir, 'molten_roughness.png'), encodeImageBytes(makeFlatRgba(16, 16, 60, 60, 60), 16, 16, 'png-rgb', dir));
    writeFileSync(join(moltenDir, 'molten_emissive.png'), encodeImageBytes(makeFlatRgba(16, 16, 255, 110, 10), 16, 16, 'png-rgb', dir));

    const cfgPath = join(dir, 'patina.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        materials: {
          body: {
            layers: [
              { maps_dir: scalesDir, projection: 'triplanar', mode: 'detail', tile_size: 0.5, normal_strength: 1.0, roughness_strength: 1.0, metallic_strength: 1.0, ao_strength: 1.0 },
              { maps_dir: moltenDir, projection: 'triplanar', mode: 'detail', tile_size: 0.5, color_mask: { hue: [15, 50], sat_min: 0.4, val_min: 0.3, feather: 0.1 }, emissive_strength: 0.8 },
            ],
          },
        },
      })
    );

    const res = applyPatinaToGlb({ inGlb, outGlb, configPath: cfgPath });
    assert.equal(res.materials.length, 1);
    assert.equal(res.materials[0].hasEmissive, true);
    assert.ok(res.materials[0].triTexelsCovered > 500);

    // Verify geometry, animation, and newly attached emissive texture in the repacked GLB
    const before = readGlb(inGlb);
    const after = readGlb(outGlb);
    const info = inspectGlb(after.json, after.bin);
    assert.equal(info.animations.length, 1);
    assert.equal(info.animations[0].name, 'Idle');
    assert.ok(info.materials[0].textures.emissive !== null);
    assert.deepEqual(
      Array.from(readAccessor(after.json, after.bin, 0).data),
      Array.from(readAccessor(before.json, before.bin, 0).data)
    );
    assert.deepEqual(
      Array.from(readAccessor(after.json, after.bin, 5).data),
      Array.from(readAccessor(before.json, before.bin, 5).data)
    );
    assert.equal(after.json.asset.extras.patina_bridge.materials[0], 'body');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
