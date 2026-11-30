"""Generate the Python-written parity fixtures for tests/slp-python-parity.test.ts.

Writes these small synthetic files next to this script, plus
`python_parity.json`, which records what Python sleap-io reads from each file
(so the tests compare against Python's own reading, not hand-typed values):

- `py_legacy_hidden.slp`: the 2.x layout (format < 3.0), as SLEAP and
  sleap-io < 0.10 write it, with what the legacy point cleanup acts on: user
  and predicted points that are hidden but keep stale coordinates, visible
  points without coordinates, hidden points without coordinates and plain
  visible points.
- `py_point_states.slp`: format 3.0 with every point state (visible,
  occluded, absent and unlabeled) in user and predicted instances, and a
  verified point.
- `py_preview.slp`: a 2.x file with a `/preview` group holding one JPEG
  preview frame of a synthetic image.
- `py_category_metadata.slp` and `py_category_metadata.v3.slp`: categories
  that carry metadata, on user and predicted instances, plus a category no
  detection uses, in the 2.x layout (format 2.7+) and in format 3.0.
- `py_category_metadata.analysis.h5`: the same labels in an analysis HDF5
  file, whose `category_metadata` dataset holds the metadata.

The committed fixtures were written with Python sleap-io 0.10.0a0 from the
`release/0.10` branch, commit 610d8f0b1c8e707ab4d5acfd9848dd5bb8b7a247 (not on
PyPI). Regenerate with:

    uv run --no-project --with \
        "sleap-io @ git+https://github.com/talmolab/sleap-io@610d8f0b1c8e707ab4d5acfd9848dd5bb8b7a247" \
        python tests/data/slp/gen_python_parity_fixtures.py

The script asks for each layout explicitly and stops if a file on disk is not
in the layout it asked for, or if the stored point rows are not the ones the
fixture is meant to hold.
"""

from __future__ import annotations

import hashlib
import importlib.metadata as md
import json
import math
from pathlib import Path

import h5py
import numpy as np
import sleap_io as sio
from sleap_io.model.category import Category
from sleap_io.model.preview import PreviewFrame

HERE = Path(__file__).parent
SIDECAR = HERE / "python_parity.json"
SLEAP_IO_COMMIT = "610d8f0b1c8e707ab4d5acfd9848dd5bb8b7a247"
NAN = np.nan


def num(value) -> float | None:
    """A float for JSON, with NaN as `null`."""
    value = float(value)
    return None if math.isnan(value) else value


def save_as(labels: sio.Labels, path: Path, layout: str, **kwargs) -> float:
    """Save `labels` in the "v2" or "v3" layout and verify the result."""
    sio.save_slp(labels, str(path), slp_version=layout, **kwargs)
    with h5py.File(path, "r") as f:
        format_id = float(f["metadata"].attrs["format_id"])
        points_is_group = isinstance(f["points"], h5py.Group)
    if layout == "v3":
        assert format_id >= 3.0 and points_is_group, (format_id, points_is_group)
    else:
        assert format_id < 3.0 and not points_is_group, (format_id, points_is_group)
    print(f"{path.name}: format_id {format_id:g}")
    return format_id


def skeleton() -> sio.Skeleton:
    return sio.Skeleton(
        nodes=["a", "b", "c", "d"], edges=[("a", "b"), ("b", "c"), ("c", "d")]
    )


def make(cls, rows, **kwargs):
    """An instance of `cls` from `(x, y, visible, verified, labeled)` rows."""
    a = np.array(rows, dtype=float)
    return cls.from_numpy(
        a[:, :2],
        visible=a[:, 2].astype(bool),
        verified=a[:, 3].astype(bool),
        labeled=a[:, 4].astype(bool),
        **kwargs,
    )


def describe_instance(inst) -> dict:
    """What a test compares for one instance, as Python reads it."""
    pts = inst.points
    out = {
        "type": "predicted" if isinstance(inst, sio.PredictedInstance) else "user",
        "xy": [[num(x), num(y)] for x, y in pts["xy"]],
        "visible": [bool(v) for v in pts["visible"]],
        "labeled": [bool(v) for v in pts["labeled"]],
        "verified": [bool(v) for v in pts["verified"]],
        "states": [int(s) for s in inst.point_states],
        "track": inst.track.name if inst.track is not None else None,
        "category": inst.category.name if inst.category is not None else None,
        "category_score": num(inst.category_score)
        if inst.category_score is not None
        else None,
    }
    if isinstance(inst, sio.PredictedInstance):
        out["score"] = num(inst.score)
        out["point_scores"] = [num(s) for s in pts["score"]]
    return out


