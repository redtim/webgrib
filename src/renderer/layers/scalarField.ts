/**
 * ScalarFieldLayer — renders a single decoded GRIB2 field on top of a
 * MapLibre GL map as a custom WebGL2 layer.
 *
 * Pipeline:
 *   1. `setData(field, grid)` uploads values to an R32F texture and computes
 *      LCC projection constants + the grid's axis-aligned mercator bounding
 *      rectangle on the CPU.
 *   2. `render()` draws a single quad whose vertex positions are in MapLibre
 *      Mercator unit-square coordinates (`[0,1]²`). The vertex shader
 *      transforms those to clip space via the map's camera matrix — the same
 *      pattern used by MapLibre's own custom-layer example. The fragment
 *      shader receives perspective-correct interpolated mercator coordinates
 *      and unprojects each fragment back to lon/lat, forward-projects through
 *      LCC, and samples the grid.
 *
 * This approach avoids the fragile "unproject from clip space via
 * inverse MVP" dance, which breaks under any pitch/perspective.
 */

import type { CustomLayerInterface, Map as MlMap } from 'maplibre-gl';
import type { mat4 } from 'gl-matrix';
import type { DecodedField, LambertConformalGrid } from '../../grib2/types.js';
import { buildProgram } from '../gl/program.js';
import {
  createColormapTexture,
  createScalarTexture,
  createVectorTexture,
  enableFloatTextureExtensions,
  type FloatTexture,
} from '../gl/texture.js';
import { colormap, type ColormapName } from '../colormaps.js';
import { LCC_GLSL, computeLccUniforms, gridLonLatBounds, lonLatToGridUV, lonLatToMercator, type LccUniforms } from '../projections/lcc.js';
import {
  LATLON_GLSL, computeLatLonUniforms, lonLatToGridUVLatLon, latLonBoundsToMercator,
  type LatLonBounds, type LatLonUniforms,
} from '../projections/latlon.js';
import { MASK_VALUE_OFFSET, WATER_MASK_GLSL, WaterMask, WaterMaskGL } from './waterMask.js';
import type { DemMosaic } from '../../bathymetry/demClient.js';
import type { DatumGrid } from '../../tides/datumField.js';

const VS = /* glsl */ `#version 300 es
in  vec2 aMercator;     // [0,1]² Web Mercator unit square
uniform mat4 uMatrix;   // MapLibre camera matrix (mercator → clip)
out vec2 vMercator;
void main() {
  vMercator = aMercator;
  gl_Position = uMatrix * vec4(aMercator, 0.0, 1.0);
}
`;

const FS = /* glsl */ `#version 300 es
precision highp float;
${LCC_GLSL}

uniform sampler2D uField;
uniform sampler2D uLut;
uniform vec2      uValueRange;
uniform float     uStep;
uniform float     uOpacity;

in  vec2 vMercator;
out vec4 outColor;

// Unit-square Mercator → lon/lat (radians). Matches MapLibre's convention:
// (0, 0) = top-left (180°W, ~85.05°N); (1, 1) = bottom-right.
vec2 unprojectUnitMercator(vec2 xy) {
  float lon = xy.x * 6.28318530718 - 3.14159265359;
  float y   = 3.14159265359 * (1.0 - 2.0 * xy.y);
  float lat = atan(sinh(y));
  return vec2(lon, lat);
}

void main() {
  vec2 lonLat = unprojectUnitMercator(vMercator);
  vec2 uv = lccToGrid(lonLat);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) discard;

  float v = texture(uField, uv).r;
  if (isnan(v)) discard;
  // Discrete bands: snap to the nearest multiple of uStep (0 = continuous).
  if (uStep > 0.0) v = round(v / uStep) * uStep;

  float t = (v - uValueRange.x) / max(1e-8, uValueRange.y - uValueRange.x);
  t = clamp(t, 0.0, 1.0);
  vec4 lut = texture(uLut, vec2(t, 0.5));
  outColor = vec4(lut.rgb, lut.a * uOpacity);
}
`;

