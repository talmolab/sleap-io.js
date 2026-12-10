"""Generate the Python-written `/skeletons_json` fixtures for tests/slp-skeletons-json.test.ts.

Writes these small synthetic files next to this script, plus
`py_skeletons_json.json`, which records what Python sleap-io reads from each
file and the canonical JSON it encodes for those skeletons (so the tests compare
against Python's own reading and bytes, not hand-typed values):

- `py_skeletons_json.slp`: format 3.0 with skeletons in the `/skeletons_json`
  dataset: awkward node names ("1e3", "no", "null", non-ASCII, quotes, tabs,
  padding, the empty name), two skeletons with the same name, an unnamed
  skeleton, a skeleton with no nodes, a symmetry given larger index first, and
  an instance of the second skeleton with the duplicate name.
- `py_skeletons_json_padded.slp`: the same file with the dataset rewritten 16
  bytes larger, so its value ends in NUL bytes, as an in-place save by
  sleap-io.js leaves it.

The committed fixtures were written with Python sleap-io from the
`feature/skeletons-json` branch, commit
9f4cb78269f7c512c69f07eb379a3237a6d4f3ab (not on PyPI). Regenerate with:

    uv run --no-project --with \
        "sleap-io @ git+https://github.com/talmolab/sleap-io@9f4cb78269f7c512c69f07eb379a3237a6d4f3ab" \
        python tests/data/slp/gen_skeletons_json_fixture.py
"""

from __future__ import annotations

import importlib.metadata as md
import json
import shutil
from pathlib import Path

import h5py
import numpy as np
import sleap_io as sio
from sleap_io.io.skeleton import encode_skeletons_json

HERE = Path(__file__).parent
SIDECAR = HERE / "py_skeletons_json.json"
SLEAP_IO_COMMIT = "9f4cb78269f7c512c69f07eb379a3237a6d4f3ab"

AWKWARD = [
    "1e3",
    "no",
    "null",
    "true",
    "0",
    "ünïcødé",
    "头",
    'quote "q"',
    "tab\there",
    " padded ",
    "",
]


def installed_commit() -> str | None:
    """The git commit sleap-io was installed from, or `None`."""
    try:
        direct = json.loads(
            md.distribution("sleap-io").read_text("direct_url.json") or "{}"
        )
    except (md.PackageNotFoundError, json.JSONDecodeError):
        return None
    return direct.get("vcs_info", {}).get("commit_id")


def make_labels() -> sio.Labels:
    fly = sio.Skeleton(
        nodes=AWKWARD,
        edges=[(AWKWARD[i], AWKWARD[i + 1]) for i in range(len(AWKWARD) - 1)],
        symmetries=[(AWKWARD[5], AWKWARD[4]), (AWKWARD[6], AWKWARD[7])],
        name="fly",
    )
    dup_a = sio.Skeleton(nodes=["a", "b"], edges=[("a", "b")], name="dup")
    dup_b = sio.Skeleton(
        nodes=["c", "d", "e"],
        edges=[("e", "c"), ("c", "d")],
        symmetries=[("d", "e")],
        name="dup",
    )
    unnamed = sio.Skeleton(nodes=["x"])
    empty = sio.Skeleton(nodes=[], name="empty")
    video = sio.Video(filename="vid.mp4", open_backend=False)
    inst = sio.Instance.from_numpy(
        np.array([[1.0, 2.0], [3.0, 4.0], [5.0, 6.0]]), skeleton=dup_b
    )
    frame = sio.LabeledFrame(video=video, frame_idx=0, instances=[inst])
    return sio.Labels(
        labeled_frames=[frame],
        videos=[video],
        skeletons=[fly, dup_a, dup_b, unnamed, empty],
    )


def describe(skeletons: list[sio.Skeleton]) -> list[dict]:
    """Python's reading of skeletons, in the shape the JS test compares."""
    out = []
    for s in skeletons:
        inds = {node: i for i, node in enumerate(s.nodes)}
        out.append(
            {
                "name": s.name,
                "nodes": [n.name for n in s.nodes],
                "edges": [[inds[e.source], inds[e.destination]] for e in s.edges],
                "symmetries": [
                    sorted(inds[n] for n in sym.nodes) for sym in s.symmetries
                ],
            }
        )
    return out


def reading(path: Path) -> dict:
    """What Python reads from `path`, and what is stored there."""
    labels = sio.load_slp(str(path))
    with h5py.File(path, "r") as f:
        ds = f["skeletons_json"]
        stored = ds[()]
        size = ds.dtype.itemsize
        md_json = json.loads(f["metadata"].attrs["json"])
        required = [
            r.decode() if isinstance(r, bytes) else str(r)
            for r in np.atleast_1d(f["metadata"].attrs["required_features"])
        ]
    inst = labels.labeled_frames[0].instances[0]
    return {
        "skeletons": describe(labels.skeletons),
        "encoded": encode_skeletons_json(labels.skeletons),
        "stored": stored.decode("utf-8"),
        "dataset_size": size,
        "metadata_keys": sorted(md_json),
        "required_features": required,
        "instance_skeleton": labels.skeletons.index(inst.skeleton),
    }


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
    plain = HERE / "py_skeletons_json.slp"
    padded = HERE / "py_skeletons_json_padded.slp"
    sio.save_slp(make_labels(), str(plain), slp_version="v3")
    shutil.copyfile(plain, padded)
    with h5py.File(padded, "r+") as f:
        blob = f["skeletons_json"][()]
        del f["skeletons_json"]
        f.create_dataset(
            "skeletons_json", data=np.array(blob, dtype=f"S{len(blob) + 16}")
        )
    out = {
        "_generator": "tests/data/slp/gen_skeletons_json_fixture.py",
        "_sleap_io": {"version": version, "commit": commit},
        plain.name: reading(plain),
        padded.name: reading(padded),
    }
    # The padded file reads exactly as the plain one, and stores more bytes.
    assert out[padded.name]["skeletons"] == out[plain.name]["skeletons"]
    assert out[padded.name]["dataset_size"] == out[plain.name]["dataset_size"] + 16
    # Fresh writes store exactly the canonical text, unpadded.
    assert out[plain.name]["stored"] == out[plain.name]["encoded"]
    assert out[plain.name]["dataset_size"] == len(
        out[plain.name]["encoded"].encode("utf-8")
    )
    SIDECAR.write_text(
        json.dumps(out, indent=2, sort_keys=True, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    print(f"{SIDECAR.name}: written")


if __name__ == "__main__":
    main()