def describe_frames(labels: sio.Labels) -> list[dict]:
    return [
        {
            "video": labels.videos.index(lf.video),
            "frame_idx": int(lf.frame_idx),
            "instances": [describe_instance(inst) for inst in lf.instances],
        }
        for lf in labels.labeled_frames
    ]


def describe_categories(labels: sio.Labels) -> list[dict]:
    return [{"name": c.name, "metadata": dict(c.metadata)} for c in labels.categories]


def stored_points(path: Path, table: str) -> list[list[float | None]]:
    """The raw `(x, y, visible, complete)` rows of a 2.x point table."""
    with h5py.File(path, "r") as f:
        data = f[table][()]
    return [
        [num(r["x"]), num(r["y"]), int(r["visible"]), int(r["complete"])] for r in data
    ]


# ---------------------------------------------------------------------------
# A 2.x file with stale hidden coordinates and visible points without them.
# ---------------------------------------------------------------------------


def legacy_hidden(sidecar: dict) -> None:
    path = HERE / "py_legacy_hidden.slp"
    sk = skeleton()
    video = sio.Video(filename="legacy.mp4", open_backend=False)
    track = sio.Track(name="t0")
    # Columns: x, y, visible, verified, labeled. Point order a, b, c, d:
    # a visible with coordinates, b hidden with stale coordinates, c "visible"
    # with no coordinates, d hidden with no coordinates.
    user = make(
        sio.Instance,
        [
            [10, 20, 1, 1, 1],
            [30, 40, 0, 0, 1],
            [NAN, NAN, 1, 0, 1],
            [NAN, NAN, 0, 0, 1],
        ],
        skeleton=sk,
        track=track,
    )
    pred = make(
        sio.PredictedInstance,
        [
            [11, 21, 1, 0, 1],
            [31, 41, 0, 0, 1],
            [NAN, NAN, 1, 0, 1],
            [51, 61, 1, 0, 1],
        ],
        skeleton=sk,
        point_scores=np.array([0.9, 0.8, 0.7, 0.6]),
        score=0.75,
        track=track,
    )
    # A second user instance whose only stale point is its last node.
    user2 = make(
        sio.Instance,
        [
            [12, 22, 1, 0, 1],
            [32, 42, 1, 0, 1],
            [52, 62, 1, 0, 1],
            [72, 82, 0, 0, 1],
        ],
        skeleton=sk,
    )
    labels = sio.Labels(
        labeled_frames=[
            sio.LabeledFrame(video=video, frame_idx=0, instances=[user, pred]),
            sio.LabeledFrame(video=video, frame_idx=3, instances=[user2]),
        ],
        videos=[video],
        skeletons=[sk],
        tracks=[track],
    )
    format_id = save_as(labels, path, "v2")

    # The rows on disk are what the fixture is meant to hold: the 2.x layout
    # keeps the stale coordinates of hidden points and the visible flag of
    # points without coordinates.
    want_points = [
        [10.0, 20.0, 1, 1],
        [30.0, 40.0, 0, 0],
        [None, None, 1, 0],
        [None, None, 0, 0],
        [12.0, 22.0, 1, 0],
        [32.0, 42.0, 1, 0],
        [52.0, 62.0, 1, 0],
        [72.0, 82.0, 0, 0],
    ]
    want_pred = [
        [11.0, 21.0, 1, 0],
        [31.0, 41.0, 0, 0],
        [None, None, 1, 0],
        [51.0, 61.0, 1, 0],
    ]
    assert stored_points(path, "points") == want_points, stored_points(path, "points")
    assert stored_points(path, "pred_points") == want_pred, stored_points(
        path, "pred_points"
    )

    reads = {
        "default": sio.load_slp(str(path), open_videos=False),
        "lazy": sio.load_slp(str(path), open_videos=False, lazy=True),
        "raw": sio.load_slp(str(path), open_videos=False, clean_legacy_points=False),
        "unlabeled": sio.load_slp(
            str(path), open_videos=False, legacy_hidden="unlabeled"
        ),
    }
    sidecar[path.name] = {
        "format_id": format_id,
        "stored_points": want_points,
        "stored_pred_points": want_pred,
        "reads": {k: describe_frames(v) for k, v in reads.items()},
    }


