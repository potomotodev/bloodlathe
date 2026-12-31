// Binary glTF 2.0 (.glb) reader, inspector, and non-destructive texture repacker.
// Preserves all nodes, meshes, vertex accessors, skins, joints, weights, and animations verbatim.

import { readFileSync, writeFileSync } from 'node:fs';

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

const TYPE_COMPONENTS = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

const COMP_BYTES = {
  5120: 1, // BYTE
  5121: 1, // UNSIGNED_BYTE
  5122: 2, // SHORT
  5123: 2, // UNSIGNED_SHORT
  5125: 4, // UNSIGNED_INT
  5126: 4, // FLOAT
};

export function pad4(buf, fillByte = 0) {
  const rem = buf.length % 4;
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(4 - rem, fillByte)]);
}

export function readGlb(filePath) {
  const data = readFileSync(filePath);
  if (data.length < 20) throw new Error(`${filePath}: too short to be a GLB`);
  const magic = data.readUInt32LE(0);
  const version = data.readUInt32LE(4);
  const totalLen = data.readUInt32LE(8);
  if (magic !== GLB_MAGIC || version !== 2) {
    throw new Error(`${filePath}: not a glTF 2.0 binary`);
  }
  if (totalLen > data.length) {
    throw new Error(`${filePath}: truncated GLB (header says ${totalLen}, file is ${data.length})`);
  }
  const jsonLen = data.readUInt32LE(12);
  const jsonType = data.readUInt32LE(16);
  if (jsonType !== CHUNK_JSON) throw new Error(`${filePath}: first chunk is not JSON`);
  const json = JSON.parse(data.subarray(20, 20 + jsonLen).toString('utf8'));
  const binStart = 20 + jsonLen;
  let bin = Buffer.alloc(0);
  if (binStart + 8 <= totalLen) {
    const binLen = data.readUInt32LE(binStart);
    const binType = data.readUInt32LE(binStart + 4);
    if (binType !== CHUNK_BIN) throw new Error(`${filePath}: second chunk is not BIN`);
    bin = Buffer.from(data.subarray(binStart + 8, binStart + 8 + binLen));
  }
  return { json, bin };
}

