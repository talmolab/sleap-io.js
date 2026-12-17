"""Generate the LZF fixtures for tests/slp-lzf.test.ts.

Writes these synthetic files next to this script:

- `format3_lzf.slp`: SLP format 3.0 saved with `compression="lzf"` (shuffle +
  LZF, HDF5 filter 32000, which ships with h5py but not with HDF5). User and
  predicted instances, tracks, categories, instance metadata (a float and a
  string key; strings are variable-length, so LZF needs a bigger buffer than
  the filter's stored size) and user
  instances made from a prediction. `/pred_points/score` is then rewritten
  with 16-row chunks so it spans several chunks: its first chunks compress,
  its later ones hold random bits, which LZF stores uncompressed (the chunk's
  filter mask skips LZF).
- `format3_lzf.none.slp`: the same labels saved without compression. Every
  reader must give the same result for both files.
- `format3_lzf.patches.json`: byte patches the tests apply to
  `format3_lzf.slp` to make two broken copies (cheaper than committing them):
  `missingFilter` turns the id of every LZF pipeline entry into 32001 (Blosc),
  a filter nothing registers here; `corruptChunk` overwrites one compressed
  chunk of `/pred_points/score` so LZF fails to decode it. Each patch is
  `[offset, length, byte]` (fill `length` bytes at `offset` with `byte`).
  Both are checked with h5py here.

Written with Python sleap-io 0.10.0a3 and h5py 3.15.1:

    python tests/data/slp/gen_lzf_fixture.py
"""

from __future__ import annotations

import json
import tempfile
from pathlib import Path

import h5py
import numpy as np
import sleap_io as sio

HERE = Path(__file__).parent
N_FRAMES = 24
SCORE_CHUNK_ROWS = 16


def random_doubles(rng: np.random.Generator, n: int) -> np.ndarray:
    """Finite doubles with random bits, which LZF cannot compress."""
    out = rng.integers(0, 2**63, size=n, dtype=np.uint64).view(np.float64)
    return np.where(np.isfinite(out), out, 1.0)


def make_labels() -> sio.Labels:
    rng = np.random.default_rng(7)
    skeleton = sio.Skeleton(
        nodes=["head", "body", "tail"], edges=[("head", "body"), ("body", "tail")]
    )
    video = sio.Video(filename="lzf.mp4", open_backend=False)
    tracks = [sio.Track(name="a"), sio.Track(name="b")]
    cats = [sio.Category(name="fly"), sio.Category(name="bee")]
    frames = []
    for i in range(N_FRAMES):
        base = np.array([[10, 20], [30, 40], [50, 60]], dtype=float) + i
        pred = sio.PredictedInstance.from_numpy(
            base + rng.uniform(-5, 5, size=(3, 2)),
            skeleton=skeleton,
            point_scores=(
                np.full(3, 0.5) if i < N_FRAMES // 2 else random_doubles(rng, 3)
            ),
            score=float(rng.uniform(0, 1)),
            track=tracks[i % 2],
            tracking_score=0.5,
            category=cats[i % 2],
            category_score=0.25 * (i % 4),
        )
        # A string key: a variable-length string column, LZF compressed too.
        pred.metadata.update({"quality": float(i) / 4, "model": f"model_{i % 3}"})
        instances = [pred]
        if i % 3 == 0:
            user = sio.Instance.from_numpy(base, skeleton=skeleton, track=tracks[0])
            if i % 6 == 0:
                user.from_predicted = pred
            instances.insert(0, user)
        frames.append(sio.LabeledFrame(video=video, frame_idx=i, instances=instances))
    return sio.Labels(
        labeled_frames=frames, videos=[video], skeletons=[skeleton], tracks=tracks
    )


def chunks_of(ds: h5py.Dataset) -> list[tuple[int, int, int]]:
    """(byte offset, size, filter mask) of each chunk of `ds`."""
    out = []
    for i in range(ds.id.get_num_chunks()):
        info = ds.id.get_chunk_info(i)
        out.append((info.byte_offset, info.size, info.filter_mask))
    return out


def fails_to_read(data: bytes, path: str) -> bool:
    with tempfile.TemporaryDirectory() as tmp:
        p = Path(tmp) / "f.h5"
        p.write_bytes(data)
        with h5py.File(p, "r") as f:
            try:
                f[path][:]
            except OSError:
                return True
    return False


def main() -> None:
    labels = make_labels()
    lzf = HERE / "format3_lzf.slp"
    none = HERE / "format3_lzf.none.slp"
    sio.save_slp(labels, str(lzf), compression="lzf", slp_version="v3")
    sio.save_slp(labels, str(none), slp_version="v3")

    with h5py.File(lzf, "r+") as f:
        assert float(f["metadata"].attrs["format_id"]) >= 3.0
        scores = f["pred_points/score"][:]
        del f["pred_points/score"]
        f["pred_points"].create_dataset(
            "score",
            data=scores,
            chunks=(SCORE_CHUNK_ROWS,),
            compression="lzf",
            shuffle=True,
        )
    with h5py.File(lzf, "r") as f:
        assert f["instances/metadata/model/values"].dtype.kind == "O"
        for path in (
            "pred_points/x",
            "pred_points/score",
            "frames/frame_idx",
            "instances/metadata/model/values",
        ):
            p = f[path].id.get_create_plist()
            ids = [p.get_filter(i)[0] for i in range(p.get_nfilters())]
            assert ids == [2, 32000], (path, ids)
        chunks = chunks_of(f["pred_points/score"])
        # LZF stores incompressible chunks raw (filter mask bit 1 set).
        raw = [c for c in chunks if c[2] & 0b10]
        packed = [c for c in chunks if not c[2] & 0b10]
        assert len(chunks) > 1 and raw and packed, chunks

    data = lzf.read_bytes()
    # LZF's id 32000 is `00 7d` (little-endian) shortly before the name "lzf"
    # in each version-1 filter pipeline message.
    missing = []
    start = 0
    while (at := data.find(b"lzf\x00", start)) >= 0:
        head = data.rfind(b"\x00\x7d", max(0, at - 8), at)
        if head >= 0:
            missing.append(head)
        start = at + 4
    assert missing
    patched = bytearray(data)
    for head in missing:
        patched[head] = 0x01
    assert fails_to_read(bytes(patched), "pred_points/x")

    off, size, _ = packed[0]
    patched = bytearray(data)
    patched[off : off + size] = b"\xff" * size
    assert fails_to_read(bytes(patched), "pred_points/score")

    patches = {
        "missingFilter": [[head, 1, 1] for head in missing],
        "corruptChunk": [[off, size, 255]],
    }
    (HERE / "format3_lzf.patches.json").write_text(json.dumps(patches) + "\n")
    for path in (lzf, none):
        print(f"{path.name}: {path.stat().st_size} bytes")


if __name__ == "__main__":
    main()