const FS_LATLON = /* glsl */ `#version 300 es
precision highp float;
${LATLON_GLSL}
${WATER_MASK_GLSL}

uniform sampler2D uField;
uniform sampler2D uLut;
uniform vec2      uValueRange;
uniform float     uStep;
uniform float     uOpacity;

// Inundation composite (SF Bay water layers). uComposite: 0 off, 1 level,
// 2 depth. All bounds are (lonMin, lonMax, latMin, latMax) in radians.
uniform int       uComposite;
uniform sampler2D uWlLand;      // unit 3: water level, m MLLW, fully filled; nodes on bounds edges
uniform vec4      uWlBounds;
uniform sampler2D uDem;         // unit 4: ground, m NAVD88, NaN = none; pixels tile the bounds
uniform vec4      uDemBounds;
uniform int       uHasDem;
uniform sampler2D uDatum;       // unit 5: RG = (NAVD88, MHHW) m above MLLW; nodes on bounds edges
uniform vec4      uDatumBounds;
uniform sampler2D uInunLut;     // unit 6: inundation colormap
uniform vec2      uInunRange;   // ft
uniform float     uInunStep;    // ft (0 = continuous)
uniform float     uValueScale;  // m -> display units of uField (bay value from wlLand)
uniform sampler2D uBasin;       // unit 7: screen-space basin spill (m NAVD88) + offset; 0 = no basin
uniform int       uUseBasin;

in  vec2 vMercator;
out vec4 outColor;

vec2 unprojectUnitMercator(vec2 xy) {
  float lon = xy.x * 6.28318530718 - 3.14159265359;
  float y   = 3.14159265359 * (1.0 - 2.0 * xy.y);
  float lat = atan(sinh(y));
  return vec2(lon, lat);
}

// Fraction of the way across bounds (0 at lonMin/latMin, 1 at lonMax/latMax).
vec2 boundsFrac(vec2 lonLat, vec4 b) {
  return (lonLat - b.xz) / (b.yw - b.xz);
}

// Texture coords for a grid whose nodes sit ON the bounds edges: node i is at
// frac = i/(n-1), which is texel centre (i + 0.5)/n, so sampling is exact at nodes.
vec2 nodeUV(vec2 frac, vec2 size) {
  return (clamp(frac, 0.0, 1.0) * (size - 1.0) + 0.5) / size;
}

// Today's lat/lon path: banded uField through uLut, faded by the shoreline mask.
void shadeField(vec2 uv) {
  float v = texture(uField, uv).r;
  if (isnan(v)) discard;
  // Discrete bands: snap to the nearest multiple of uStep (0 = continuous).
  if (uStep > 0.0) v = round(v / uStep) * uStep;

  float mask = waterMaskAlpha();
  if (mask <= 0.0) discard;

  float t = (v - uValueRange.x) / max(1e-8, uValueRange.y - uValueRange.x);
  t = clamp(t, 0.0, 1.0);
  vec4 lut = texture(uLut, vec2(t, 0.5));
  outColor = vec4(lut.rgb, lut.a * uOpacity * mask);
}

// Same colour as shadeField but without the shoreline mask: for wet tidal
// flats outside the polygon, where the mask is ~0. uField may be unfilled
// (NaN) that far onto land; then use the filled wlLand value, scaled the same.
void shadeFieldUnmasked(vec2 uv, float fallback) {
  float v = texture(uField, uv).r;
  if (isnan(v)) v = fallback;
  if (isnan(v)) discard;
  if (uStep > 0.0) v = round(v / uStep) * uStep;
  float t = clamp((v - uValueRange.x) / max(1e-8, uValueRange.y - uValueRange.x), 0.0, 1.0);
  vec4 lut = texture(uLut, vec2(t, 0.5));
  outColor = vec4(lut.rgb, lut.a * uOpacity);
}

// Ground height in m MLLW; false where there is no DEM coverage.
bool sampleGround(vec2 lonLat, out float g) {
  g = 0.0;
  if (uHasDem == 0) return false;
  vec2 f = boundsFrac(lonLat, uDemBounds);
  if (f.x < 0.0 || f.x > 1.0 || f.y < 0.0 || f.y > 1.0) return false;
  float dem = texture(uDem, f).r;   // linear filtering next to a gap gives NaN = no DEM
  if (isnan(dem)) return false;
  float navd88 = texture(uDatum, nodeUV(boundsFrac(lonLat, uDatumBounds), vec2(textureSize(uDatum, 0)))).r;
  g = dem + navd88;                 // NAVD88 zero sits navd88 m above MLLW
  return true;
}

// Spill height (m NAVD88) of the cut-off basin under this pixel, if any:
// the water level at which the open bay first reaches it.
bool basinSpill(out float spillNavd88) {
  spillNavd88 = 0.0;
  if (uUseBasin == 0) return false;
  float v = texelFetch(uBasin, ivec2(gl_FragCoord.xy), 0).r;
  if (v <= 0.0) return false;
  spillNavd88 = v - ${MASK_VALUE_OFFSET.toFixed(1)};
  return true;
}

void main() {
  vec2 lonLat = unprojectUnitMercator(vMercator);
  vec2 uv = latlonToGrid(lonLat);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) discard;

  if (uComposite == 0) { shadeField(uv); return; }

  // Composite. Same order of checks as classifyCell in
  // src/bathymetry/inundation.ts; keep the two in step.
  bool levelMode = uComposite == 1;
  float g;
  bool hasGround = sampleGround(lonLat, g);
  // Water Level with no DEM here: exactly today's rendering.
  if (levelMode && !hasGround) { shadeField(uv); return; }

  float wl = texture(uWlLand, nodeUV(boundsFrac(lonLat, uWlBounds), vec2(textureSize(uWlLand, 0)))).r;
  vec2 datum = texture(uDatum, nodeUV(boundsFrac(lonLat, uDatumBounds), vec2(textureSize(uDatum, 0)))).rg;
  float mhhw = datum.g;
  bool inPoly = waterMaskAlpha() > 0.5;
  // Reachable: in no cut-off basin, or water above the basin's spill height.
  float spillNavd88;
  bool reachable = !basinSpill(spillNavd88) || wl > spillNavd88 + datum.r;

  int cls;                                  // 0 dry, 1 bay, 2 inundated
  if (inPoly) cls = 1;
  else if (!hasGround) cls = 0;
  else if (wl > g && reachable) cls = g < mhhw ? 1 : 2;  // NaN wl compares false -> dry
  else cls = 0;

  if (cls == 0) discard;

  if (cls == 1) {
    if (levelMode) {
      // Inside the polygon: soft shoreline edge. Wet flat (bay by the DEM
      // rule): full opacity, the mask is 0 there.
      if (inPoly) shadeField(uv); else shadeFieldUnmasked(uv, wl * uValueScale);
      return;
    }
    if (!hasGround) discard;                // Water Depth needs ground
    float d = (wl - g) * uValueScale;
    if (uStep > 0.0) d = round(d / uStep) * uStep;
    float t = clamp((d - uValueRange.x) / max(1e-8, uValueRange.y - uValueRange.x), 0.0, 1.0);
    vec4 lut = texture(uLut, vec2(t, 0.5));
    outColor = vec4(lut.rgb, lut.a * uOpacity);
    return;
  }

  // Inundated: flooding depth over ground, ft.
  float ft = (wl - g) * 3.28084;
  if (uInunStep > 0.0) ft = round(ft / uInunStep) * uInunStep;
  float t = clamp((ft - uInunRange.x) / max(1e-8, uInunRange.y - uInunRange.x), 0.0, 1.0);
  vec4 lut = texture(uInunLut, vec2(t, 0.5));
  outColor = vec4(lut.rgb, lut.a * uOpacity); // not the shoreline mask: it is 0 on land
}
`;

