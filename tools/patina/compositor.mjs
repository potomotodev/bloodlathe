// Triplanar & UV-space PBR texture baker and compositor for Bloodlathe .glb assets.
// Combines Bloodlathe's macro painted textures with Patina's procedural PBR maps
// (albedo, OpenGL normal, roughness, metallic, AO, optional emissive).

export function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function linearToSrgb(c) {
  const x = c <= 0 ? 0 : c >= 1 ? 1 : c;
  return x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
}

export function clamp01(x) {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

export function lerp(a, b, t) {
  return a + (b - a) * t;
}

// Reoriented Normal Mapping (RNM) in tangent space (unit vectors, +Z out of surface).
// Preserves steep macro slopes without flattening detail.
export function blendRnm(bx, by, bz, dx, dy, dz) {
  const tx = bx;
  const ty = by;
  const tz = bz + 1.0;
  const ux = -dx;
  const uy = -dy;
  const uz = dz;
  const dot = tx * ux + ty * uy + tz * uz;
  let rx = tx * dot - ux * tz;
  let ry = ty * dot - uy * tz;
  let rz = tz * dot - uz * tz;
  const len = Math.hypot(rx, ry, rz);
  if (len < 1e-8) return [bx, by, bz];
  return [rx / len, ry / len, rz / len];
}

export function rgbToHsv(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max > 1e-6 ? d / max : 0;
  return [h, s, max];
}

function smoothRange(x, lo, hi, feather) {
  if (feather <= 1e-6) return x >= lo && x <= hi ? 1 : 0;
  const a = clamp01((x - (lo - feather)) / feather);
  const b = clamp01(((hi + feather) - x) / feather);
  const s = Math.min(a, b);
  return s * s * (3 - 2 * s);
}

// Smooth HSV color-range mask supporting hue wrap-around (e.g. hue: [340, 30] for reds).
export function evalColorMask(r, g, b, spec) {
  if (!spec) return 1.0;
  const [h, s, v] = rgbToHsv(r, g, b);
  const feather = spec.feather ?? 0.1;
  let w = 1.0;

  if (Array.isArray(spec.hue) && spec.hue.length === 2) {
    const [hMin, hMax] = spec.hue;
    const hFeather = spec.hue_feather ?? feather * 120;
    let dist = 0;
    if (hMin <= hMax) {
      if (h < hMin) dist = Math.min(hMin - h, 360 - hMax + h);
      else if (h > hMax) dist = Math.min(h - hMax, 360 - h + hMin);
    } else {
      // Wrap-around range: [hMin..360] U [0..hMax]
      if (h > hMax && h < hMin) dist = Math.min(h - hMax, hMin - h);
    }
    if (dist > 0) {
      if (hFeather <= 1e-6) return 0;
      const t = clamp01(1 - dist / hFeather);
      w *= t * t * (3 - 2 * t);
    }
  }

  const sMin = spec.sat_min ?? 0;
  const sMax = spec.sat_max ?? 1;
  if (sMin > 0 || sMax < 1) w *= smoothRange(s, sMin, sMax, feather);

  const vMin = spec.val_min ?? 0;
  const vMax = spec.val_max ?? 1;
  if (vMin > 0 || vMax < 1) w *= smoothRange(v, vMin, vMax, feather);

  return spec.invert ? 1 - w : w;
}

// Bilinear sampler for seamless periodic RGBA uint8 textures.
export function sampleBilinear(rgba, w, h, u, v, out) {
  const uu = ((u % 1) + 1) % 1;
  const vv = ((v % 1) + 1) % 1;
  const fx = uu * w - 0.5;
  const fy = vv * h - 0.5;
  let x0 = Math.floor(fx);
  let y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  x0 = ((x0 % w) + w) % w;
  y0 = ((y0 % h) + h) % h;
  const x1 = (x0 + 1) % w;
  const y1 = (y0 + 1) % h;

  const i00 = (y0 * w + x0) * 4;
  const i10 = (y0 * w + x1) * 4;
  const i01 = (y1 * w + x0) * 4;
  const i11 = (y1 * w + x1) * 4;

  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  const inv = 1 / 255;

  out[0] = (rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11) * inv;
  out[1] = (rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11) * inv;
  out[2] = (rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11) * inv;
  out[3] = (rgba[i00 + 3] * w00 + rgba[i10 + 3] * w10 + rgba[i01 + 3] * w01 + rgba[i11 + 3] * w11) * inv;
}

// Compute mean linear albedo of a Patina albedo map so detail mode preserves Bloodlathe's macro hue/brightness.
export function computeMeanLinearRgb(rgba, w, h) {
  let sr = 0, sg = 0, sb = 0;
  const step = Math.max(1, Math.floor((w * h) / 65536));
  let count = 0;
  for (let i = 0; i < w * h; i += step) {
    const o = i * 4;
    sr += srgbToLinear(rgba[o] / 255);
    sg += srgbToLinear(rgba[o + 1] / 255);
    sb += srgbToLinear(rgba[o + 2] / 255);
    count++;
  }
  return [
    Math.max(0.02, sr / Math.max(1, count)),
    Math.max(0.02, sg / Math.max(1, count)),
    Math.max(0.02, sb / Math.max(1, count)),
  ];
}

function decodeTangentNormal(r, g, b, strength) {
  let nx = (r * 2 - 1) * strength;
  let ny = (g * 2 - 1) * strength;
  let nz = Math.max(0.01, b * 2 - 1);
  const len = Math.hypot(nx, ny, nz);
  return [nx / len, ny / len, nz / len];
}

// Sample a full Patina PBR map set via 3D triplanar projection (world space P, N)
// and project the blended world-space detail normal back into the triangle's UV tangent space (T, B, N).
function samplePatinaTriplanar(maps, px, py, pz, nx, ny, nz, tx, ty, tz, bx, by, bz, cfg, scratch) {
  const tileSize = Math.max(1e-4, cfg.tile_size ?? 0.5);
  const sharp = cfg.triplanar_sharpness ?? 4.0;
  const normalStrength = cfg.normal_strength ?? 1.0;

  let wx = Math.pow(Math.abs(nx), sharp);
  let wy = Math.pow(Math.abs(ny), sharp);
  let wz = Math.pow(Math.abs(nz), sharp);
  const wSum = wx + wy + wz;
  if (wSum > 1e-8) {
    wx /= wSum; wy /= wSum; wz /= wSum;
  } else {
    wx = 0; wy = 1; wz = 0;
  }

  const sx = nx >= 0 ? 1 : -1;
  const sy = ny >= 0 ? 1 : -1;
  const sz = nz >= 0 ? 1 : -1;

  // World-space planar UVs (seamless)
  const ux = (pz * sx) / tileSize;
  const vx = -py / tileSize;
  const uy = px / tileSize;
  const vy = (pz * sy) / tileSize;
  const uz = (px * sz) / tileSize;
  const vz = -py / tileSize;

  const s0 = scratch.s0, s1 = scratch.s1, s2 = scratch.s2;
  const sampleScalar = (m, fallback) => {
    if (!m) return fallback;
    let acc = 0;
    if (wx > 1e-4) { sampleBilinear(m.rgba, m.width, m.height, ux, vx, s0); acc += s0[0] * wx; }
    if (wy > 1e-4) { sampleBilinear(m.rgba, m.width, m.height, uy, vy, s1); acc += s1[0] * wy; }
    if (wz > 1e-4) { sampleBilinear(m.rgba, m.width, m.height, uz, vz, s2); acc += s2[0] * wz; }
    return acc;
  };
  const sampleSrgbLinear = (m, out3) => {
    if (!m) { out3[0] = 1; out3[1] = 1; out3[2] = 1; return false; }
    let r = 0, g = 0, b = 0;
    if (wx > 1e-4) {
      sampleBilinear(m.rgba, m.width, m.height, ux, vx, s0);
      r += srgbToLinear(s0[0]) * wx; g += srgbToLinear(s0[1]) * wx; b += srgbToLinear(s0[2]) * wx;
    }
    if (wy > 1e-4) {
      sampleBilinear(m.rgba, m.width, m.height, uy, vy, s1);
      r += srgbToLinear(s1[0]) * wy; g += srgbToLinear(s1[1]) * wy; b += srgbToLinear(s1[2]) * wy;
    }
    if (wz > 1e-4) {
      sampleBilinear(m.rgba, m.width, m.height, uz, vz, s2);
      r += srgbToLinear(s2[0]) * wz; g += srgbToLinear(s2[1]) * wz; b += srgbToLinear(s2[2]) * wz;
    }
    out3[0] = r; out3[1] = g; out3[2] = b;
    return true;
  };

  const hasAlbedo = sampleSrgbLinear(maps.albedo, scratch.albedo);
  const hasEmissive = sampleSrgbLinear(maps.emissive, scratch.emissive);
  const rough = sampleScalar(maps.roughness, 0.5);
  const metal = sampleScalar(maps.metallic, 0.0);
  const ao = sampleScalar(maps.ao, 1.0);

  // Whiteout triplanar normal mapping in world space, then project to UV tangent space (T, B, N).
  let dnx = 0, dny = 0, dnz = 1;
  if (maps.normal && normalStrength > 1e-4) {
    let wnx = 0, wny = 0, wnz = 0;
    if (wx > 1e-4) {
      sampleBilinear(maps.normal.rgba, maps.normal.width, maps.normal.height, ux, vx, s0);
      const [tnx, tny, tnz] = decodeTangentNormal(s0[0], s0[1], s0[2], normalStrength);
      // YZ plane: tangent +u -> +Z*sx, +v -> -Y (OpenGL +Y normal points +Y -> -v)
      const pxn = tnz * sx;
      const pyn = tny + ny;
      const pzn = tnx * sx + nz;
      const l = Math.hypot(pxn, pyn, pzn) || 1;
      wnx += (pxn / l) * wx; wny += (pyn / l) * wx; wnz += (pzn / l) * wx;
    }
    if (wy > 1e-4) {
      sampleBilinear(maps.normal.rgba, maps.normal.width, maps.normal.height, uy, vy, s1);
      const [tnx, tny, tnz] = decodeTangentNormal(s1[0], s1[1], s1[2], normalStrength);
      // XZ plane: tangent +u -> +X, +v -> +Z*sy
      const pxn = tnx + nx;
      const pyn = tnz * sy;
      const pzn = -tny * sy + nz;
      const l = Math.hypot(pxn, pyn, pzn) || 1;
      wnx += (pxn / l) * wy; wny += (pyn / l) * wy; wnz += (pzn / l) * wy;
    }
    if (wz > 1e-4) {
      sampleBilinear(maps.normal.rgba, maps.normal.width, maps.normal.height, uz, vz, s2);
      const [tnx, tny, tnz] = decodeTangentNormal(s2[0], s2[1], s2[2], normalStrength);
      // XY plane: tangent +u -> +X*sz, +v -> -Y
      const pxn = tnx * sz + nx;
      const pyn = tny + ny;
      const pzn = tnz * sz;
      const l = Math.hypot(pxn, pyn, pzn) || 1;
      wnx += (pxn / l) * wz; wny += (pyn / l) * wz; wnz += (pzn / l) * wz;
    }
    const wl = Math.hypot(wnx, wny, wnz) || 1;
    wnx /= wl; wny /= wl; wnz /= wl;

    // Project world-space perturbed normal into the triangle's UV tangent space (T, B, N).
    dnx = wnx * tx + wny * ty + wnz * tz;
    dny = wnx * bx + wny * by + wnz * bz;
    dnz = Math.max(0.05, wnx * nx + wny * ny + wnz * nz);
    const dl = Math.hypot(dnx, dny, dnz) || 1;
    dnx /= dl; dny /= dl; dnz /= dl;
  }

  return { hasAlbedo, hasEmissive, rough, metal, ao, dnx, dny, dnz };
}

function samplePatinaUv(maps, u, v, cfg, scratch) {
  const scale = Array.isArray(cfg.uv_scale) ? cfg.uv_scale : [cfg.uv_scale ?? 1, cfg.uv_scale ?? 1];
  const su = u * scale[0];
  const sv = v * scale[1];
  const normalStrength = cfg.normal_strength ?? 1.0;
  const s0 = scratch.s0;

  let hasAlbedo = false;
  if (maps.albedo) {
    sampleBilinear(maps.albedo.rgba, maps.albedo.width, maps.albedo.height, su, sv, s0);
    scratch.albedo[0] = srgbToLinear(s0[0]);
    scratch.albedo[1] = srgbToLinear(s0[1]);
    scratch.albedo[2] = srgbToLinear(s0[2]);
    hasAlbedo = true;
  }
  let hasEmissive = false;
  if (maps.emissive) {
    sampleBilinear(maps.emissive.rgba, maps.emissive.width, maps.emissive.height, su, sv, s0);
    scratch.emissive[0] = srgbToLinear(s0[0]);
    scratch.emissive[1] = srgbToLinear(s0[1]);
    scratch.emissive[2] = srgbToLinear(s0[2]);
    hasEmissive = true;
  }
  let rough = 0.5;
  if (maps.roughness) { sampleBilinear(maps.roughness.rgba, maps.roughness.width, maps.roughness.height, su, sv, s0); rough = s0[0]; }
  let metal = 0.0;
  if (maps.metallic) { sampleBilinear(maps.metallic.rgba, maps.metallic.width, maps.metallic.height, su, sv, s0); metal = s0[0]; }
  let ao = 1.0;
  if (maps.ao) { sampleBilinear(maps.ao.rgba, maps.ao.width, maps.ao.height, su, sv, s0); ao = s0[0]; }

  let dnx = 0, dny = 0, dnz = 1;
  if (maps.normal && normalStrength > 1e-4) {
    sampleBilinear(maps.normal.rgba, maps.normal.width, maps.normal.height, su, sv, s0);
    [dnx, dny, dnz] = decodeTangentNormal(s0[0], s0[1], s0[2], normalStrength);
  }
  return { hasAlbedo, hasEmissive, rough, metal, ao, dnx, dny, dnz };
}

function applyPixelComposite(pixIdx, baseOrig, outBase, outNorm, outOrm, outEmissive, sample, maps, cfg, maskW, scratch) {
  if (maskW <= 1e-5) return;
  const o = pixIdx * 4;
  const mode = cfg.mode ?? 'detail';
  const albedoMode = cfg.albedo_mode ?? (mode === 'replace' ? 'replace' : 'detail');
  const albedoStrength = clamp01((cfg.albedo_strength ?? (mode === 'replace' ? 1.0 : 0.35)) * maskW);
  const normalMix = clamp01((cfg.normal_mix ?? 1.0) * maskW);
  const roughStrength = clamp01((cfg.roughness_strength ?? 1.0) * maskW);
  const metalStrength = clamp01((cfg.metallic_strength ?? 1.0) * maskW);
  const aoStrength = clamp01((cfg.ao_strength ?? 0.85) * maskW);
  const tint = cfg.tint ?? [1, 1, 1];
  const roughScale = cfg.roughness_scale ?? 1.0;
  const roughBias = cfg.roughness_bias ?? 0.0;

  // 1. Albedo
  if (sample.hasAlbedo && albedoStrength > 1e-4) {
    const br = srgbToLinear(outBase[o] / 255);
    const bg = srgbToLinear(outBase[o + 1] / 255);
    const bb = srgbToLinear(outBase[o + 2] / 255);
    const pr = scratch.albedo[0];
    const pg = scratch.albedo[1];
    const pb = scratch.albedo[2];

    let nr = br, ng = bg, nb = bb;
    if (albedoMode === 'replace' || albedoMode === 'mix') {
      nr = lerp(br, pr * tint[0], albedoStrength);
      ng = lerp(bg, pg * tint[1], albedoStrength);
      nb = lerp(bb, pb * tint[2], albedoStrength);
    } else if (albedoMode === 'multiply') {
      nr = lerp(br, br * pr * tint[0], albedoStrength);
      ng = lerp(bg, bg * pg * tint[1], albedoStrength);
      nb = lerp(bb, bb * pb * tint[2], albedoStrength);
    } else {
      // Mean-centered micro-detail modulation: preserves Bloodlathe's painted anatomy/hue.
      const mean = maps.albedoMean || [0.5, 0.5, 0.5];
      const dr = clamp01(pr / mean[0]) * 2 - 1; // approx [-1, 1]
      const dg = clamp01(pg / mean[1]) * 2 - 1;
      const db = clamp01(pb / mean[2]) * 2 - 1;
      const lumaVar = (0.2126 * dr + 0.7152 * dg + 0.0722 * db);
      const chromaMix = cfg.albedo_chroma ?? 0.35;
      const fr = 1 + albedoStrength * lerp(lumaVar, dr, chromaMix);
      const fg = 1 + albedoStrength * lerp(lumaVar, dg, chromaMix);
      const fb = 1 + albedoStrength * lerp(lumaVar, db, chromaMix);
      nr = clamp01(br * Math.max(0.15, fr));
      ng = clamp01(bg * Math.max(0.15, fg));
      nb = clamp01(bb * Math.max(0.15, fb));
    }
    outBase[o] = Math.round(linearToSrgb(nr) * 255);
    outBase[o + 1] = Math.round(linearToSrgb(ng) * 255);
    outBase[o + 2] = Math.round(linearToSrgb(nb) * 255);
  }

  // 2. Normal (RNM blend in detail mode, direct replace in replace mode)
  if (maps.normal && normalMix > 1e-4) {
    let bx = (outNorm[o] / 255) * 2 - 1;
    let by = (outNorm[o + 1] / 255) * 2 - 1;
    let bz = Math.max(0.01, (outNorm[o + 2] / 255) * 2 - 1);
    const bl = Math.hypot(bx, by, bz) || 1;
    bx /= bl; by /= bl; bz /= bl;

    let rx, ry, rz;
    if (mode === 'replace') {
      rx = lerp(bx, sample.dnx, normalMix);
      ry = lerp(by, sample.dny, normalMix);
      rz = lerp(bz, sample.dnz, normalMix);
      const rl = Math.hypot(rx, ry, rz) || 1;
      rx /= rl; ry /= rl; rz /= rl;
    } else {
      const [mx, my, mz] = blendRnm(bx, by, bz, sample.dnx, sample.dny, sample.dnz);
      rx = lerp(bx, mx, normalMix);
      ry = lerp(by, my, normalMix);
      rz = lerp(bz, mz, normalMix);
      const rl = Math.hypot(rx, ry, rz) || 1;
      rx /= rl; ry /= rl; rz /= rl;
    }
    outNorm[o] = Math.round(clamp01(rx * 0.5 + 0.5) * 255);
    outNorm[o + 1] = Math.round(clamp01(ry * 0.5 + 0.5) * 255);
    outNorm[o + 2] = Math.round(clamp01(rz * 0.5 + 0.5) * 255);
    outNorm[o + 3] = 255;
  }

  // 3. ORM: R = AO, G = Roughness, B = Metallic
  const curAo = outOrm[o] / 255;
  const curRough = outOrm[o + 1] / 255;
  const curMetal = outOrm[o + 2] / 255;

  const targetAo = mode === 'replace' ? sample.ao : curAo * sample.ao;
  const finalAo = maps.ao ? lerp(curAo, clamp01(targetAo), aoStrength) : curAo;

  const patRough = clamp01(sample.rough * roughScale + roughBias);
  const finalRough = maps.roughness ? lerp(curRough, Math.max(0.04, patRough), roughStrength) : curRough;

  const finalMetal = maps.metallic ? lerp(curMetal, clamp01(sample.metal), metalStrength) : curMetal;

  outOrm[o] = Math.round(clamp01(finalAo) * 255);
  outOrm[o + 1] = Math.round(clamp01(finalRough) * 255);
  outOrm[o + 2] = Math.round(clamp01(finalMetal) * 255);
  outOrm[o + 3] = 255;

  // 4. Emissive (optional)
  if (outEmissive && sample.hasEmissive) {
    const emStrength = (cfg.emissive_strength ?? 1.0) * maskW;
    if (emStrength > 1e-4) {
      const er = srgbToLinear(outEmissive[o] / 255) + scratch.emissive[0] * emStrength;
      const eg = srgbToLinear(outEmissive[o + 1] / 255) + scratch.emissive[1] * emStrength;
      const eb = srgbToLinear(outEmissive[o + 2] / 255) + scratch.emissive[2] * emStrength;
      outEmissive[o] = Math.round(linearToSrgb(clamp01(er)) * 255);
      outEmissive[o + 1] = Math.round(linearToSrgb(clamp01(eg)) * 255);
      outEmissive[o + 2] = Math.round(linearToSrgb(clamp01(eb)) * 255);
      outEmissive[o + 3] = 255;
    }
  }
}

// Compute triangle tangent basis matching Bloodlathe's light/main.blood (+u right, cross(N, T) * handedness).
function triangleTangent(p0x, p0y, p0z, p1x, p1y, p1z, p2x, p2y, p2z, u0, v0, u1, v1, u2, v2, fnx, fny, fnz) {
  const e1x = p1x - p0x, e1y = p1y - p0y, e1z = p1z - p0z;
  const e2x = p2x - p0x, e2y = p2y - p0y, e2z = p2z - p0z;
  const du1 = u1 - u0, dv1 = v1 - v0;
  const du2 = u2 - u0, dv2 = v2 - v0;
  const det = du1 * dv2 - du2 * dv1;
  if (Math.abs(det) < 1e-10) {
    // Fallback orthonormal basis
    const ax = Math.abs(fnx) < 0.9 ? 1 : 0;
    const ay = Math.abs(fnx) < 0.9 ? 0 : 1;
    let tx = ay * fnz - 0 * fny;
    let ty = 0 * fnx - ax * fnz;
    let tz = ax * fny - ay * fnx;
    const tl = Math.hypot(tx, ty, tz) || 1;
    return [tx / tl, ty / tl, tz / tl, 1.0];
  }
  const inv = 1 / det;
  let tx = (e1x * dv2 - e2x * dv1) * inv;
  let ty = (e1y * dv2 - e2y * dv1) * inv;
  let tz = (e1z * dv2 - e2z * dv1) * inv;
  const bx = (e2x * du1 - e1x * du2) * inv;
  const by = (e2y * du1 - e1y * du2) * inv;
  const bz = (e2z * du1 - e1z * du2) * inv;

  const tl = Math.hypot(tx, ty, tz);
  if (tl < 1e-10) return [1, 0, 0, 1];
  tx /= tl; ty /= tl; tz /= tl;
  // Handedness: in glTF UV (v down), OpenGL +Y points along -B; match light/main.blood cross(N, T)
  const cx = fny * tz - fnz * ty;
  const cy = fnz * tx - fnx * tz;
  const cz = fnx * ty - fny * tx;
  const sign = (cx * bx + cy * by + cz * bz) < 0 ? -1.0 : 1.0;
  return [tx, ty, tz, sign];
}

// Dilate covered UV islands outward into gutter pixels so mipmaps never bleed seams.
export function dilateGutters(buffers, covered, w, h, passes = 8) {
  let mask = Uint8Array.from(covered);
  let nextMask = new Uint8Array(w * h);
  const copies = buffers.map((b) => new Uint8Array(b));

  for (let pass = 0; pass < passes; pass++) {
    let filled = 0;
    nextMask.set(mask);
    for (let bi = 0; bi < buffers.length; bi++) copies[bi].set(buffers[bi]);

    for (let y = 0; y < h; y++) {
      const yMin = y > 0 ? y - 1 : 0;
      const yMax = y < h - 1 ? y + 1 : h - 1;
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        if (mask[idx]) continue;
        const xMin = x > 0 ? x - 1 : 0;
        const xMax = x < w - 1 ? x + 1 : w - 1;

        let nCount = 0;
        for (let ny = yMin; ny <= yMax; ny++) {
          const row = ny * w;
          for (let nx = xMin; nx <= xMax; nx++) {
            if (mask[row + nx]) nCount++;
          }
        }
        if (nCount === 0) continue;
        filled++;
        nextMask[idx] = 1;
        const o = idx * 4;
        for (let bi = 0; bi < buffers.length; bi++) {
          const src = copies[bi];
          const dst = buffers[bi];
          let r = 0, g = 0, b = 0, a = 0;
          for (let ny = yMin; ny <= yMax; ny++) {
            const row = ny * w;
            for (let nx = xMin; nx <= xMax; nx++) {
              const ni = row + nx;
              if (!mask[ni]) continue;
              const no = ni * 4;
              r += src[no]; g += src[no + 1]; b += src[no + 2]; a += src[no + 3];
            }
          }
          dst[o] = Math.round(r / nCount);
          dst[o + 1] = Math.round(g / nCount);
          dst[o + 2] = Math.round(b / nCount);
          dst[o + 3] = Math.round(a / nCount);
        }
      }
    }
    mask.set(nextMask);
    if (filled === 0) break;
  }
}