export function writeGlb(filePath, json, bin) {
  const doc = structuredClone(json);
  const binPadded = pad4(bin, 0x00);
  if (!doc.buffers || !doc.buffers.length) doc.buffers = [{ byteLength: binPadded.length }];
  else doc.buffers[0].byteLength = binPadded.length;

  const jsonBuf = pad4(Buffer.from(JSON.stringify(doc), 'utf8'), 0x20);
  const total = 12 + 8 + jsonBuf.length + 8 + binPadded.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(GLB_MAGIC, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(total, 8);

  const jsonHdr = Buffer.alloc(8);
  jsonHdr.writeUInt32LE(jsonBuf.length, 0);
  jsonHdr.writeUInt32LE(CHUNK_JSON, 4);

  const binHdr = Buffer.alloc(8);
  binHdr.writeUInt32LE(binPadded.length, 0);
  binHdr.writeUInt32LE(CHUNK_BIN, 4);

  const out = Buffer.concat([header, jsonHdr, jsonBuf, binHdr, binPadded]);
  writeFileSync(filePath, out);
  return out.length;
}

export function readAccessor(json, bin, accessorIndex) {
  const acc = json.accessors?.[accessorIndex];
  if (!acc) throw new Error(`missing accessor ${accessorIndex}`);
  if (acc.sparse) throw new Error(`sparse accessor ${accessorIndex} is not supported`);
  const bv = json.bufferViews?.[acc.bufferView];
  if (!bv) throw new Error(`missing bufferView ${acc.bufferView} for accessor ${accessorIndex}`);

  const numComp = TYPE_COMPONENTS[acc.type];
  const compSize = COMP_BYTES[acc.componentType];
  if (!numComp || !compSize) {
    throw new Error(`unsupported accessor ${accessorIndex}: type=${acc.type} comp=${acc.componentType}`);
  }
  const elemSize = numComp * compSize;
  const stride = bv.byteStride || elemSize;
  const base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const count = acc.count;

  const isInt = acc.componentType !== 5126;
  const out = isInt ? new Uint32Array(count * numComp) : new Float32Array(count * numComp);

  for (let i = 0; i < count; i++) {
    const off = base + i * stride;
    for (let c = 0; c < numComp; c++) {
      const p = off + c * compSize;
      let val = 0;
      switch (acc.componentType) {
        case 5126: val = bin.readFloatLE(p); break;
        case 5125: val = bin.readUInt32LE(p); break;
        case 5123: val = bin.readUInt16LE(p); break;
        case 5121: val = bin.readUInt8(p); break;
        case 5122: val = bin.readInt16LE(p); break;
        case 5120: val = bin.readInt8(p); break;
        default: throw new Error(`unsupported componentType ${acc.componentType}`);
      }
      out[i * numComp + c] = val;
    }
  }
  return { data: out, count, numComp, componentType: acc.componentType, type: acc.type };
}

export function extractImage(json, bin, imageIndex) {
  const img = json.images?.[imageIndex];
  if (!img) return null;
  if (img.bufferView === undefined) throw new Error(`image ${imageIndex} is external URI, not embedded in GLB`);
  const bv = json.bufferViews[img.bufferView];
  const start = bv.byteOffset || 0;
  const bytes = Buffer.from(bin.subarray(start, start + bv.byteLength));
  return { bytes, mimeType: img.mimeType || 'image/png', name: img.name || `image_${imageIndex}` };
}

export function resolveTextureImageIndex(json, texInfo) {
  if (!texInfo || texInfo.index === undefined) return -1;
  const tex = json.textures?.[texInfo.index];
  if (!tex || tex.source === undefined) return -1;
  return tex.source;
}

// Rebuilds the binary buffer while replacing selected image bufferViews and appending any new images.
// Every non-replaced bufferView (meshes, skins, animations, untouched textures) is copied verbatim.
export function repackGlbWithImages(json, bin, { replacedImages = new Map(), newImages = [] }) {
  const doc = structuredClone(json);
  const oldViews = doc.bufferViews || [];
  const replacedBvMap = new Map(); // bufferViewIndex -> { bytes, mimeType, imageIndex }

  for (const [imgIdx, payload] of replacedImages.entries()) {
    const img = doc.images?.[imgIdx];
    if (!img || img.bufferView === undefined) {
      throw new Error(`cannot replace image ${imgIdx}: missing embedded bufferView`);
    }
    // Check if another image shares the same bufferView; if so, detach by adding a new bufferView instead.
    const shared = doc.images.filter((other, idx) => idx !== imgIdx && other.bufferView === img.bufferView).length > 0;
    if (shared) {
      newImages.push({ attachToImageIndex: imgIdx, bytes: payload.bytes, mimeType: payload.mimeType });
    } else {
      replacedBvMap.set(img.bufferView, payload);
      img.mimeType = payload.mimeType;
    }
  }

  const chunks = [];
  let offset = 0;
  const pushChunk = (rawBytes) => {
    const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
    const padded = pad4(buf, 0x00);
    const start = offset;
    chunks.push(padded);
    offset += padded.length;
    return { byteOffset: start, byteLength: buf.length };
  };

  for (let i = 0; i < oldViews.length; i++) {
    const bv = oldViews[i];
    if (replacedBvMap.has(i)) {
      const payload = replacedBvMap.get(i);
      const { byteOffset, byteLength } = pushChunk(payload.bytes);
      bv.byteOffset = byteOffset;
      bv.byteLength = byteLength;
    } else {
      const srcStart = bv.byteOffset || 0;
      const slice = bin.subarray(srcStart, srcStart + bv.byteLength);
      const { byteOffset, byteLength } = pushChunk(slice);
      bv.byteOffset = byteOffset;
      bv.byteLength = byteLength;
    }
  }

  if (!doc.images) doc.images = [];
  if (!doc.textures) doc.textures = [];
  const defaultSampler = doc.samplers?.length ? 0 : undefined;

  const addedTextureIndices = [];
  for (const item of newImages) {
    const { byteOffset, byteLength } = pushChunk(item.bytes);
    const bvIdx = doc.bufferViews.length;
    doc.bufferViews.push({ buffer: 0, byteOffset, byteLength });
    if (item.attachToImageIndex !== undefined) {
      doc.images[item.attachToImageIndex].bufferView = bvIdx;
      doc.images[item.attachToImageIndex].mimeType = item.mimeType;
      addedTextureIndices.push(null);
    } else {
      const imgIdx = doc.images.length;
      doc.images.push({
        ...(item.name ? { name: item.name } : {}),
        bufferView: bvIdx,
        mimeType: item.mimeType,
      });
      const texIdx = doc.textures.length;
      doc.textures.push({
        source: imgIdx,
        ...(defaultSampler !== undefined ? { sampler: defaultSampler } : {}),
      });
      addedTextureIndices.push(texIdx);
    }
  }

  const newBin = Buffer.concat(chunks);
  if (!doc.buffers || !doc.buffers.length) doc.buffers = [{ byteLength: newBin.length }];
  else doc.buffers[0].byteLength = newBin.length;

  return { json: doc, bin: newBin, addedTextureIndices };
}

export function inspectGlb(json, bin) {
  const materials = (json.materials || []).map((mat, matIdx) => {
    const pbr = mat.pbrMetallicRoughness || {};
    const imgInfo = (texRef) => {
      const idx = resolveTextureImageIndex(json, texRef);
      if (idx < 0) return null;
      const im = json.images[idx];
      const bv = im?.bufferView !== undefined ? json.bufferViews[im.bufferView] : null;
      return {
        textureIndex: texRef.index,
        imageIndex: idx,
        mimeType: im?.mimeType || null,
        bytes: bv?.byteLength || 0,
      };
    };
    const primitives = [];
    for (let mi = 0; mi < (json.meshes || []).length; mi++) {
      const mesh = json.meshes[mi];
      for (let pi = 0; pi < (mesh.primitives || []).length; pi++) {
        const prim = mesh.primitives[pi];
        if ((prim.material ?? -1) === matIdx) {
          const posAcc = json.accessors[prim.attributes.POSITION];
          const idxAcc = prim.indices !== undefined ? json.accessors[prim.indices] : null;
          primitives.push({
            mesh: mesh.name || `mesh_${mi}`,
            vertices: posAcc?.count || 0,
            triangles: idxAcc ? Math.floor(idxAcc.count / 3) : Math.floor((posAcc?.count || 0) / 3),
            hasUv: prim.attributes.TEXCOORD_0 !== undefined,
            hasNormal: prim.attributes.NORMAL !== undefined,
          });
        }
      }
    }
    return {
      index: matIdx,
      name: mat.name || `material_${matIdx}`,
      baseColorFactor: pbr.baseColorFactor || [1, 1, 1, 1],
      roughnessFactor: pbr.roughnessFactor ?? 1,
      metallicFactor: pbr.metallicFactor ?? 1,
      emissiveFactor: mat.emissiveFactor || [0, 0, 0],
      textures: {
        baseColor: imgInfo(pbr.baseColorTexture),
        normal: imgInfo(mat.normalTexture),
        metallicRoughness: imgInfo(pbr.metallicRoughnessTexture),
        occlusion: imgInfo(mat.occlusionTexture),
        emissive: imgInfo(mat.emissiveTexture),
      },
      primitives,
    };
  });

  const skins = (json.skins || []).map((s, i) => ({
    index: i,
    name: s.name || `skin_${i}`,
    joints: (s.joints || []).length,
  }));
  const animations = (json.animations || []).map((a, i) => ({
    index: i,
    name: a.name || `anim_${i}`,
    channels: (a.channels || []).length,
  }));

  return {
    generator: json.asset?.generator || null,
    binBytes: bin.length,
    materials,
    skins,
    animations,
  };
}