/** Inputs for the SF Bay inundation composite (see `setInundation`). */
export interface InundationOptions {
  mode: 'level' | 'depth';
  /** Water level, m MLLW, fully filled (no NaN), nodes on the bounds edges. */
  wlLand: { values: Float32Array; nx: number; ny: number; bounds: LatLonBounds };
  datum: DatumGrid;
  /** m → display units for the bay value: M_TO_FT for level, 1 for depth. */
  valueScale: number;
}

export interface ScalarFieldLayerOptions {
  id?: string;
  colormap?: ColormapName;
  opacity?: number;
  /** Explicit value range. Defaults to the field's (min, max). */
  valueRange?: [number, number];
  /**
   * Subdivisions of the mercator bounding quad. Higher means more vertices
   * (perspective-correct interpolation is used, so a 1×1 quad is geometrically
   * exact, but a mesh reduces fragment shader work when zoomed in and avoids
   * any edge-case precision issues on curved LCC grids). Default: 1.
   */
  meshResolution?: number;
}

export class ScalarFieldLayer implements CustomLayerInterface {
  readonly id: string;
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;

  private map: MlMap | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private programLatLon: WebGLProgram | null = null;
  private vertexBuffer: WebGLBuffer | null = null;
  private indexBuffer: WebGLBuffer | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private vaoLatLon: WebGLVertexArrayObject | null = null;
  private indexCount = 0;

  private fieldTex: FloatTexture | null = null;
  private lutTex: FloatTexture | null = null;
  private lcc: LccUniforms | null = null;
  private latLonU: LatLonUniforms | null = null;
  private latLonBounds: LatLonBounds | null = null;
  private projectionMode: 'lcc' | 'latlon' = 'lcc';

