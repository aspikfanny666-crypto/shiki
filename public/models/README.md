# public/models

Four cars ship here, all Draco-compressed. Which one is loaded is a user
setting; the catalogue that describes them (dimensions, physics tuning,
material patterns, how much the renderer may restyle them) is `src/cars.js`.

```
public/models/bmw-f90.glb      1.16 MB, Draco glTF binary, 305,984 triangles, 144 meshes
public/models/bmw-m4-cs.glb    2.08 MB, Draco glTF binary, 166,313 triangles,  48 meshes
public/models/mercedes-gls600.glb  1.77 MB, Draco glTF binary, 474,445 triangles, 86 meshes
public/models/bmw-m3-g80.glb   2.58 MB, Draco glTF binary, 429,852 triangles,  72 meshes
```

## bmw-f90.glb — BMW M5 CS (F90)

The file in the repo has been through `gltf-transform prune` (it carried a UV
set for 89 materials that have no textures at all) and `weld` (duplicate
vertices merged: 283,444 → 245,822). That is 12.8 MB → 7.8 MB with **exactly
the same 305,984 triangles** and identical measurements — verified by re-running
the import analysis and the driving tests against both files.

**What this file actually is**

| | |
|---|---|
| Title | **BMW M5 CS (F90)** |
| Author | **fvrenbld** — https://sketchfab.com/890244234 |
| License | **CC BY 4.0** — http://creativecommons.org/licenses/by/4.0/ |
| Source | https://sketchfab.com/3d-models/bmw-m5-cs-f90-8f74fb3420e24213aaeea33dc99450a3 |
| Exporter | Sketchfab 17.15.0 (`objcleaner` + `materialmerger` + `gles` pipeline) |

This is **not** the model originally linked in the brief
(`bmw-m5-f90-5478e978bd634337adc8e3dc413fbfa3` by Res1n) — that one could not be
downloaded from this environment, since outbound requests to `sketchfab.com`
are refused by the network policy (HTTP 403 on CONNECT). The file above was
supplied directly instead. CC BY 4.0 requires the attribution above to be kept
wherever the model is used; the debug panel shows it in the UI.

## What the exporter did to the file, and how the loader copes

Sketchfab's export pipeline destroyed all naming and merged geometry:

* **every node is called `Object_2` … `Object_99`** — no "wheel", no "body",
  nothing. Node names carry zero information.
* **the four wheels are fused into shared meshes.** One mesh holds two tyres;
  another holds parts of two more, mixed with brake rotors. There is no wheel
  node to rotate.
* **material names survived** (`Meshestires0011Mtl`, `Steeringwheel0011Mtl`,
  `Miscdash1Mtl`, `Brakelightm1Mtl`, `Bonnet1Mtl`, …) and are the only reliable
  labels in the file.
* the model is authored **Z-up, X-forward, ~3.9 units per metre** (19.26 units
  long), so it needs rotating and scaling.
* there are **no textures at all** (0 images) — 89 plain PBR materials.

The loader therefore:

1. identifies parts by **material name**, falling back to geometry, never by
   inventing node names (`src/model/detectParts.js`);
2. measures the tyre material to locate the four wheel volumes, then **splits
   every wheel out at triangle level** into four rotatable groups
   (`src/model/extractWheels.js`);
3. measures and fixes orientation and scale (`src/model/normalizeModel.js`);
4. prints the whole hierarchy, stats and findings to the console
   (`src/model/reportToConsole.js`).

Anything detection gets wrong can be pinned by hand in
`src/vehicleConfig.js` → `NODE_OVERRIDES`.

## Replacing the model

Drop any other car GLB in as `bmw-f90.glb` and reload. Draco, Meshopt and
KTX2/Basis compression are all supported (decoders are served locally from
`public/draco/` and `public/basis/`, copied out of `three` by
`scripts/copy-decoders.mjs`).

If the file is missing the app still runs: it falls back to a procedural
placeholder car whose every node is prefixed `PLACEHOLDER_`, and the debug panel
shows a red banner so it can never be mistaken for the real model.

---

## bmw-m4-cs.glb — 2025 BMW M4 CS VR46 Edition

| | |
|---|---|
| Title | **2025 BMW M4 CS VR46 Edition** |
| Author | **BMW'S Lost Proxy** — https://sketchfab.com/Bmws_Lost_Proxy |
| License | **CC BY 4.0** — http://creativecommons.org/licenses/by/4.0/ (commercial use allowed) |
| Source | https://sketchfab.com/3d-models/2025-bmw-m4-cs-vr46-edition-3d111a7ed0f544bc9215e3038db4c8dc |
| Exporter | Sketchfab 16.95.0 |

