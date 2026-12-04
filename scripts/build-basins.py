#!/usr/bin/env python3
"""
Build the SF Bay "basins" file: low ground the bay cannot reach directly.

For every DEM cell we compute the lowest water level at which the open bay
can flow to it: the minimax ground height along any path from the bay
(morphological reconstruction by erosion, seeded from the shoreline water
polygon). Where that spill height is above the cell's own ground, the cell
sits in a basin cut off by a levee, dike or berm — Oakland airport, Alviso,
Foster City. Those basins are written as polygons carrying their spill
height (m NAVD88).

At runtime (src/bathymetry/basins.ts) a land cell counts as reachable only
when the forecast water level is above its basin's spill height; cells in
no basin are reachable whenever the water is above the ground.

Source: NCEI CUDEM 1/9 arc-second tiles (same bucket and tile list as
build-shoreline.py), read at an overview level to keep memory bounded.
Seeds: public/shoreline/sfbay-water.geojson (bay water below ~MLLW).

Usage:
    python3 -m venv .venv && .venv/bin/pip install rasterio shapely numpy scikit-image
    .venv/bin/python scripts/build-basins.py [--level 1] [--bbox W S E N]

--level L  CUDEM overview to read (0 = 3 m, 1 = 6 m, 2 = 12 m). Default 1.
--bbox     restrict to a lon/lat box (smoke test).
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time

import numpy as np
import rasterio
from rasterio import features
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from rasterio.windows import from_bounds
from shapely.geometry import mapping, shape
from skimage.morphology import reconstruction

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BUCKET = "https://noaa-nos-coastal-lidar-pds.s3.amazonaws.com/dem/NCEI_ninth_Topobathy_2014_8483/CA"

# Bay part of the SFBOFS domain that has 1/9" tiles. West of -122.60 is open
# coast and Marin hills, outside the area this layer is about.
DOMAIN = (-122.60, 37.41, -121.75, 38.23)  # W S E N

BASE_DEG = 0.25 / 8100
# Ground above this is a wall for any plausible water level (~20 ft MLLW).
CAP_M = 6.0
# A cell is "in a basin" when its spill height is this far above its ground.
MIN_DEPTH_M = 0.05
# Keep only basins whose lowest ground could plausibly flood (14 ft MLLW
# ≈ 4.3 m NAVD88 at most stations).
MAX_FLOOR_M = 4.5
# Spill heights are stored in steps of this size (m), rounded down.
SPILL_STEP_M = 0.05

with open(os.path.join(HERE, "cudem-tiles.json")) as _f:
    TILES = [(t["n"], t["w"], t["ver"]) for t in json.load(_f)]


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", file=sys.stderr, flush=True)


def tile_bounds(n: str, w: str) -> tuple[float, float, float, float]:
    lat_n = float(n[1:].replace("x", "."))
    lon_w = -float(w[1:].replace("x", "."))
    return (lon_w, lat_n - 0.25, lon_w + 0.25, lat_n)


def build_ground(bbox, res):
    """Mosaic CUDEM ground (m NAVD88) onto a regular grid; NaN where no tile."""
    W, S, E, N = bbox
    nx = int(round((E - W) / res))
    ny = int(round((N - S) / res))
    transform = from_origin(W, N, res, res)
    ground = np.full((ny, nx), np.nan, dtype=np.float32)
    for n, w, ver in TILES:
        tw, ts, te, tn = tile_bounds(n, w)
        cw, cs, ce, cn = max(W, tw), max(S, ts), min(E, te), min(N, tn)
        if cw >= ce or cs >= cn:
            continue
        # Output pixel range covered by this tile's nominal square.
        c0 = int(round((cw - W) / res)); c1 = int(round((ce - W) / res))
        r0 = int(round((N - cn) / res)); r1 = int(round((N - cs) / res))
        if c1 <= c0 or r1 <= r0:
            continue
        url = f"/vsicurl/{BUCKET}/ncei19_{n}_{w}_{ver}.tif"
        log(f"reading {n}_{w} -> {c1 - c0}x{r1 - r0}")
        with rasterio.open(url) as ds:
            win = from_bounds(W + c0 * res, N - r1 * res, W + c1 * res, N - r0 * res, ds.transform)
            data = ds.read(1, window=win, out_shape=(r1 - r0, c1 - c0),
                           resampling=Resampling.max, boundless=True, fill_value=-9999)
        data = data.astype(np.float32)
        data[data <= -9000] = np.nan
        dst = ground[r0:r1, c0:c1]
        np.copyto(dst, data, where=~np.isnan(data))
    return ground, transform


def seeds_from_water(path, shape_, transform):
    with open(path) as f:
        fc = json.load(f)
    geoms = [feat["geometry"] for feat in fc["features"]]
    return features.rasterize(geoms, out_shape=shape_, transform=transform, fill=0, default_value=1, dtype=np.uint8).astype(bool)


def compute_spill(ground, seeds):
    """Minimax path height from the seed cells (reconstruction by erosion)."""
    mask = np.where(np.isnan(ground), CAP_M, np.minimum(ground, CAP_M)).astype(np.float32)
    seed_img = np.where(seeds, mask, CAP_M).astype(np.float32)
    return reconstruction(seed_img, mask, method="erosion").astype(np.float32), mask


def basin_polygons(ground, spill, mask, transform, min_px, simplify_deg):
    """
    Polygons of constant spill height. Within one filled depression the
    spill (fill) surface is flat, so grouping connected cells by their spill,
    quantized to SPILL_STEP_M, gives one exact value per polygon even where
    depressions with different spill heights touch. Cells whose own ground is
    above MAX_FLOOR_M can never flood and are left out (holes in a basin).
    """
    in_basin = ((spill - mask) > MIN_DEPTH_M) & ~np.isnan(ground) & (mask < MAX_FLOOR_M)
    # Round DOWN: a slightly low spill floods a little early rather than late.
    levels = np.floor(spill / SPILL_STEP_M).astype(np.int32)
    levels[~in_basin] = 0
    log(f"{int(in_basin.sum())} basin cells")

    out = []
    for geom, value in features.shapes(levels, mask=in_basin, transform=transform, connectivity=8):
        poly = shape(geom)
        # Area in cells (degrees² → cells); drop small pits.
        if poly.area / (transform.a * -transform.e) < min_px:
            continue
        # Simplify, then grow one cell: polygon edges sit on the coarse grid
        # and simplification can pull them inward, which would leave the
        # low 3 m cells at a levee's inner toe outside the basin (and drawn
        # as reachable). Growing outward only reaches onto the levee crest.
        poly = poly.simplify(simplify_deg * 0.5, preserve_topology=True).buffer(simplify_deg, join_style=2).simplify(simplify_deg * 0.25)
        if poly.is_empty:
            continue
        out.append({
            "type": "Feature",
            "properties": {"spill": round(int(value) * SPILL_STEP_M, 2)},
            "geometry": mapping(poly),
        })
    log(f"kept {len(out)} basin polygons (>= {min_px} cells)")
    return out


def round_coords(obj, nd=5):
    if isinstance(obj, (list, tuple)):
        if obj and isinstance(obj[0], (int, float)):
            return [round(obj[0], nd), round(obj[1], nd)]
        return [round_coords(o, nd) for o in obj]
    return obj


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--level", type=int, default=1)
    ap.add_argument("--bbox", type=float, nargs=4, default=None)
    ap.add_argument("--min-px", type=int, default=None, help="smallest basin polygon kept, in cells (default ≈ 2000 m²)")
    ap.add_argument("--out", default=os.path.join(ROOT, "public", "inundation", "sfbay-basins.geojson"))
    args = ap.parse_args()

    bbox = tuple(args.bbox) if args.bbox else DOMAIN
    res = BASE_DEG * (2 ** args.level)
    cell_m = res * 111_000 * math.cos(math.radians(37.8))
    min_px = args.min_px or max(4, int(2000 / cell_m ** 2))
    log(f"bbox {bbox}, level {args.level} (~{cell_m:.1f} m), min basin {min_px} px")

    ground, transform = build_ground(bbox, res)
    log(f"grid {ground.shape[1]}x{ground.shape[0]}, {np.isnan(ground).mean() * 100:.1f}% no data")
    seeds = seeds_from_water(os.path.join(ROOT, "public", "shoreline", "sfbay-water.geojson"), ground.shape, transform)
    log(f"{seeds.mean() * 100:.1f}% seed (bay water)")
    spill, mask = compute_spill(ground, seeds)
    log("spill computed")
    feats = basin_polygons(ground, spill, mask, transform, min_px, simplify_deg=res)
    for f in feats:
        f["geometry"]["coordinates"] = round_coords(f["geometry"]["coordinates"])
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with open(args.out, "w") as f:
        json.dump({"type": "FeatureCollection", "level": args.level, "features": feats}, f, separators=(",", ":"))
    log(f"wrote {len(feats)} polygons to {args.out} ({os.path.getsize(args.out) / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
