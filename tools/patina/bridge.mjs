#!/usr/bin/env node
// Decoupled Bloodlathe <-> Patina .glb post-process bridge.
//
// Subcommands:
//   node tools/patina/bridge.mjs inspect <model.glb> [--json]
//   node tools/patina/bridge.mjs init <model.glb> <patina.json> [--force]
//   node tools/patina/bridge.mjs apply <in.glb> <out.glb> --config <patina.json>
//        [--patina-dir DIR] [--cache-dir DIR] [--device cpu|gpu] [--dry] [--json]
//   node tools/patina/bridge.mjs check [--patina-dir DIR]
//
// Phase 1 (Patina export):
//   For any material/layer referencing a `.pat` recipe, invokes:
//     patina export <recipe.pat> -o <cache>/<key> --size <N> --profile png --normal gl [--supersample S] [--device D] --json
//   Pre-exported Patina PNG directories (`maps_dir`) work completely offline without running Patina.
//
// Phase 2 (GLB PBR compositor):
//   Reads embedded glTF textures + mesh geometry (POSITION, NORMAL, TEXCOORD_0), projects Patina PBR maps
//   via 3D triplanar baking or UV tiling, RNM-blends normals, packs ORM (R=AO, G=Roughness, B=Metallic),
//   dilates UV gutters, and writes a valid .glb with all bones, skins, and animations untouched.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { compositeMaterial } from './compositor.mjs';
import {
  extractImage,
  inspectGlb,
  readAccessor,
  readGlb,
  repackGlbWithImages,
  resolveTextureImageIndex,
  writeGlb,
} from './glb.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const IMGIO = join(HERE, 'imgio.py');

function die(msg, code = 1) {
  console.error(`patina-bridge: ${msg}`);
  process.exit(code);
}

// --------------------------------------------------------------------------- Image I/O via Pillow

function findPython() {
  for (const py of [process.env.PATINA_PYTHON, 'python3', 'python'].filter(Boolean)) {
    const r = spawnSync(py, ['-c', 'import PIL'], { stdio: 'ignore' });
    if (r.status === 0) return py;
  }
  die('Python 3 with Pillow (PIL) is required for PNG/JPEG decode/encode');
}

let _pythonBin = null;
function pythonBin() {
  if (!_pythonBin) _pythonBin = findPython();
  return _pythonBin;
}

export function decodeImageFile(imgPath, tmpDir, targetW = null, targetH = null) {
  const rawPath = join(tmpDir, `dec_${Math.random().toString(36).slice(2)}.raw`);
  const args = [IMGIO, 'decode', imgPath, rawPath];
  if (targetW && targetH) args.push(String(targetW), String(targetH));
  const r = spawnSync(pythonBin(), args, { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`failed to decode ${imgPath}: ${r.stderr || r.stdout}`);
  }
  const { width, height } = JSON.parse(r.stdout.trim());
  const rgba = new Uint8Array(readFileSync(rawPath));
  rmSync(rawPath, { force: true });
  return { width, height, rgba };
}

export function decodeImageBytes(bytes, ext, tmpDir, targetW = null, targetH = null) {
  const inPath = join(tmpDir, `in_${Math.random().toString(36).slice(2)}.${ext}`);
  writeFileSync(inPath, bytes);
  try {
    return decodeImageFile(inPath, tmpDir, targetW, targetH);
  } finally {
    rmSync(inPath, { force: true });
  }
}

export function encodeImageBytes(rgba, width, height, fmt, tmpDir, quality = 92) {
  const rawPath = join(tmpDir, `enc_${Math.random().toString(36).slice(2)}.raw`);
  const outExt = fmt === 'jpeg' || fmt === 'jpg' ? 'jpg' : 'png';
  const outPath = join(tmpDir, `enc_${Math.random().toString(36).slice(2)}.${outExt}`);
  writeFileSync(rawPath, rgba);
  try {
    const r = spawnSync(pythonBin(), [IMGIO, 'encode', rawPath, String(width), String(height), outPath, fmt, String(quality)], {
      encoding: 'utf8',
    });
    if (r.status !== 0) throw new Error(`failed to encode image (${fmt}): ${r.stderr || r.stdout}`);
    return readFileSync(outPath);
  } finally {
    rmSync(rawPath, { force: true });
    rmSync(outPath, { force: true });
  }
}

// --------------------------------------------------------------------------- Patina CLI discovery & export