Unlike the M5, this one **keeps its full PBR texture set** — base colour,
metallic-roughness, normal and emissive maps, plus `KHR_materials_transmission`
glass and `KHR_materials_clearcoat` on the spoiler. The head and tail lights
are already lit by the author's emissive map, so the simulator does not add a
light layer to this car and does not touch its materials at all (see
`restyleMaterials: false` and `lightLayer: false` in `src/cars.js`).

### What was done to the file, and why

The download was 20.4 MB with **1,019 separate primitives** — the wheels alone
were 972 `polySurface*` pieces, every one its own draw call. That is the single
thing that would have made this car unusable on a phone. The pipeline run
against it:

```
gltf-transform prune      → drop unused accessors and one unreferenced texture
gltf-transform dedup      → 20.4 MB → 14.5 MB
gltf-transform flatten    → collapse 3,125 wrapper nodes
gltf-transform join       → merge primitives by material: 1,019 → 27
gltf-transform weld       → merge duplicate vertices
gltf-transform webp -q 85 → textures 7.1 MB PNG → 1.2 MB WebP
drop TANGENT, TEXCOORD_1  → three.js derives tangents from the normal map
gltf-transform prune      → 20.4 MB → 7.2 MB
```

**166,313 triangles in and out — not one was removed.** `COLOR_0` was measured
before being considered for removal, found not to be uniform white, and kept.

### What the loader finds in it

Node names are `Object_N` here too, so the same material-name + measured
geometry detection runs. Measured after loading, against the real car:

| | measured | real M4 CS | error |
|---|---|---|---|
| length | 4.794 m | 4.794 m | — (scale normalised to it) |
| height | 1.391 m | 1.393 m | −0.1 % |
| wheelbase | 2.858 m | 2.857 m | +0.04 % |
| front track | 1.598 m | 1.617 m | −1.2 % |
| wheel diameter | 0.674 m | 0.675 m (275/35 R19) | −0.1 % |

The wheelbase and wheel diameter landing within a millimetre of the real car,
from geometry alone, is the check that the wheel split found the right
triangles. One material (`…Wheel1A…Material.032`) covers rim, tyre and hub
together, so `tire` in this car's material patterns matches that name rather
than the word "tyre", which appears nowhere in the file.

---

## mercedes-gls600.glb — Mercedes-Maybach GLS 600

| | |
|---|---|
| Title | **Mersedes- Benz Maybach GLS 600** |
| Author | **Black Snow** — https://sketchfab.com/BlackSnow02 |
| License | **CC BY 4.0** — http://creativecommons.org/licenses/by/4.0/ (commercial use allowed) |
| Source | https://sketchfab.com/3d-models/mersedes-benz-maybach-gls-600-34c4687ba8204efaa7551afea9f5689f |
| Exporter | Sketchfab 16.64.0 |

Like the M5, this one carries **no textures at all** — 63 flat materials — so it
gets the material pass and its look is rebuilt from material names. Unlike the
M5, those names survived intact, and several of them are Russian: `gls_fara`
(фара, headlight), `gls_svet` (свет, light), `gls_torpedka` (торпедка,
dashboard), alongside `gls_stop`, `gls_sigl` / `gls_sigr` for the indicators.
That is a large part of why the detector reads material names rather than
guessing from English words: this car's lights would be invisible to any
English-only pattern.

### What was done to the file

```
gltf-transform prune/dedup/flatten/join/weld  → 270 primitives → 58
COLOR_0 float32 → normalized ubyte            → 3.25 MB → 0.81 MB
gltf-transform draco                          → 15.9 MB → 1.77 MB
```

`COLOR_0` was measured before being touched: 212,953 vertices carrying about
**62 distinct colours**, most primitives a single flat colour. Float32 RGBA is
16 bytes a vertex for that, and normalized unsigned byte is the standard glTF
encoding for exactly this case — a 4× saving with nothing visible lost, and no
extension needed.

**All 474,445 triangles are still there.** An earlier version of this file went
through `gltf-transform simplify --ratio 0.6` to fit a size budget, dropping it
to 287k — and that visibly dented the tailgate and the rear bumper. Draco is
six times smaller than the simplified version *and* lossless in topology, so
the decimation was removed. Measured after the swap, the loader reports exactly
the same triangle count, mesh count, wheelbase, track and wheel radius as the
uncompressed file.



### Finding the wheels when the names lie

The export calls two materials `wheel_42a` and `wheel_42b`. **Neither is a
wheel.** Measured, `wheel_42b.038` spreads over 1.89 × 1.39 × 4.95 m — the
whole car.

