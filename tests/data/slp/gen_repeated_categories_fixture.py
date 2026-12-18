"""Generate the fixtures whose category catalog repeats its entries.

Writes these small synthetic files next to this script, for
tests/slp-category-metadata.test.ts:

- `py_repeated_categories.slp`: the 2.x layout (format 2.7+).
- `py_repeated_categories.v3.slp`: format 3.0.

Both hold the same labels, as Python sleap-io wrote them before it stored
equal categories once: every detection that was given its category as a
string (or as a `Category` object of its own) has a catalog entry of its own.
Three frames, each with a predicted bounding box of the category `"body"`:

- frame 0: a predicted instance of `"body"` (category score 0.5) and a user
  instance of `fly` with the metadata `color: red`;
- frame 1: a predicted instance of `"body"` and a user instance of another
  `fly` object with the same metadata (category score 0.75);
- frame 2: a user instance of `fly` with the metadata `color: blue`.

So `/categories/name` holds eight entries, one per detection, where three
categories differ: `body`, `fly` (red) and `fly` (blue).

The committed fixtures were written with Python sleap-io 0.10.0a4, commit
d2ed4cb (the last one that stores an entry per `Category` object). Regenerate
with:

    uv run --no-project --with \
        "sleap-io @ git+https://github.com/talmolab/sleap-io@SLEAP_IO_COMMIT" \
        python tests/data/slp/gen_repeated_categories_fixture.py

with `SLEAP_IO_COMMIT` as below. The script stops if the catalog it wrote is
not the repeated one, which is what a later sleap-io writes.
"""

from __future__ import annotations

from pathlib import Path

import h5py
import numpy as np
import sleap_io as sio
from sleap_io.model.category import Category

HERE = Path(__file__).parent
SLEAP_IO_COMMIT = "d2ed4cb9aab38a05efe229d3ad795d6d6be1ae18"

# The catalog as stored: instances, then boxes, frame by frame.
STORED = ["body", "fly", "body", "body", "fly", "body", "fly", "body"]


def labels() -> sio.Labels:
    skeleton = sio.Skeleton(nodes=["a", "b"], edges=[("a", "b")])
    video = sio.Video(filename="repeated.mp4", open_backend=False)

    def predicted(offset: float, **kwargs) -> sio.PredictedInstance:
        return sio.PredictedInstance.from_numpy(
            np.array([[1.0, 2.0], [3.0, 4.0]]) + offset,
            skeleton=skeleton,
            point_scores=np.array([0.9, 0.8]),
            score=0.7,
            **kwargs,
        )

    def user(offset: float, **kwargs) -> sio.Instance:
        return sio.Instance.from_numpy(
            np.array([[5.0, 6.0], [7.0, 8.0]]) + offset, skeleton=skeleton, **kwargs
        )

    def box(offset: float, category_score: float) -> sio.PredictedBoundingBox:
        return sio.PredictedBoundingBox(
            x1=offset,
            y1=offset,
            x2=offset + 10.0,
            y2=offset + 20.0,
            score=0.9,
            category="body",
            category_score=category_score,
        )

    frames = [
        sio.LabeledFrame(
            video=video,
            frame_idx=0,
            instances=[
                predicted(0, category="body", category_score=0.5),
                user(0, category=Category(name="fly", metadata={"color": "red"})),
            ],
            bboxes=[box(0.0, 0.25)],
        ),
        sio.LabeledFrame(
            video=video,
            frame_idx=1,
            instances=[
                predicted(10, category="body"),
                user(
                    10,
                    category=Category(name="fly", metadata={"color": "red"}),
                    category_score=0.75,
                ),
            ],
            bboxes=[box(10.0, 0.125)],
        ),
        sio.LabeledFrame(
            video=video,
            frame_idx=2,
            instances=[
                user(20, category=Category(name="fly", metadata={"color": "blue"})),
            ],
            bboxes=[box(20.0, 0.0625)],
        ),
    ]
    return sio.Labels(labeled_frames=frames, videos=[video], skeletons=[skeleton])


def main() -> None:
    print(f"sleap-io {sio.__version__}")
    for name, layout in [
        ("py_repeated_categories.slp", "v2"),
        ("py_repeated_categories.v3.slp", "v3"),
    ]:
        path = HERE / name
        sio.save_slp(labels(), str(path), slp_version=layout)
        with h5py.File(path, "r") as f:
            format_id = float(f["metadata"].attrs["format_id"])
            assert (format_id >= 3.0) == (layout == "v3"), format_id
            stored = [n.decode() for n in f["categories/name"][()]]
            links = f["categories/links"]
            if isinstance(links, h5py.Group):
                index = links["category_idx"][()]
            else:
                index = links[()]["category_idx"]
        assert stored == STORED, (
            f"{name} holds the catalog {stored}: this sleap-io stores equal "
            "categories once, so it cannot write this fixture"
        )
        assert sorted(index.tolist()) == list(range(len(STORED))), index
        print(f"{name}: format_id {format_id:g}, {len(stored)} catalog entries")


if __name__ == "__main__":
    main()
