#!/usr/bin/env python3
"""
Extract SFBOFS water level from downloaded regulargrid NetCDF files for the
dev-only hindcast override (`?ofsrun=YYYYMMDDtHH`, see src/ofs/devRun.ts).

THREDDS purges gridded OFS output after a short window, but NOAA's S3
archive keeps it. Download a run's files from
  https://noaa-nos-ofs-pds.s3.amazonaws.com/sfbofs/netcdf/YYYY/MM/DD/
into dev-data/sfbofs/YYYYMMDD-tHHz/ (gitignored), then run this to write
small little-endian float32 grids the dev server can serve:

  extracted/Latitude.f32, extracted/Longitude.f32      (329×553, once)
  extracted/zetatomllw.f000.f32 … , extracted/zeta.f000.f32 …
  extracted/manifest.json  { run, hours: {"f000": validIsoUtc, …} }

Fill values (-99999) are written as NaN.

Usage:
    .venv/bin/pip install h5py numpy
    .venv/bin/python scripts/extract-ofs-hindcast.py dev-data/sfbofs/20261124-t15z
"""
from __future__ import annotations

import datetime as dt
import glob
import json
import os
import re
import sys

import h5py
import numpy as np

EPOCH = dt.datetime(2013, 1, 1, tzinfo=dt.timezone.utc)  # "seconds since 2013-01-01"


def main() -> None:
    src = sys.argv[1]
    out = os.path.join(src, "extracted")
    os.makedirs(out, exist_ok=True)
    files = sorted(glob.glob(os.path.join(src, "*.regulargrid.*.nc")))
    if not files:
        sys.exit(f"no regulargrid files in {src}")
    run = re.search(r"\.t(\d\d)z\.(\d{8})\.", os.path.basename(files[0]))
    hours: dict[str, str] = {}
    for i, path in enumerate(files):
        tag = path.rsplit(".", 2)[-2]  # f000 / n003
        with h5py.File(path, "r") as f:
            if i == 0:
                for name in ("Latitude", "Longitude"):
                    f[name][...].astype("<f4").tofile(os.path.join(out, f"{name}.f32"))
            for name in ("zetatomllw", "zeta"):
                a = f[name][0].astype("<f4")
                a[a < -9000] = np.nan
                a.tofile(os.path.join(out, f"{name}.{tag}.f32"))
            t = EPOCH + dt.timedelta(seconds=float(f["time"][0]))
            hours[tag] = t.strftime("%Y-%m-%dT%H:%MZ")
    manifest = {"run": f"{run.group(2)}t{run.group(1)}", "ny": 329, "nx": 553, "hours": hours}
    with open(os.path.join(out, "manifest.json"), "w") as fh:
        json.dump(manifest, fh, indent=1)
    print(f"extracted {len(hours)} hours to {out}")


if __name__ == "__main__":
    main()
