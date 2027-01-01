/**
 * Weld by position, keeping hard edges.
 *
 * Usage: node scripts/weld-by-normal.mjs <in.glb> <out.glb> [posEps=0.002] [normalBuckets=4]
 *
 * This export is a triangle soup: 4.88 M vertices for 1.63 M triangles, three
 * per triangle, nothing shared. gltf-transform's own `weld` merges only
 * bitwise-identical vertices and finds none, and meshoptimizer's simplifier
 * cannot collapse an edge that no two triangles share — which is why
 * `simplify --ratio 0.12` removed 2,310 triangles out of 1.63 M.
 *
 * So vertices are merged when they sit at the same place AND point roughly the
 * same way. The normal bucket is what keeps a panel gap or a body crease from
 * being smoothed over: across a sharp edge the two normals fall in different
 * buckets and the vertices stay apart, exactly as the author had them.
 */
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';

const [, , inPath, outPath, epsArg, normalBucketsArg] = process.argv;
const EPS = Number(epsArg ?? 0.002);          // position grid, model units
const NB = Number(normalBucketsArg ?? 4);      // normal quantisation, per axis

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const doc = await io.read(inPath);

let vBefore = 0, vAfter = 0, tBefore = 0;
for (const mesh of doc.getRoot().listMeshes()) {
  for (const prim of mesh.listPrimitives()) {
    const pos = prim.getAttribute('POSITION');
    const nrm = prim.getAttribute('NORMAL');
    const idx = prim.getIndices();
    if (!pos || !idx) continue;
    const n = pos.getCount();
    vBefore += n;
    tBefore += idx.getCount() / 3;

    const semantics = prim.listSemantics();
    const attrs = semantics.map((s) => [s, prim.getAttribute(s)]);
    const map = new Map();
    const remap = new Uint32Array(n);
    const keep = [];
    const p = [0, 0, 0];
    const q = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      pos.getElement(i, p);
      let key = `${Math.round(p[0] / EPS)},${Math.round(p[1] / EPS)},${Math.round(p[2] / EPS)}`;
      if (nrm) {
        nrm.getElement(i, q);
        key += `|${Math.round(q[0] * NB)},${Math.round(q[1] * NB)},${Math.round(q[2] * NB)}`;
      }
      let at = map.get(key);
      if (at === undefined) { at = keep.length; map.set(key, at); keep.push(i); }
      remap[i] = at;
    }
    vAfter += keep.length;
    if (keep.length === n) continue;

    for (const [semantic, attr] of attrs) {
      const comps = attr.getElementSize();
      const src = attr.getArray();
      const Cls = src.constructor;
      const dst = new Cls(keep.length * comps);
      for (let k = 0; k < keep.length; k++) {
        const from = keep[k] * comps;
        for (let c = 0; c < comps; c++) dst[k * comps + c] = src[from + c];
      }
      prim.setAttribute(semantic, attr.clone().setArray(dst));
    }
    const oldIdx = idx.getArray();
    const newIdx = keep.length > 65535 ? new Uint32Array(oldIdx.length) : new Uint16Array(oldIdx.length);
    for (let i = 0; i < oldIdx.length; i++) newIdx[i] = remap[oldIdx[i]];
    prim.setIndices(idx.clone().setArray(newIdx));
  }
}
console.log(`weld: ${vBefore} → ${vAfter} vertices (${(vAfter / vBefore * 100).toFixed(1)}%), ${Math.round(tBefore)} triangles unchanged`);
await io.write(outPath, doc);