The real tyre is the one material the exporter never named: it came through as
`Scene_-_Root.001`. Of all 43 materials it is the only one that forms four
separate clusters of **0.29 × 0.81 × 0.81 m**, one per corner — which is a
275/50 R21 to the centimetre. `gls_kaki.104` is the rim inside it, at 0.64 m.

Measured after loading, against the real Maybach GLS 600:

| | measured | real GLS 600 | error |
|---|---|---|---|
| length | 5.054 m | 5.205 m | −2.9 % |
| height | 1.813 m | 1.840 m | −1.5 % |
| wheelbase | 3.058 m | 3.135 m | −2.5 % |
| front track | 1.607 m | 1.679 m | −4.3 % |
| wheel diameter | 0.817 m | 0.808 m (275/50 R21) | +1.1 % |

This car does **not** get a turning steering wheel: `gls_amg_steer` is an
18-triangle AMG badge, and the rim itself is welded into the cabin mesh.
Spinning a floating badge would look worse than not animating anything.

It is also the only car with **Recovery Mode** — see SIMULATOR.md.

---

## bmw-m3-g80.glb — BMW M3 Competition (G80)

| | |
|---|---|
| Title | **BMW M3 Competition G80** |
| Author | **SLB** — https://sketchfab.com/SLBofficial |
| License | **CC BY 4.0** — http://creativecommons.org/licenses/by/4.0/ (commercial use allowed) |
| Source | https://sketchfab.com/3d-models/bmw-m3-competition-g80-0550ac4d2a3846b3bb75370eb8ef84c1 |
| Exporter | Sketchfab 16.12.0 |

This one arrived as **133 MB and 1,630,054 triangles** — 3.4× the heaviest car
already in the set. It also arrived with its head and tail lights already
emissive (`KHR_materials_emissive_strength` 8.5 white at the front, 10 red at
the back), which is why nothing here touches them.

### The triangle soup

The first attempt at decimating it removed **2,310 triangles out of 1.63 M**,
whatever ratio was asked for. The reason was in the vertex count: 4,879,671
vertices for 1,630,054 triangles — almost exactly three per triangle. Nothing
was shared. `gltf-transform weld` merges only bitwise-identical vertices and
found none, and meshoptimizer cannot collapse an edge that no two triangles
share.

So vertices are welded by position *and normal direction* first. The normal
bucket is the point: across a panel gap or a body crease the two normals fall
in different buckets and the vertices stay apart, so the hard edges the author
drew survive. That took 4.88 M vertices to 1.10 M, after which the simplifier
works normally.

```
prune/dedup/flatten/join                      → 93 primitives → 30
weld by position + normal (0.002 u, 4 buckets) → 4.88 M → 1.10 M vertices
gltf-transform simplify --ratio 0.2            → 1,630,054 → 429,852 triangles
gltf-transform draco                           → 133 MB → 2.58 MB
```

Decimation was checked before it was kept, because the same step visibly dented
the GLS's tailgate. Rendered side by side against the full-detail file at the
same three camera angles, 429,852 triangles is indistinguishable: the door
shuts, the kidney grille, the quad exhausts, the diffuser and the wheel spokes
all survive. There is simply far more redundancy to give up at 1.6 M triangles
than there was at 474 k.

### Finding the parts when nothing has a name

Every material is `Material.NNN` and every node `model_NN_Material.NNN_0`, so
all of these came from sampling positions out of the file:

| material | what the measurement showed | what it is |
|---|---|---|
| `Material.005` | four clusters, 4.4 × 10.6 × 10.6 units = **0.677 m** | tyre (275/35 R19) |
| `Material.002` | four 0.6 × 5.8 × 5.8 discs inside those | brake rotors |
| `Material.009` | dark red, roughness 0.99, four small clusters | calipers |
| `Material.027` | emissive 1,1,1 at strength 8.5, strip at +Z | headlights |
| `Material.024` | emissive 1,0,0 at strength 10, strip at −Z | tail lights |
| `Material.001` | light blue with clearcoat, spans the car | paint |

The two lit strips double as orientation markers, and the loader used them:
it measured the car as facing +Z and flipped it.

Measured after loading, against the real M3 Competition:

| | measured | real M3 Competition | error |
|---|---|---|---|
| length | 4.794 m | 4.794 m | — (scale normalised to it) |
| height | 1.455 m | 1.433 m | +1.5 % |
| wheelbase | 2.849 m | 2.857 m | −0.3 % |
| front track | 1.579 m | 1.617 m | −2.3 % |
| wheel diameter | 0.678 m | 0.675 m | +0.4 % |

At 72 meshes and ~128 draw calls it is the **cheapest car here to draw**,
despite having the second-highest triangle count.