# ---------------------------------------------------------------------------
# A format 3.0 file with every point state.
# ---------------------------------------------------------------------------


def point_states(sidecar: dict) -> None:
    path = HERE / "py_point_states.slp"
    sk = skeleton()
    video = sio.Video(filename="states.mp4", open_backend=False)
    # a visible (verified), b occluded (hidden with an estimate), c absent
    # (hidden, no location), d unlabeled.
    user = make(
        sio.Instance,
        [
            [10, 20, 1, 1, 1],
            [30, 40, 0, 0, 1],
            [NAN, NAN, 0, 0, 1],
            [NAN, NAN, 0, 0, 0],
        ],
        skeleton=sk,
    )
    pred = make(
        sio.PredictedInstance,
        [
            [NAN, NAN, 0, 0, 0],
            [11, 21, 1, 0, 1],
            [31, 41, 0, 0, 1],
            [NAN, NAN, 0, 0, 1],
        ],
        skeleton=sk,
        point_scores=np.array([0.1, 0.9, 0.4, 0.2]),
        score=0.5,
    )
    labels = sio.Labels(
        labeled_frames=[
            sio.LabeledFrame(video=video, frame_idx=1, instances=[user, pred])
        ],
        videos=[video],
        skeletons=[sk],
    )
    states = [int(s) for s in user.point_states] + [int(s) for s in pred.point_states]
    # UNLABELED=0, OCCLUDED=1, VISIBLE=2, ABSENT=3: each state in each kind.
    assert states == [2, 1, 3, 0, 0, 2, 1, 3], states
    format_id = save_as(labels, path, "v3")
    reads = {
        "default": sio.load_slp(str(path), open_videos=False),
        "lazy": sio.load_slp(str(path), open_videos=False, lazy=True),
        "raw": sio.load_slp(str(path), open_videos=False, clean_legacy_points=False),
        "unlabeled": sio.load_slp(
            str(path), open_videos=False, legacy_hidden="unlabeled"
        ),
    }
    sidecar[path.name] = {
        "format_id": format_id,
        "reads": {k: describe_frames(v) for k, v in reads.items()},
    }


# ---------------------------------------------------------------------------
# A file with a /preview group.
# ---------------------------------------------------------------------------


