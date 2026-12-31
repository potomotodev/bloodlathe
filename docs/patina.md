# Procedural PBR Textures with Patina

This fork pairs **Bloodlathe** (geometry, UV atlas, rigging, jaws, wings, animations) with **[Patina](https://github.com/potomotodev/patina-toolset)** (Substance-style procedural PBR recipes, up to 8K, live browser tuning) behind a thin, decoupled `.glb` post-process bridge.

Nothing in Bloodlathe's skeleton, skin weights, jaw, or animations is modified.

## Setup (pinned & offline-friendly)

Exact pinned commits and checksums live in [`TOOLCHAIN.lock.json`](../TOOLCHAIN.lock.json) in both forks.

1. **Bloodlathe** (`potomotodev/bloodlathe`):
   ```sh
   git clone https://github.com/potomotodev/bloodlathe
   cd bloodlathe
   # Optional offline install: place blood-0.0.25-<host>.tar.gz in tools/blood/cache/
   # (or pass BLOOD_ARCHIVE=/path/to/blood-0.0.25-<host>.tar.gz)
   ./bloodlathe setup
   ```
2. **Patina** (`potomotodev/patina-toolset`, cloned beside `bloodlathe`):
   ```sh
   cd ..
   git clone https://github.com/potomotodev/patina-toolset
   cd patina-toolset
   uv sync --frozen
   ```
   On Linux without a Vulkan GPU, Patina runs on CPU via Mesa `lavapipe` (`--device cpu`).
3. **Verify the link from Bloodlathe:**
   ```sh
   ./bloodlathe patina check
   ```
   The bridge auto-discovers `../patina-toolset`, or you can set `PATINA_DIR` / `PATINA_BIN`.

## Workflow

1. **Build your character, creature, or prop in Bloodlathe** as usual (`./bloodlathe build NAME`).
2. **Inspect the `.glb`'s material slots and generate a starter manifest:**
   ```sh
   ./bloodlathe patina NAME inspect
   ./bloodlathe patina NAME init
   ```
   This creates `studio/creatures/NAME/patina.json`.
3. **Author and interactively tune `.pat` materials in Patina:**
   ```sh
   cd ../patina-toolset
   uv run patina gui my_scales.pat
   ```
   Every slider tweak writes back to the `.pat` recipe.
4. **Apply Patina maps to your `.glb`:**
   ```sh
   ./bloodlathe patina NAME                 # exports changed .pat recipes & bakes into NAME.glb
   ./bloodlathe patina NAME --device cpu    # force CPU Vulkan (lavapipe)
   ./bloodlathe patina NAME --dry           # preview queued Patina export commands without writing
   ./bloodlathe patina NAME undo            # restore NAME-pre-patina.glb
   ```
   The original Bloodlathe build is preserved at `out/.../NAME-pre-patina.glb`. Re-running `./bloodlathe patina NAME` always composites from that clean backup so repeated tuning never compounds artifacts.

## Manifest format (`studio/creatures/NAME/patina.json`)

Each entry under `"materials"` targets a glTF material name from `./bloodlathe patina NAME inspect` (e.g. `body`, `wings`, `metal`).

```json
{
  "defaults": {
    "patina_size": 1024,
    "supersample": 2,
    "gutter_px": 8,
    "albedo_format": "png-rgb"
  },
  "materials": {
    "body": {
      "layers": [
        {
          "recipe": "obsidian_scales.pat",
          "projection": "triplanar",
          "mode": "detail",
          "tile_size": 0.45,
          "albedo_strength": 0.35,
          "normal_strength": 0.85,
          "roughness_strength": 1.0,
          "metallic_strength": 1.0,
          "ao_strength": 0.85
        },
        {
          "recipe": "molten_plates.pat",
          "projection": "triplanar",
          "mode": "detail",
          "tile_size": 0.35,
          "color_mask": {
            "hue": [10, 55],
            "sat_min": 0.35,
            "val_min": 0.25,
            "feather": 0.15
          },
          "emissive_strength": 0.75
        }
      ]
    },
    "wings": {
      "recipe": "presets/leather_folds.pat",
      "projection": "uv",
      "uv_scale": [2, 2],
      "mode": "detail",
      "albedo_strength": 0.3,
      "normal_strength": 0.9,
      "roughness_strength": 1.0
    }
  }
}
```

### Key options

| Field | Values / Default | Purpose |
|---|---|---|
| `recipe` | path to `.pat` | Resolved relative to `patina.json`, repo root, `$PATINA_DIR`, or `$PATINA_DIR/presets/`. Exported with `--profile png --normal gl` and cached by content SHA-256. |
| `maps_dir` | path to PNG folder | Alternative to `recipe`: use pre-exported Patina PNGs (`*_albedo.png`, `*_normal.png`, `*_roughness.png`, `*_metallic.png`, `*_ao.png`, optional `*_emissive.png`) completely offline. |
| `projection` | `"triplanar"` \| `"uv"` | `"triplanar"` rasterizes the 3D mesh into Bloodlathe's UV atlas with world-space triplanar projection + gutter dilation (zero seams across UV islands). `"uv"` tiles directly in UV space (ideal for props, wings, flat armor). |
| `tile_size` | metres (`0.5`) | World-space tile size for `"triplanar"` projection, matching Patina's `tile_size`. |
| `mode` | `"detail"` \| `"replace"` | `"detail"` keeps Bloodlathe's painted markings/anatomy, adds micro-albedo variation, RNM-blends normals, and applies real roughness/metallic/AO. `"replace"` writes Patina maps directly (great for props/armor). |
| `color_mask` | `{ hue, sat_min, val_min, feather, invert }` | Smooth HSV mask evaluated against Bloodlathe's original painted `baseColor` to target specific anatomical regions (e.g., glowing belly plates vs. dark scales). |
| `mask_image` | path to grayscale PNG | Optional explicit UV-space layer mask. |
| `output_size` | integer (optional) | Resizes the glTF material's baked maps (e.g. `2048` or `4096`) before compositing. |