export function discoverPatina(patinaDirArg = null) {
  if (process.env.PATINA_BIN) {
    return { mode: 'bin', cmd: process.env.PATINA_BIN, argsPrefix: [], patinaDir: patinaDirArg || process.env.PATINA_DIR || null };
  }
  const candidates = [
    patinaDirArg,
    process.env.PATINA_DIR,
    resolve(REPO_ROOT, '../patina-toolset'),
    resolve(REPO_ROOT, 'patina-toolset'),
  ].filter(Boolean);

  for (const dir of candidates) {
    const venvBin = join(dir, '.venv/bin/patina');
    if (existsSync(venvBin)) {
      return { mode: 'venv', cmd: venvBin, argsPrefix: [], patinaDir: dir };
    }
    if (existsSync(join(dir, 'pyproject.toml')) && existsSync(join(dir, 'patina/cli.py'))) {
      const uv = spawnSync('which', ['uv'], { encoding: 'utf8' });
      if (uv.status === 0 && uv.stdout.trim()) {
        return { mode: 'uv', cmd: uv.stdout.trim(), argsPrefix: ['run', '--project', dir, 'patina'], patinaDir: dir };
      }
    }
  }

  const onPath = spawnSync('which', ['patina'], { encoding: 'utf8' });
  if (onPath.status === 0 && onPath.stdout.trim()) {
    return { mode: 'path', cmd: onPath.stdout.trim(), argsPrefix: [], patinaDir: patinaDirArg || process.env.PATINA_DIR || null };
  }
  return null;
}

export function resolveRecipePath(recipeSpec, configDir, patinaDir) {
  if (isAbsolute(recipeSpec) && existsSync(recipeSpec)) return recipeSpec;
  const search = [
    resolve(configDir, recipeSpec),
    resolve(REPO_ROOT, recipeSpec),
    ...(patinaDir ? [resolve(patinaDir, recipeSpec), resolve(patinaDir, 'presets', recipeSpec)] : []),
  ];
  for (const p of search) {
    if (existsSync(p)) return p;
    if (!p.endsWith('.pat') && existsSync(`${p}.pat`)) return `${p}.pat`;
  }
  throw new Error(`Patina recipe not found: "${recipeSpec}" (searched ${search.join(', ')})`);
}

export function buildPatinaExportArgs(runner, recipePath, outDir, opts = {}) {
  const size = opts.size ?? 1024;
  const supersample = opts.supersample ?? 2;
  const args = [
    ...runner.argsPrefix,
    'export',
    recipePath,
    '-o', outDir,
    '--size', String(size),
    '--supersample', String(supersample),
    '--profile', 'png',
    '--normal', 'gl',
    '--json',
  ];
  if (opts.device) args.push('--device', opts.device);
  return args;
}