def preview(sidecar: dict) -> None:
    path = HERE / "py_preview.slp"
    sk = skeleton()
    video = sio.Video(filename="preview.mp4", open_backend=False)
    h, w = 48, 64
    yy, xx = np.mgrid[0:h, 0:w]
    image = np.stack(
        [
            (xx * 255 // (w - 1)).astype(np.uint8),
            (yy * 255 // (h - 1)).astype(np.uint8),
            np.full((h, w), 96, dtype=np.uint8),
        ],
        axis=-1,
    )
    frame = PreviewFrame.from_image(video, 2, image, max_size=32, quality=80)
    inst = make(
        sio.Instance,
        [[5, 6, 1, 0, 1], [7, 8, 1, 0, 1], [9, 10, 1, 0, 1], [11, 12, 1, 0, 1]],
        skeleton=sk,
    )
    labels = sio.Labels(
        labeled_frames=[sio.LabeledFrame(video=video, frame_idx=2, instances=[inst])],
        videos=[video],
        skeletons=[sk],
    )
    labels.preview_frames = [frame]
    format_id = save_as(labels, path, "v2", preview="auto")
    with h5py.File(path, "r") as f:
        assert "preview" in f, "no /preview group was written"
    read = sio.load_slp(str(path), open_videos=False)
    assert len(read.preview_frames) == 1, read.preview_frames
    pf = read.preview_frames[0]
    sidecar[path.name] = {
        "format_id": format_id,
        "preview_frames": [
            {
                "video": read.videos.index(pf.video),
                "frame_idx": int(pf.frame_idx),
                "orig_width": int(pf.orig_width),
                "orig_height": int(pf.orig_height),
                "width": int(pf.width),
                "height": int(pf.height),
                "data_length": len(pf.data),
                "data_sha256": hashlib.sha256(bytes(pf.data)).hexdigest(),
                "image_shape": list(pf.to_image().shape),
            }
        ],
        "reads": {"default": describe_frames(read)},
    }


# ---------------------------------------------------------------------------
# Categories with metadata.
# ---------------------------------------------------------------------------


def category_labels() -> sio.Labels:
    sk = skeleton()
    video = sio.Video(filename="categories.mp4", open_backend=False)
    female = Category(name="female", metadata={"color": "#e6194b", "group": "x"})
    male = Category(name="male", metadata={"color": "#3cb44b"})
    plain = Category(name="plain")
    unused = Category(name="unused", metadata={"note": "kept in the catalog"})
    inst_a = make(
        sio.Instance,
        [[1, 2, 1, 0, 1], [3, 4, 1, 0, 1], [5, 6, 1, 0, 1], [7, 8, 1, 0, 1]],
        skeleton=sk,
        category=female,
        category_score=0.875,
    )
    inst_b = make(
        sio.Instance,
        [[11, 12, 1, 0, 1], [13, 14, 1, 0, 1], [15, 16, 1, 0, 1], [17, 18, 1, 0, 1]],
        skeleton=sk,
        category=plain,
    )
    pred = make(
        sio.PredictedInstance,
        [[21, 22, 1, 0, 1], [23, 24, 1, 0, 1], [25, 26, 1, 0, 1], [27, 28, 1, 0, 1]],
        skeleton=sk,
        point_scores=np.array([0.9, 0.8, 0.7, 0.6]),
        score=0.5,
        category=male,
        category_score=0.25,
    )
    labels = sio.Labels(
        labeled_frames=[
            sio.LabeledFrame(video=video, frame_idx=0, instances=[inst_a, pred]),
            sio.LabeledFrame(video=video, frame_idx=1, instances=[inst_b]),
        ],
        videos=[video],
        skeletons=[sk],
    )
    labels.categories = [female, male, plain, unused]
    return labels


def category_metadata(sidecar: dict) -> None:
    for name, layout in [
        ("py_category_metadata.slp", "v2"),
        ("py_category_metadata.v3.slp", "v3"),
    ]:
        path = HERE / name
        format_id = save_as(category_labels(), path, layout)
        with h5py.File(path, "r") as f:
            assert "categories/meta_owner" in f, "no category metadata was written"
        read = sio.load_slp(str(path), open_videos=False)
        sidecar[name] = {
            "format_id": format_id,
            "categories": describe_categories(read),
            "reads": {"default": describe_frames(read)},
        }

    path = HERE / "py_category_metadata.analysis.h5"
    sio.save_analysis_h5(category_labels(), str(path))
    with h5py.File(path, "r") as f:
        assert "category_metadata" in f, "no category_metadata was written"
        stored = [
            v.decode() if isinstance(v, bytes) else str(v)
            for v in f["category_metadata"][()]
        ]
    read = sio.load_analysis_h5(str(path))
    sidecar[path.name] = {
        "category_metadata": stored,
        "categories": describe_categories(read),
    }
    print(f"{path.name}: written")


def installed_commit() -> str | None:
    """The git commit sleap-io was installed from, or `None`."""
    try:
        direct = json.loads(
            md.distribution("sleap-io").read_text("direct_url.json") or "{}"
        )
    except (md.PackageNotFoundError, json.JSONDecodeError):
        return None
    return direct.get("vcs_info", {}).get("commit_id")


def main() -> None:
    # Check the sleap-io commit before writing anything, so a run with another
    # sleap-io leaves the committed fixtures as they are.
    version = sio.__version__
    commit = installed_commit()
    if commit != SLEAP_IO_COMMIT:
        raise SystemExit(
            f"sleap-io must be installed from commit {SLEAP_IO_COMMIT}, got "
            f"{commit!r} (sleap-io {version}). See this script's docstring."
        )
    sidecar: dict = {}
    legacy_hidden(sidecar)
    point_states(sidecar)
    preview(sidecar)
    category_metadata(sidecar)
    out = {
        "_generator": "tests/data/slp/gen_python_parity_fixtures.py",
        "_sleap_io": {"version": version, "commit": commit},
        **sidecar,
    }
    SIDECAR.write_text(json.dumps(out, indent=2, sort_keys=True) + "\n")
    print(f"{SIDECAR.name}: written")


if __name__ == "__main__":
    main()