  // Optional shoreline clip for lat/lon (OFS) fields. The GL resources are
  // built lazily on first render and rebuilt if a different mask is set.
  private waterMask: WaterMask | null = null;
  private waterMaskGL: WaterMaskGL | null = null;
  private waterMaskGLSource: WaterMask | null = null;
  // Cut-off basins (polygon value = spill height, m NAVD88) for the
  // inundation composite's reachability check.
  private basins: WaterMask | null = null;
  private basinGL: WaterMaskGL | null = null;
  private basinGLSource: WaterMask | null = null;

  // Retain the decoded field on the CPU so we can sample it in click
  // handlers without a GPU readback. ~8 MB for HRRR CONUS (1799×1059 × 4 B) —
  // a perfectly acceptable cost for interactive inspection.
  private fieldValues: Float32Array | null = null;
  private fieldNx = 0;
  private fieldNy = 0;

  // Inundation composite (lat/lon only). DEM and datum textures persist
  // across forecast hours; only wlLand changes with the timeline.
  private inunMode: 'level' | 'depth' | null = null;
  private inunValueScale = 1;
  private wlLandTex: FloatTexture | null = null;
  private wlLandBounds: LatLonBounds | null = null;
  private datumTex: FloatTexture | null = null;
  private datumSource: DatumGrid | null = null;
  private demTex: FloatTexture | null = null;
  private demBounds: LatLonBounds | null = null;
  private inunLutTex: FloatTexture | null = null;
  private inunRange: [number, number] = [0, 6];
  private inunStep = 0.25;

  private valueRange: [number, number] = [0, 1];
  private valueStep = 0;
  private opacity: number;
  private cmapName: ColormapName;
  private meshRes: number;
  private visible = true;
  // Cached uniform locations per program (avoids getUniformLocation per frame)
  private uniforms = new Map<WebGLProgram, Map<string, WebGLUniformLocation | null>>();

  constructor(opts: ScalarFieldLayerOptions = {}) {
    this.id = opts.id ?? 'gribwebview-scalar';
    this.opacity = opts.opacity ?? 0.85;
    this.cmapName = opts.colormap ?? 'turbo';
    this.meshRes = Math.max(1, opts.meshResolution ?? 1);
    if (opts.valueRange) this.valueRange = opts.valueRange;
  }

  /** Get cached uniform location (avoids per-frame getUniformLocation calls). */
  private uloc(prog: WebGLProgram, name: string): WebGLUniformLocation | null {
    let m = this.uniforms.get(prog);
    if (!m) { m = new Map(); this.uniforms.set(prog, m); }
    if (m.has(name)) return m.get(name)!;
    const loc = this.gl!.getUniformLocation(prog, name);
    m.set(name, loc);
    return loc;
  }

  onAdd(map: MlMap, glAny: WebGL2RenderingContext | WebGLRenderingContext): void {
    const gl = glAny as WebGL2RenderingContext;
    this.map = map;
    this.gl = gl;
    enableFloatTextureExtensions(gl);
    this.program = buildProgram(gl, VS, FS, 'scalarField');
    this.programLatLon = buildProgram(gl, VS, FS_LATLON, 'scalarFieldLatLon');

    this.vertexBuffer = gl.createBuffer();
    this.indexBuffer = gl.createBuffer();
    this.vao = gl.createVertexArray();
    this.vaoLatLon = gl.createVertexArray();
    this.lutTex = createColormapTexture(gl, colormap(this.cmapName));
    this.inunLutTex = createColormapTexture(gl, colormap('inundation'));
  }