export function ensurePatinaExport({ recipePath, cacheRoot, size = 1024, supersample = 2, device = null, patinaRunner, dry = false }) {
  const bytes = readFileSync(recipePath);
  const hash = createHash('sha256')
    .update(bytes)
    .update(`|size=${size}|ss=${supersample}|normal=gl`)
    .digest('hex')
    .slice(0, 16);
  const stem = basename(recipePath, extname(recipePath));
  const outDir = join(cacheRoot, `${stem}-${hash}`);
  const stampFile = join(outDir, '.patina-bridge-cache.json');

  if (existsSync(stampFile)) {
    return { mapsDir: outDir, cached: true, command: null };
  }
  if (!patinaRunner) {
    throw new Error(
      `Patina CLI not found to export "${recipePath}". Install Patina (uv sync in patina-toolset), set PATINA_DIR / PATINA_BIN, or provide pre-exported PNGs via "maps_dir".`
    );
  }
  const args = buildPatinaExportArgs(patinaRunner, recipePath, outDir, { size, supersample, device });
  if (dry) {
    return { mapsDir: outDir, cached: false, command: [patinaRunner.cmd, ...args] };
  }

  mkdirSync(outDir, { recursive: true });
  const r = spawnSync(patinaRunner.cmd, args, { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error(`patina export failed (exit ${r.status}) for ${recipePath}:\n${r.stderr || r.stdout}`);
  }
  writeFileSync(stampFile, JSON.stringify({ recipe: recipePath, hash, size, supersample, exportedAt: new Date().toISOString() }, null, 2) + '\n');
  return { mapsDir: outDir, cached: false, command: [patinaRunner.cmd, ...args] };
}

// Discover Patina PNG channel files in a directory (`<prefix>_albedo.png` or `albedo.png`).
export function loadPatinaMaps(mapsDir, tmpDir) {
  if (!existsSync(mapsDir)) throw new Error(`Patina maps directory does not exist: ${mapsDir}`);
  const files = readdirSync(mapsDir).filter((f) => f.toLowerCase().endsWith('.png'));
  const channels = ['albedo', 'normal', 'roughness', 'metallic', 'ao', 'emissive', 'height'];
  const found = {};

  for (const ch of channels) {
    const exact = files.find((f) => f.toLowerCase() === `${ch}.png`);
    const suffixed = files.find((f) => f.toLowerCase().endsWith(`_${ch}.png`));
    const match = exact || suffixed;
    if (match) {
      found[ch] = decodeImageFile(join(mapsDir, match), tmpDir);
    }
  }
  if (!found.albedo && !found.normal && !found.roughness && !found.metallic && !found.ao) {
    throw new Error(`no Patina PBR PNG maps (*_albedo.png, *_normal.png, *_roughness.png, etc.) found in ${mapsDir}`);
  }
  return found;
}

// --------------------------------------------------------------------------- Node transform & geometry extraction

function mat4Identity() {
  const m = new Float64Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

function mat4Mul(a, b) {
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function nodeLocalMatrix(node) {
  if (Array.isArray(node.matrix) && node.matrix.length === 16) return Float64Array.from(node.matrix);
  const [tx, ty, tz] = node.translation || [0, 0, 0];
  const [qx, qy, qz, qw] = node.rotation || [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale || [1, 1, 1];
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
  const xx = qx * x2, xy = qx * y2, xz = qx * z2;
  const yy = qy * y2, yz = qy * z2, zz = qz * z2;
  const wx = qw * x2, wy = qw * y2, wz = qw * z2;
  return Float64Array.from([
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ]);
}

function computeMeshWorldMatrices(json) {
  const meshMats = new Map();
  const nodes = json.nodes || [];
  const visit = (nodeIdx, parentM) => {
    const node = nodes[nodeIdx];
    if (!node) return;
    const world = mat4Mul(parentM, nodeLocalMatrix(node));
    if (node.mesh !== undefined && !meshMats.has(node.mesh)) {
      // Skinned meshes are defined in mesh/bind space; keep identity if skinned so world scale matches rest bind pose.
      meshMats.set(node.mesh, node.skin !== undefined ? mat4Identity() : world);
    }
    for (const child of node.children || []) visit(child, world);
  };
  const sceneIdx = json.scene ?? 0;
  const roots = json.scenes?.[sceneIdx]?.nodes || [];
  for (const r of roots) visit(r, mat4Identity());
  return meshMats;
}

function transformPosNorm(pos, norm, m) {
  const outPos = new Float32Array(pos.length);
  const outNorm = new Float32Array(norm.length);
  const count = pos.length / 3;
  for (let i = 0; i < count; i++) {
    const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
    outPos[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
    outPos[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
    outPos[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];

    const nx = norm[i * 3], ny = norm[i * 3 + 1], nz = norm[i * 3 + 2];
    let tnx = m[0] * nx + m[4] * ny + m[8] * nz;
    let tny = m[1] * nx + m[5] * ny + m[9] * nz;
    let tnz = m[2] * nx + m[6] * ny + m[10] * nz;
    const l = Math.hypot(tnx, tny, tnz) || 1;
    outNorm[i * 3] = tnx / l;
    outNorm[i * 3 + 1] = tny / l;
    outNorm[i * 3 + 2] = tnz / l;
  }
  return { pos: outPos, norm: outNorm };
}

function extractMaterialPrimitives(json, bin, matIdx, meshWorldMats) {
  const prims = [];
  for (let mi = 0; mi < (json.meshes || []).length; mi++) {
    const mesh = json.meshes[mi];
    const wm = meshWorldMats.get(mi) || mat4Identity();
    for (const prim of mesh.primitives || []) {
      if ((prim.material ?? -1) !== matIdx) continue;
      if (prim.attributes.POSITION === undefined || prim.attributes.TEXCOORD_0 === undefined) continue;
      const posAcc = readAccessor(json, bin, prim.attributes.POSITION);
      const uvAcc = readAccessor(json, bin, prim.attributes.TEXCOORD_0);
      let normData;
      if (prim.attributes.NORMAL !== undefined) {
        normData = readAccessor(json, bin, prim.attributes.NORMAL).data;
      } else {
        normData = new Float32Array(posAcc.count * 3);
        for (let i = 0; i < posAcc.count; i++) normData[i * 3 + 1] = 1;
      }
      let indices;
      if (prim.indices !== undefined) {
        indices = readAccessor(json, bin, prim.indices).data;
      } else {
        indices = new Uint32Array(posAcc.count);
        for (let i = 0; i < posAcc.count; i++) indices[i] = i;
      }
      const { pos, norm } = transformPosNorm(posAcc.data, normData, wm);
      prims.push({ pos, norm, uv: uvAcc.data, indices });
    }
  }
  return prims;
}

// --------------------------------------------------------------------------- Main apply command

function makeFlatRgba(w, h, r, g, b, a = 255) {
  const buf = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    buf[o] = r; buf[o + 1] = g; buf[o + 2] = b; buf[o + 3] = a;
  }
  return buf;
}

function mimeToExt(mime) {
  if (!mime) return 'png';
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
  if (mime.includes('webp')) return 'webp';
  return 'png';
}

export function applyPatinaToGlb({ inGlb, outGlb, configPath, patinaDir = null, cacheDir = null, device = null, dry = false }) {
  const configDir = dirname(resolve(configPath));
  const cfgDoc = JSON.parse(readFileSync(configPath, 'utf8'));
  const materialsCfg = cfgDoc.materials || {};
  const defaults = cfgDoc.defaults || {};
  const patinaRunner = discoverPatina(patinaDir || cfgDoc.patina_dir || null);
  const resolvedPatinaDir = patinaRunner?.patinaDir || patinaDir || cfgDoc.patina_dir || null;
  const exportCache = cacheDir || resolve(configDir, '.patina-cache');

  const { json, bin } = readGlb(inGlb);
  const meshWorldMats = computeMeshWorldMatrices(json);
  const tmpDir = mkdtempSync(join(tmpdir(), 'bloodlathe-patina-'));

  const summary = {
    input: resolve(inGlb),
    output: resolve(outGlb),
    dry,
    patinaRunner: patinaRunner ? { mode: patinaRunner.mode, cmd: patinaRunner.cmd } : null,
    materials: [],
  };

  try {
    const replacedImages = new Map();
    const newImages = [];
    const pendingMaterialLinks = [];

    for (const [matName, rawMatSpec] of Object.entries(materialsCfg)) {
      if (!rawMatSpec || rawMatSpec.enabled === false) continue;
      const matIdx = (json.materials || []).findIndex((m) => m.name === matName);
      if (matIdx < 0) {
        const known = (json.materials || []).map((m) => m.name).join(', ');
        throw new Error(`material "${matName}" not found in ${inGlb} (available: ${known})`);
      }

      const rawLayers = Array.isArray(rawMatSpec.layers) ? rawMatSpec.layers : [rawMatSpec];
      const resolvedLayers = [];
      const exportCommands = [];

      for (const layerSpec of rawLayers) {
        const merged = { ...defaults, ...rawMatSpec, ...layerSpec };
        delete merged.layers;

        let mapsDir = null;
        if (merged.maps_dir) {
          mapsDir = isAbsolute(merged.maps_dir) ? merged.maps_dir : resolve(configDir, merged.maps_dir);
        } else if (merged.recipe) {
          const recipePath = resolveRecipePath(merged.recipe, configDir, resolvedPatinaDir);
          const exp = ensurePatinaExport({
            recipePath,
            cacheRoot: exportCache,
            size: merged.patina_size ?? defaults.patina_size ?? 1024,
            supersample: merged.supersample ?? defaults.supersample ?? 2,
            device: device ?? merged.device ?? defaults.device ?? null,
            patinaRunner,
            dry,
          });
          mapsDir = exp.mapsDir;
          if (exp.command) exportCommands.push(exp.command);
        } else {
          throw new Error(`material "${matName}" layer must specify either "recipe" (.pat) or "maps_dir"`);
        }

        if (!dry) {
          const maps = loadPatinaMaps(mapsDir, tmpDir);
          let maskImage = null;
          if (merged.mask_image) {
            const maskPath = isAbsolute(merged.mask_image) ? merged.mask_image : resolve(configDir, merged.mask_image);
            maskImage = decodeImageFile(maskPath, tmpDir);
          }
          resolvedLayers.push({ cfg: merged, maps, maskImage, mapsDir });
        } else {
          resolvedLayers.push({ cfg: merged, mapsDir });
        }
      }

      if (dry) {
        summary.materials.push({
          name: matName,
          layers: resolvedLayers.map((l) => ({
            projection: l.cfg.projection ?? 'triplanar',
            mode: l.cfg.mode ?? 'detail',
            mapsDir: l.mapsDir,
          })),
          exportCommands,
        });
        continue;
      }

      const mat = json.materials[matIdx];
      const pbr = mat.pbrMetallicRoughness || (mat.pbrMetallicRoughness = {});

      const baseImgIdx = resolveTextureImageIndex(json, pbr.baseColorTexture);
      const normImgIdx = resolveTextureImageIndex(json, mat.normalTexture);
      const ormImgIdx = resolveTextureImageIndex(json, pbr.metallicRoughnessTexture);
      const emImgIdx = resolveTextureImageIndex(json, mat.emissiveTexture);

      // Determine output resolution from existing baseColor or configured output_size
      let baseDecoded = null;
      if (baseImgIdx >= 0) {
        const ext = extractImage(json, bin, baseImgIdx);
        baseDecoded = decodeImageBytes(ext.bytes, mimeToExt(ext.mimeType), tmpDir);
      }
      const outW = rawMatSpec.output_size ?? defaults.output_size ?? baseDecoded?.width ?? 1024;
      const outH = rawMatSpec.output_size ?? defaults.output_size ?? baseDecoded?.height ?? 1024;

      const loadSlotOrFlat = (imgIdx, flatRgbaFn) => {
        if (imgIdx < 0) return flatRgbaFn();
        const ext = extractImage(json, bin, imgIdx);
        return decodeImageBytes(ext.bytes, mimeToExt(ext.mimeType), tmpDir, outW, outH).rgba;
      };

      const bcf = pbr.baseColorFactor || [1, 1, 1, 1];
      const baseRgba = baseDecoded && baseDecoded.width === outW && baseDecoded.height === outH
        ? baseDecoded.rgba
        : loadSlotOrFlat(baseImgIdx, () =>
            makeFlatRgba(outW, outH, Math.round(bcf[0] * 255), Math.round(bcf[1] * 255), Math.round(bcf[2] * 255), 255)
          );
      const normRgba = loadSlotOrFlat(normImgIdx, () => makeFlatRgba(outW, outH, 128, 128, 255, 255));
      const ormRgba = loadSlotOrFlat(ormImgIdx, () =>
        makeFlatRgba(outW, outH, 255, Math.round((pbr.roughnessFactor ?? 0.7) * 255), Math.round((pbr.metallicFactor ?? 0.0) * 255), 255)
      );
      const emissiveRgba = emImgIdx >= 0 ? loadSlotOrFlat(emImgIdx, () => makeFlatRgba(outW, outH, 0, 0, 0, 255)) : null;

      const primitives = extractMaterialPrimitives(json, bin, matIdx, meshWorldMats);
      const t0 = Date.now();
      const result = compositeMaterial({
        width: outW,
        height: outH,
        baseRgba,
        normRgba,
        ormRgba,
        emissiveRgba,
        primitives,
        layers: resolvedLayers,
        gutterPx: rawMatSpec.gutter_px ?? defaults.gutter_px ?? 8,
      });
      const bakeMs = Date.now() - t0;

      // Encode: albedo/emissive respect configured format (default png-rgb for lossless),
      // normal and ORM are ALWAYS lossless PNG to avoid JPEG artifacts in tangent/roughness channels.
      const albedoFmt = rawMatSpec.albedo_format ?? defaults.albedo_format ?? 'png-rgb';
      const albedoMime = albedoFmt === 'jpeg' || albedoFmt === 'jpg' ? 'image/jpeg' : 'image/png';
      const baseBytes = encodeImageBytes(result.baseRgba, outW, outH, albedoFmt, tmpDir);
      const normBytes = encodeImageBytes(result.normRgba, outW, outH, 'png-rgb', tmpDir);
      const ormBytes = encodeImageBytes(result.ormRgba, outW, outH, 'png-rgb', tmpDir);

      const queueSlot = (existingImgIdx, bytes, mimeType, slotName, bindFn) => {
        if (existingImgIdx >= 0) {
          replacedImages.set(existingImgIdx, { bytes, mimeType });
        } else {
          const newIdx = newImages.length;
          newImages.push({ name: `${matName}_${slotName}`, bytes, mimeType });
          pendingMaterialLinks.push({ newIdx, bindFn });
        }
      };

      queueSlot(baseImgIdx, baseBytes, albedoMime, 'albedo', (doc, texIdx) => {
        doc.materials[matIdx].pbrMetallicRoughness.baseColorTexture = { index: texIdx };
        doc.materials[matIdx].pbrMetallicRoughness.baseColorFactor = [1, 1, 1, 1];
      });
      queueSlot(normImgIdx, normBytes, 'image/png', 'normal', (doc, texIdx) => {
        doc.materials[matIdx].normalTexture = { index: texIdx, scale: 1 };
      });
      queueSlot(ormImgIdx, ormBytes, 'image/png', 'orm', (doc, texIdx) => {
        doc.materials[matIdx].pbrMetallicRoughness.metallicRoughnessTexture = { index: texIdx };
        doc.materials[matIdx].occlusionTexture = { index: texIdx };
      });

      // Ensure glTF factors allow full PBR map authority
      pendingMaterialLinks.push({
        newIdx: -1,
        bindFn: (doc) => {
          const m = doc.materials[matIdx];
          m.pbrMetallicRoughness.roughnessFactor = 1.0;
          m.pbrMetallicRoughness.metallicFactor = 1.0;
          if (!m.occlusionTexture && m.pbrMetallicRoughness.metallicRoughnessTexture) {
            m.occlusionTexture = { index: m.pbrMetallicRoughness.metallicRoughnessTexture.index };
          }
        },
      });

      if (result.emissiveRgba) {
        const emBytes = encodeImageBytes(result.emissiveRgba, outW, outH, albedoFmt, tmpDir);
        const emFactor = rawMatSpec.emissive_factor ?? defaults.emissive_factor ?? 1.0;
        queueSlot(emImgIdx, emBytes, albedoMime, 'emissive', (doc, texIdx) => {
          doc.materials[matIdx].emissiveTexture = { index: texIdx };
        });
        pendingMaterialLinks.push({
          newIdx: -1,
          bindFn: (doc) => {
            doc.materials[matIdx].emissiveFactor = [emFactor, emFactor, emFactor];
          },
        });
      }

      summary.materials.push({
        name: matName,
        size: `${outW}x${outH}`,
        layers: resolvedLayers.length,
        triTexelsCovered: result.triTexelsCovered,
        bakeMs,
        hasEmissive: Boolean(result.emissiveRgba),
      });
    }

    if (!dry) {
      const repacked = repackGlbWithImages(json, bin, { replacedImages, newImages });
      for (const link of pendingMaterialLinks) {
        if (link.newIdx < 0) link.bindFn(repacked.json);
        else link.bindFn(repacked.json, repacked.addedTextureIndices[link.newIdx]);
      }
      repacked.json.asset = {
        ...repacked.json.asset,
        extras: {
          ...(repacked.json.asset?.extras || {}),
          patina_bridge: {
            config: basename(configPath),
            materials: summary.materials.map((m) => m.name),
          },
        },
      };
      summary.outputBytes = writeGlb(outGlb, repacked.json, repacked.bin);
    }

    return summary;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

// --------------------------------------------------------------------------- CLI

function parseFlags(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (['json', 'dry', 'force'].includes(k)) flags[k] = true;
      else if (i + 1 < argv.length) flags[k] = argv[++i];
      else die(`missing value for --${k}`);
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '-h' || cmd === '--help') {
    console.log(
      [
        'Bloodlathe <-> Patina decoupled .glb post-process bridge',
        '',
        '  node tools/patina/bridge.mjs inspect <model.glb> [--json]',
        '  node tools/patina/bridge.mjs init <model.glb> <patina.json> [--force]',
        '  node tools/patina/bridge.mjs apply <in.glb> <out.glb> --config <patina.json> [--patina-dir DIR] [--cache-dir DIR] [--device cpu|gpu] [--dry] [--json]',
        '  node tools/patina/bridge.mjs check [--patina-dir DIR]',
      ].join('\n')
    );
    return;
  }

  const { pos, flags } = parseFlags(rest);

  if (cmd === 'check') {
    const runner = discoverPatina(flags['patina-dir'] || null);
    const py = findPython();
    const lockPath = join(REPO_ROOT, 'TOOLCHAIN.lock.json');
    const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf8')) : null;
    const out = {
      pythonPillow: py,
      patina: runner || { found: false, hint: 'Clone potomotodev/patina-toolset beside bloodlathe (or set PATINA_DIR) and run `uv sync`' },
      pinnedPatinaCommit: lock?.companion?.patina?.commit || null,
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === 'inspect') {
    const file = pos[0] || die('inspect requires <model.glb>');
    const { json, bin } = readGlb(file);
    const info = inspectGlb(json, bin);
    if (flags.json) {
      console.log(JSON.stringify(info, null, 2));
      return;
    }
    console.log(`${file} (${(bin.length / (1024 * 1024)).toFixed(2)} MB BIN, ${info.skins.reduce((s, x) => s + x.joints, 0)} joints, ${info.animations.length} animations)`);
    console.log('Materials:');
    for (const m of info.materials) {
      const tris = m.primitives.reduce((s, p) => s + p.triangles, 0);
      const texs = Object.entries(m.textures).filter(([, v]) => v).map(([k, v]) => `${k}(${v.mimeType.replace('image/', '')},${Math.round(v.bytes / 1024)}kB)`).join(', ');
      console.log(`  - ${m.name}: ${tris} tris [${m.primitives.map((p) => p.mesh).join(', ')}] | ${texs || 'no textures'}`);
    }
    if (info.animations.length) {
      console.log(`Animations: ${info.animations.map((a) => a.name).join(', ')}`);
    }
    return;
  }

  if (cmd === 'init') {
    const [glbPath, outConfig] = pos;
    if (!glbPath || !outConfig) die('init requires <model.glb> <patina.json>');
    if (existsSync(outConfig) && !flags.force) die(`${outConfig} already exists (pass --force to overwrite)`);
    const { json, bin } = readGlb(glbPath);
    const info = inspectGlb(json, bin);
    const materials = {};
    for (const m of info.materials) {
      const skip = /^(eye|teeth)/i.test(m.name);
      materials[m.name] = {
        enabled: !skip,
        recipe: 'presets/rough_stone_wall.pat',
        projection: /wing/i.test(m.name) ? 'uv' : 'triplanar',
        mode: 'detail',
        tile_size: 0.45,
        albedo_strength: 0.35,
        normal_strength: 0.85,
        roughness_strength: 1.0,
        metallic_strength: 1.0,
        ao_strength: 0.85,
      };
    }
    const manifest = {
      $comment: 'Patina PBR post-process manifest for Bloodlathe. Edit recipes/params, tune interactively with `patina gui`, then run `./bloodlathe patina <NAME>`.',
      defaults: {
        patina_size: 1024,
        supersample: 2,
        gutter_px: 8,
        albedo_format: 'png-rgb',
      },
      materials,
    };
    mkdirSync(dirname(resolve(outConfig)), { recursive: true });
    writeFileSync(outConfig, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`Wrote starter Patina manifest: ${outConfig}`);
    return;
  }

  if (cmd === 'apply') {
    const [inGlb, outGlb] = pos;
    if (!inGlb || !outGlb || !flags.config) die('apply requires <in.glb> <out.glb> --config <patina.json>');
    const res = applyPatinaToGlb({
      inGlb,
      outGlb,
      configPath: flags.config,
      patinaDir: flags['patina-dir'] || null,
      cacheDir: flags['cache-dir'] || null,
      device: flags.device || null,
      dry: Boolean(flags.dry),
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`${res.dry ? '[dry-run] ' : ''}Patina bridge applied to ${res.output}`);
      for (const m of res.materials) {
        if (res.dry) console.log(`  - ${m.name}: ${m.layers.length} layer(s), ${m.exportCommands.length} patina export(s) queued`);
        else console.log(`  - ${m.name}: ${m.size}, ${m.layers} layer(s), ${m.triTexelsCovered} triplanar texels, ${m.bakeMs} ms${m.hasEmissive ? ', +emissive' : ''}`);
      }
      if (res.outputBytes) console.log(`Output size: ${(res.outputBytes / (1024 * 1024)).toFixed(2)} MB`);
    }
    return;
  }

  die(`unknown command: ${cmd}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    die(err?.message || String(err));
  }
}