// Rasterize all triangles of a material into UV space and apply every configured Patina layer.
// layers: [{ cfg, maps, maskImage? }]
export function compositeMaterial({
  width,
  height,
  baseRgba,
  normRgba,
  ormRgba,
  emissiveRgba,
  primitives, // [{ pos: Float32Array, norm: Float32Array, uv: Float32Array, indices: Uint32Array }]
  layers,
  gutterPx = 8,
}) {
  const baseOrig = new Uint8Array(baseRgba); // immutable snapshot for color_mask evaluation
  const outBase = new Uint8Array(baseRgba);
  const outNorm = new Uint8Array(normRgba);
  const outOrm = new Uint8Array(ormRgba);
  const hasAnyEmissive = layers.some((l) => Boolean(l.maps.emissive));
  const outEmissive = hasAnyEmissive
    ? (emissiveRgba ? new Uint8Array(emissiveRgba) : new Uint8Array(width * height * 4))
    : null;
  if (outEmissive && !emissiveRgba) {
    for (let i = 3; i < outEmissive.length; i += 4) outEmissive[i] = 255;
  }

  const scratch = {
    s0: new Float32Array(4),
    s1: new Float32Array(4),
    s2: new Float32Array(4),
    albedo: new Float32Array(3),
    emissive: new Float32Array(3),
  };

  for (const layer of layers) {
    if (layer.maps.albedo && !layer.maps.albedoMean) {
      layer.maps.albedoMean = computeMeanLinearRgb(layer.maps.albedo.rgba, layer.maps.albedo.width, layer.maps.albedo.height);
    }
  }

  const needsTriplanar = layers.some((l) => (l.cfg.projection ?? 'triplanar') === 'triplanar');
  const uvOnlyLayers = layers.filter((l) => (l.cfg.projection ?? 'triplanar') === 'uv');
  const triLayers = layers.filter((l) => (l.cfg.projection ?? 'triplanar') === 'triplanar');

  let triTexelsCovered = 0;
  const covered = new Uint8Array(width * height);

  // 1. Rasterize triangles for triplanar layers (and track UV coverage for gutter dilation)
  if (needsTriplanar && primitives.length > 0) {
    for (const prim of primitives) {
      const { pos, norm, uv, indices } = prim;
      const triCount = Math.floor(indices.length / 3);
      for (let t = 0; t < triCount; t++) {
        const i0 = indices[t * 3];
        const i1 = indices[t * 3 + 1];
        const i2 = indices[t * 3 + 2];

        const u0 = uv[i0 * 2], v0 = uv[i0 * 2 + 1];
        const u1 = uv[i1 * 2], v1 = uv[i1 * 2 + 1];
        const u2 = uv[i2 * 2], v2 = uv[i2 * 2 + 1];

        const x0 = u0 * width, y0 = v0 * height;
        const x1 = u1 * width, y1 = v1 * height;
        const x2 = u2 * width, y2 = v2 * height;

        const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
        if (Math.abs(area) < 1e-6) continue;
        const invArea = 1 / area;

        const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
        const maxX = Math.min(width - 1, Math.ceil(Math.max(x0, x1, x2)));
        const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
        const maxY = Math.min(height - 1, Math.ceil(Math.max(y0, y1, y2)));
        if (minX > maxX || minY > maxY) continue;

        const p0x = pos[i0 * 3], p0y = pos[i0 * 3 + 1], p0z = pos[i0 * 3 + 2];
        const p1x = pos[i1 * 3], p1y = pos[i1 * 3 + 1], p1z = pos[i1 * 3 + 2];
        const p2x = pos[i2 * 3], p2y = pos[i2 * 3 + 1], p2z = pos[i2 * 3 + 2];

        const n0x = norm[i0 * 3], n0y = norm[i0 * 3 + 1], n0z = norm[i0 * 3 + 2];
        const n1x = norm[i1 * 3], n1y = norm[i1 * 3 + 1], n1z = norm[i1 * 3 + 2];
        const n2x = norm[i2 * 3], n2y = norm[i2 * 3 + 1], n2z = norm[i2 * 3 + 2];

        let fnx = n0x + n1x + n2x;
        let fny = n0y + n1y + n2y;
        let fnz = n0z + n1z + n2z;
        const fnl = Math.hypot(fnx, fny, fnz) || 1;
        fnx /= fnl; fny /= fnl; fnz /= fnl;

        const [ttx, tty, ttz, sign] = triangleTangent(
          p0x, p0y, p0z, p1x, p1y, p1z, p2x, p2y, p2z,
          u0, v0, u1, v1, u2, v2, fnx, fny, fnz
        );

        for (let py = minY; py <= maxY; py++) {
          const cy = py + 0.5;
          for (let px = minX; px <= maxX; px++) {
            const cx = px + 0.5;
            const w0 = ((x1 - cx) * (y2 - cy) - (x2 - cx) * (y1 - cy)) * invArea;
            const w1 = ((x2 - cx) * (y0 - cy) - (x0 - cx) * (y2 - cy)) * invArea;
            const w2 = 1 - w0 - w1;
            if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;

            const idx = py * width + px;
            if (covered[idx]) continue; // prevent double-compositing on overlapping/mirrored UVs
            covered[idx] = 1;
            triTexelsCovered++;

            const wpX = p0x * w0 + p1x * w1 + p2x * w2;
            const wpY = p0y * w0 + p1y * w1 + p2y * w2;
            const wpZ = p0z * w0 + p1z * w1 + p2z * w2;

            let inx = n0x * w0 + n1x * w1 + n2x * w2;
            let iny = n0y * w0 + n1y * w1 + n2y * w2;
            let inz = n0z * w0 + n1z * w1 + n2z * w2;
            const nl = Math.hypot(inx, iny, inz) || 1;
            inx /= nl; iny /= nl; inz /= nl;

            // Gram-Schmidt orthogonalize T against interpolated vertex normal N
            const dotNT = inx * ttx + iny * tty + inz * ttz;
            let tx = ttx - inx * dotNT;
            let ty = tty - iny * dotNT;
            let tz = ttz - inz * dotNT;
            const tl = Math.hypot(tx, ty, tz) || 1;
            tx /= tl; ty /= tl; tz /= tl;

            const bx = (iny * tz - inz * ty) * sign;
            const by = (inz * tx - inx * tz) * sign;
            const bz = (inx * ty - iny * tx) * sign;

            const o = idx * 4;
            const br0 = baseOrig[o] / 255;
            const bg0 = baseOrig[o + 1] / 255;
            const bb0 = baseOrig[o + 2] / 255;

            for (const layer of triLayers) {
              let mw = layer.cfg.opacity ?? 1.0;
              if (layer.cfg.color_mask) mw *= evalColorMask(br0, bg0, bb0, layer.cfg.color_mask);
              if (layer.maskImage) {
                sampleBilinear(layer.maskImage.rgba, layer.maskImage.width, layer.maskImage.height, (px + 0.5) / width, (py + 0.5) / height, scratch.s0);
                mw *= scratch.s0[0];
              }
              if (mw <= 1e-5) continue;
              const sample = samplePatinaTriplanar(
                layer.maps, wpX, wpY, wpZ, inx, iny, inz, tx, ty, tz, bx, by, bz, layer.cfg, scratch
              );
              applyPixelComposite(idx, baseOrig, outBase, outNorm, outOrm, outEmissive, sample, layer.maps, layer.cfg, mw, scratch);
            }
          }
        }
      }
    }

    // Dilate UV gutters so mipmaps never bleed across chart boundaries.
    if (gutterPx > 0 && triTexelsCovered > 0) {
      const toDilate = [outBase, outNorm, outOrm];
      if (outEmissive) toDilate.push(outEmissive);
      dilateGutters(toDilate, covered, width, height, gutterPx);
    }
  }

  // 2. Apply any UV-space layers across the whole texture
  if (uvOnlyLayers.length > 0) {
    for (let py = 0; py < height; py++) {
      const v = (py + 0.5) / height;
      for (let px = 0; px < width; px++) {
        const u = (px + 0.5) / width;
        const idx = py * width + px;
        const o = idx * 4;
        const br0 = baseOrig[o] / 255;
        const bg0 = baseOrig[o + 1] / 255;
        const bb0 = baseOrig[o + 2] / 255;
        for (const layer of uvOnlyLayers) {
          let mw = layer.cfg.opacity ?? 1.0;
          if (layer.cfg.color_mask) mw *= evalColorMask(br0, bg0, bb0, layer.cfg.color_mask);
          if (layer.maskImage) {
            sampleBilinear(layer.maskImage.rgba, layer.maskImage.width, layer.maskImage.height, u, v, scratch.s0);
            mw *= scratch.s0[0];
          }
          if (mw <= 1e-5) continue;
          const sample = samplePatinaUv(layer.maps, u, v, layer.cfg, scratch);
          applyPixelComposite(idx, baseOrig, outBase, outNorm, outOrm, outEmissive, sample, layer.maps, layer.cfg, mw, scratch);
        }
      }
    }
  }

  return {
    baseRgba: outBase,
    normRgba: outNorm,
    ormRgba: outOrm,
    emissiveRgba: outEmissive,
    triTexelsCovered,
    totalTexels: width * height,
  };
}