  /**
   * Upload a new decoded field, compute the grid's mercator bounding
   * rectangle, and build a tessellated mesh covering it. Called again
   * whenever the field changes so we can re-bound the grid (e.g. if
   * switching between HRRR and a different model's grid).
   */
  setData(field: DecodedField, grid: LambertConformalGrid): void {
    if (!this.gl || !this.program) throw new Error('ScalarFieldLayer.setData called before onAdd');
    const gl = this.gl;

    if (this.fieldTex) gl.deleteTexture(this.fieldTex.tex);
    this.fieldTex = createScalarTexture(gl, field.nx, field.ny, field.values);
    this.lcc = computeLccUniforms(grid);
    this.latLonU = null;
    this.latLonBounds = null;
    this.projectionMode = 'lcc';
    this.valueRange = [field.min, field.max];
    this.fieldValues = field.values;
    this.fieldNx = field.nx;
    this.fieldNy = field.ny;

    // Compute the mercator rectangle that contains the whole LCC grid.
    // We sample the perimeter of the grid in lon/lat and take the
    // bounding box of the resulting mercator coordinates.
    const bounds = gridLonLatBounds(this.lcc, 64);
    const mercMin = lonLatToMercator(bounds.lonMin, bounds.latMax); // top-left (low y)
    const mercMax = lonLatToMercator(bounds.lonMax, bounds.latMin); // bottom-right (high y)

    // Build a mesh of vertices in mercator coords, with an indexed triangle
    // list. Even a 1×1 mesh is geometrically correct (perspective-correct
    // interpolation handles the inside), but a finer mesh lets us clip more
    // tightly in the vertex shader and helps with zoomed-in rendering.
    const N = this.meshRes;
    const verts = new Float32Array((N + 1) * (N + 1) * 2);
    for (let j = 0; j <= N; j++) {
      for (let i = 0; i <= N; i++) {
        const tx = i / N;
        const ty = j / N;
        verts[(j * (N + 1) + i) * 2 + 0] = mercMin.x + (mercMax.x - mercMin.x) * tx;
        verts[(j * (N + 1) + i) * 2 + 1] = mercMin.y + (mercMax.y - mercMin.y) * ty;
      }
    }
    const indices = new Uint16Array(N * N * 6);
    let k = 0;
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const a = j * (N + 1) + i;
        const b = a + 1;
        const c = a + (N + 1);
        const d = c + 1;
        indices[k++] = a; indices[k++] = b; indices[k++] = c;
        indices[k++] = b; indices[k++] = d; indices[k++] = c;
      }
    }
    this.indexCount = indices.length;

    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.DYNAMIC_DRAW);

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    const loc = gl.getAttribLocation(this.program, 'aMercator');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    gl.bindVertexArray(null);

    this.map?.triggerRepaint();
  }

  /**
   * Upload a new field on a regular lat/lon grid. Uses a simpler shader
   * that maps (lon, lat) linearly to grid UV coordinates.
   */
  setDataLatLon(field: DecodedField, bounds: LatLonBounds): void {
    if (!this.gl || !this.programLatLon) throw new Error('ScalarFieldLayer.setDataLatLon called before onAdd');
    const gl = this.gl;

    if (this.fieldTex) gl.deleteTexture(this.fieldTex.tex);
    this.fieldTex = createScalarTexture(gl, field.nx, field.ny, field.values);
    this.latLonU = computeLatLonUniforms(bounds);
    this.latLonBounds = bounds;
    this.lcc = null;
    this.projectionMode = 'latlon';
    this.valueRange = [field.min, field.max];
    this.fieldValues = field.values;
    this.fieldNx = field.nx;
    this.fieldNy = field.ny;

    const { mercMin, mercMax } = latLonBoundsToMercator(bounds);

    const N = this.meshRes;
    const verts = new Float32Array((N + 1) * (N + 1) * 2);
    for (let j = 0; j <= N; j++) {
      for (let i = 0; i <= N; i++) {
        const tx = i / N;
        const ty = j / N;
        verts[(j * (N + 1) + i) * 2 + 0] = mercMin.x + (mercMax.x - mercMin.x) * tx;
        verts[(j * (N + 1) + i) * 2 + 1] = mercMin.y + (mercMax.y - mercMin.y) * ty;
      }
    }
    const indices = new Uint16Array(N * N * 6);
    let k = 0;
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const a = j * (N + 1) + i;
        const b = a + 1;
        const c = a + (N + 1);
        const d = c + 1;
        indices[k++] = a; indices[k++] = b; indices[k++] = c;
        indices[k++] = b; indices[k++] = d; indices[k++] = c;
      }
    }
    this.indexCount = indices.length;

    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.DYNAMIC_DRAW);

    gl.bindVertexArray(this.vaoLatLon);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    const loc = gl.getAttribLocation(this.programLatLon, 'aMercator');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.indexBuffer);
    gl.bindVertexArray(null);

    this.map?.triggerRepaint();
  }

  /**
   * Clip lat/lon fields to a shoreline polygon (null = no clipping). Only
   * affects `setDataLatLon` fields; LCC (HRRR) fields are never masked.
   */
  setWaterMask(mask: WaterMask | null): void {
    this.waterMask = mask;
    this.map?.triggerRepaint();
  }

  /**
   * Basins cut off from the bay (polygon values = spill height, m NAVD88),
   * used by the inundation composite. null = treat all low ground as reachable.
   */
  setBasins(basins: WaterMask | null): void {
    this.basins = basins;
    this.map?.triggerRepaint();
  }

  /**
   * Turn the SF Bay inundation composite on (lat/lon fields only) or off
   * (null = exactly the plain rendering). Re-call on every forecast hour with
   * the new `wlLand`; the datum texture is re-uploaded only when `datum`
   * is a different object.
   */
  setInundation(opts: InundationOptions | null): void {
    const gl = this.gl;
    if (!opts) {
      this.inunMode = null;
      if (gl && this.wlLandTex) gl.deleteTexture(this.wlLandTex.tex);
      this.wlLandTex = null;
      this.wlLandBounds = null;
      this.map?.triggerRepaint();
      return;
    }
    if (!gl) throw new Error('ScalarFieldLayer.setInundation called before onAdd');
    const { wlLand, datum } = opts;
    const wlTex = createScalarTexture(gl, wlLand.nx, wlLand.ny, wlLand.values);
    if (this.wlLandTex) gl.deleteTexture(this.wlLandTex.tex);
    this.wlLandTex = wlTex;
    this.wlLandBounds = wlLand.bounds;
    if (datum !== this.datumSource) {
      const dTex = createVectorTexture(gl, datum.nx, datum.ny, datum.data);
      if (this.datumTex) gl.deleteTexture(this.datumTex.tex);
      this.datumTex = dTex;
      this.datumSource = datum;
    }
    this.inunMode = opts.mode;
    this.inunValueScale = opts.valueScale;
    this.map?.triggerRepaint();
  }

  /**
   * Ground elevation for the composite (m NAVD88, NaN = none). null or an
   * empty mosaic means no DEM. The new texture is created before the old
   * one is deleted, so the previous DEM stays drawable until replaced.
   */
  setDem(dem: DemMosaic | null): void {
    const gl = this.gl;
    if (!dem || dem.nx === 0 || dem.ny === 0) {
      if (gl && this.demTex) gl.deleteTexture(this.demTex.tex);
      this.demTex = null;
      this.demBounds = null;
      this.map?.triggerRepaint();
      return;
    }
    if (!gl) throw new Error('ScalarFieldLayer.setDem called before onAdd');
    const tex = createScalarTexture(gl, dem.nx, dem.ny, dem.values, 'nearest');
    if (this.demTex) gl.deleteTexture(this.demTex.tex);
    this.demTex = tex;
    this.demBounds = dem.bounds;
    this.map?.triggerRepaint();
  }

  /** Inundation colour range and band width, ft. */
  setInundationRange(range: [number, number], step: number): void {
    this.inunRange = range;
    this.inunStep = step;
    this.map?.triggerRepaint();
  }

  setColormap(name: ColormapName): void {
    this.cmapName = name;
    if (this.gl && this.lutTex) {
      this.gl.deleteTexture(this.lutTex.tex);
      this.lutTex = createColormapTexture(this.gl, colormap(name));
      this.map?.triggerRepaint();
    }
  }

  setOpacity(op: number): void { this.opacity = op; this.map?.triggerRepaint(); }
  setValueRange(range: [number, number]): void { this.valueRange = range; this.map?.triggerRepaint(); }
  /** Draw discrete color bands this wide, in data units (0 = continuous ramp). */
  setValueStep(step: number): void { this.valueStep = step; this.map?.triggerRepaint(); }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.map?.triggerRepaint();
  }
  isVisible(): boolean { return this.visible; }

  /**
   * Bilinearly sample the field at a geographic point. Returns null if the
   * point is outside the grid or if no data has been loaded yet. The
   * `missing` component indicates how many of the 4 corner samples were NaN
   * — useful for callers that want to reject partial reads on grid edges.
   */
  sampleAt(lonDeg: number, latDeg: number): { value: number; i: number; j: number; missing: number } | null {
    if (!this.fieldValues) return null;
    let u: number, v: number;
    if (this.projectionMode === 'latlon' && this.latLonBounds) {
      const uv = lonLatToGridUVLatLon(this.latLonBounds, lonDeg, latDeg);
      u = uv.u; v = uv.v;
    } else if (this.lcc) {
      const uv = lonLatToGridUV(this.lcc, lonDeg, latDeg);
      u = uv.u; v = uv.v;
    } else {
      return null;
    }
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;

    const nx = this.fieldNx, ny = this.fieldNy;
    const fx = u * (nx - 1);
    const fy = v * (ny - 1);
    const i0 = Math.floor(fx), j0 = Math.floor(fy);
    const i1 = Math.min(nx - 1, i0 + 1);
    const j1 = Math.min(ny - 1, j0 + 1);
    const tx = fx - i0;
    const ty = fy - j0;

    const v00 = this.fieldValues[j0 * nx + i0]!;
    const v10 = this.fieldValues[j0 * nx + i1]!;
    const v01 = this.fieldValues[j1 * nx + i0]!;
    const v11 = this.fieldValues[j1 * nx + i1]!;
    let missing = 0;
    if (Number.isNaN(v00)) missing++;
    if (Number.isNaN(v10)) missing++;
    if (Number.isNaN(v01)) missing++;
    if (Number.isNaN(v11)) missing++;

    // If any corner is missing, fall back to nearest-present; if all are
    // missing, return the nearest (likely NaN) and let the caller decide.
    if (missing === 0) {
      const top = v00 * (1 - tx) + v10 * tx;
      const bot = v01 * (1 - tx) + v11 * tx;
      return { value: top * (1 - ty) + bot * ty, i: Math.round(fx), j: Math.round(fy), missing };
    }
    const nearest = this.fieldValues[Math.round(fy) * nx + Math.round(fx)]!;
    return { value: nearest, i: Math.round(fx), j: Math.round(fy), missing };
  }

  render(glAny: WebGL2RenderingContext | WebGLRenderingContext, matrix: mat4): void {
    const gl = glAny as WebGL2RenderingContext;
    if (!this.visible) return;
    if (!this.fieldTex || !this.lutTex || !this.indexCount) return;

    const useLatLon = this.projectionMode === 'latlon';
    const prog = useLatLon ? this.programLatLon : this.program;
    const vao = useLatLon ? this.vaoLatLon : this.vao;
    if (!prog) return;
    if (useLatLon && !this.latLonU) return;
    if (!useLatLon && !this.lcc) return;

    gl.useProgram(prog);
    gl.bindVertexArray(vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fieldTex.tex);
    gl.uniform1i(this.uloc(prog,'uField'), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex.tex);
    gl.uniform1i(this.uloc(prog,'uLut'), 1);

    gl.uniformMatrix4fv(this.uloc(prog,'uMatrix'), false, matrix as Float32Array);
    gl.uniform2f(this.uloc(prog,'uValueRange'), this.valueRange[0], this.valueRange[1]);
    gl.uniform1f(this.uloc(prog,'uStep'), this.valueStep);
    gl.uniform1f(this.uloc(prog,'uOpacity'), this.opacity);

    if (useLatLon) {
      const u = this.latLonU!;
      gl.uniform4f(this.uloc(prog,'uLatLonBounds'), u.lonMin, u.lonMax, u.latMin, u.latMax);

      // Shoreline clip: render the mask for this camera into an offscreen
      // texture first, then bind it for the fragment shader. Doing it here
      // (rather than before useProgram) keeps the mask pass fully
      // self-contained; it restores program/VAO/FBO state itself.
      let maskTex: WebGLTexture | null = null;
      if (this.waterMask) {
        if (!this.waterMaskGL || this.waterMaskGLSource !== this.waterMask) {
          this.waterMaskGL?.dispose();
          this.waterMaskGL = new WaterMaskGL(gl, this.waterMask);
          this.waterMaskGLSource = this.waterMask;
        }
        maskTex = this.waterMaskGL.render(matrix);
        gl.useProgram(prog);
        gl.bindVertexArray(vao);
      }
      // Basin spill heights, rendered the same way. Done before any sampler
      // unit is bound: the offscreen pass can touch the active unit's binding.
      const composite = this.inunMode !== null && this.wlLandTex && this.datumTex && this.inunLutTex;
      let basinTex: WebGLTexture | null = null;
      if (composite && this.basins) {
        if (!this.basinGL || this.basinGLSource !== this.basins) {
          this.basinGL?.dispose();
          this.basinGL = new WaterMaskGL(gl, this.basins, { values: true });
          this.basinGLSource = this.basins;
        }
        basinTex = this.basinGL.render(matrix);
        gl.useProgram(prog);
        gl.bindVertexArray(vao);
      }
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, maskTex);
      gl.uniform1i(this.uloc(prog,'uMask'), 2);
      gl.uniform1i(this.uloc(prog,'uUseMask'), maskTex ? 1 : 0);

      // Inundation composite. Units 3–6 are always assigned (null when off)
      // so no sampler aliases a unit holding a different texture.
      gl.uniform1i(this.uloc(prog,'uComposite'), composite ? (this.inunMode === 'level' ? 1 : 2) : 0);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, composite ? this.wlLandTex!.tex : null);
      gl.uniform1i(this.uloc(prog,'uWlLand'), 3);
      gl.activeTexture(gl.TEXTURE4);
      gl.bindTexture(gl.TEXTURE_2D, composite && this.demTex ? this.demTex.tex : null);
      gl.uniform1i(this.uloc(prog,'uDem'), 4);
      gl.activeTexture(gl.TEXTURE5);
      gl.bindTexture(gl.TEXTURE_2D, composite ? this.datumTex!.tex : null);
      gl.uniform1i(this.uloc(prog,'uDatum'), 5);
      gl.activeTexture(gl.TEXTURE6);
      gl.bindTexture(gl.TEXTURE_2D, composite ? this.inunLutTex!.tex : null);
      gl.uniform1i(this.uloc(prog,'uInunLut'), 6);
      gl.activeTexture(gl.TEXTURE7);
      gl.bindTexture(gl.TEXTURE_2D, basinTex);
      gl.uniform1i(this.uloc(prog,'uBasin'), 7);
      gl.uniform1i(this.uloc(prog,'uUseBasin'), basinTex ? 1 : 0);
      if (composite) {
        const rad = (b: LatLonBounds): [number, number, number, number] => {
          const r = computeLatLonUniforms(b);
          return [r.lonMin, r.lonMax, r.latMin, r.latMax];
        };
        gl.uniform4f(this.uloc(prog,'uWlBounds'), ...rad(this.wlLandBounds!));
        gl.uniform4f(this.uloc(prog,'uDatumBounds'), ...rad(this.datumSource!.bounds));
        gl.uniform1i(this.uloc(prog,'uHasDem'), this.demTex ? 1 : 0);
        if (this.demBounds) gl.uniform4f(this.uloc(prog,'uDemBounds'), ...rad(this.demBounds));
        gl.uniform2f(this.uloc(prog,'uInunRange'), this.inunRange[0], this.inunRange[1]);
        gl.uniform1f(this.uloc(prog,'uInunStep'), this.inunStep);
        gl.uniform1f(this.uloc(prog,'uValueScale'), this.inunValueScale);
      }
    } else {
      const u = this.lcc!;
      gl.uniform1f(this.uloc(prog,'uLccN'), u.n);
      gl.uniform1f(this.uloc(prog,'uLccF'), u.F);
      gl.uniform1f(this.uloc(prog,'uLccRho0'), u.rho0);
      gl.uniform1f(this.uloc(prog,'uLccLambda0'), u.lambda0);
      gl.uniform1f(this.uloc(prog,'uLccRadius'), u.radius);
      gl.uniform2f(this.uloc(prog,'uLccOrigin'), u.originX, u.originY);
      gl.uniform2f(this.uloc(prog,'uLccStep'), u.dx, u.dy);
      gl.uniform2f(this.uloc(prog,'uLccGridSize'), u.nx, u.ny);
      gl.uniform2f(this.uloc(prog,'uLccScan'), u.scanX, u.scanY);
    }

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_SHORT, 0);

    // Restore MapLibre-expected GL state. MapLibre's custom-layer contract
    // requires us not to leave blending/depth/stencil/culling in an
    // unexpected state, and the default blending mode is premultiplied
    // alpha (`ONE, ONE_MINUS_SRC_ALPHA`). Any vector layers drawn after
    // this custom layer (roads, labels, the coastline stroke) will
    // composite incorrectly without this reset.
    gl.bindVertexArray(null);
    gl.useProgram(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    for (const unit of [gl.TEXTURE2, gl.TEXTURE3, gl.TEXTURE4, gl.TEXTURE5, gl.TEXTURE6, gl.TEXTURE7]) {
      gl.activeTexture(unit);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  onRemove(_map: MlMap, glAny: WebGL2RenderingContext | WebGLRenderingContext): void {
    const gl = glAny as WebGL2RenderingContext;
    this.waterMaskGL?.dispose();
    this.waterMaskGL = null;
    this.waterMaskGLSource = null;
    this.basinGL?.dispose();
    this.basinGL = null;
    this.basinGLSource = null;
    if (this.fieldTex) gl.deleteTexture(this.fieldTex.tex);
    if (this.lutTex) gl.deleteTexture(this.lutTex.tex);
    for (const t of [this.wlLandTex, this.datumTex, this.demTex, this.inunLutTex]) {
      if (t) gl.deleteTexture(t.tex);
    }
    this.wlLandTex = this.datumTex = this.demTex = this.inunLutTex = null;
    this.datumSource = null;
    if (this.vertexBuffer) gl.deleteBuffer(this.vertexBuffer);
    if (this.indexBuffer) gl.deleteBuffer(this.indexBuffer);
    if (this.vao) gl.deleteVertexArray(this.vao);
    if (this.vaoLatLon) gl.deleteVertexArray(this.vaoLatLon);
    if (this.program) gl.deleteProgram(this.program);
    if (this.programLatLon) gl.deleteProgram(this.programLatLon);
  }
}
