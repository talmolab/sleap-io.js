import {
  RemoteIOError,
  fetchRetrying,
  identityHeaders,
  isUrl,
  redactUrl,
  statusToMessage
} from "./chunk-3UBNQTMV.js";

// src/model/record-metadata.ts
function metadataValue(kind, raw) {
  switch (kind) {
    case "bool":
      return Boolean(Number(raw));
    case "int":
    case "float":
      return Number(raw);
    default:
      return raw instanceof Uint8Array ? new TextDecoder().decode(raw).replace(/\0+$/, "") : String(raw ?? "");
  }
}
function metadataRecord(columns, row) {
  const out = {};
  if (!columns) return out;
  for (const key of Object.keys(columns)) {
    const { kind, values, present } = columns[key];
    if (present && !Number(present[row])) continue;
    out[key] = metadataValue(kind, values[row]);
  }
  return out;
}
function metadataKeys(columns) {
  return columns ? Object.keys(columns).sort() : [];
}
function metadataKeysOf(records) {
  const keys = /* @__PURE__ */ new Set();
  for (const record of records) {
    for (const key of Object.keys(record.metadata ?? {})) keys.add(key);
  }
  return [...keys].sort();
}
function isMissingPointValue(value) {
  return value === null || value === void 0 || typeof value === "number" && Number.isNaN(value);
}
function presentValueKind(value) {
  switch (typeof value) {
    case "boolean":
      return "bool";
    case "string":
      return "str";
    case "bigint":
      return "int";
    case "number":
      return Number.isInteger(value) ? "int" : "float";
    default:
      return null;
  }
}
function mixMetadataKinds(a, b) {
  if (a === void 0 || a === b) return b;
  if ((a === "int" || a === "float") && (b === "int" || b === "float")) {
    return "float";
  }
  return null;
}
function pointMetadataKind(values, key) {
  if (values instanceof Float64Array) {
    return values.some((v) => !Number.isNaN(v)) ? "float" : null;
  }
  if (!Array.isArray(values)) {
    throw new TypeError(
      `The point metadata "${key}" must be an array or Float64Array with one value per point.`
    );
  }
  let kind;
  for (const value of values) {
    if (isMissingPointValue(value)) continue;
    const k = presentValueKind(value);
    if (k === null) {
      throw new TypeError(
        `The point metadata "${key}" holds a ${typeof value}; values must be boolean, number, string or null.`
      );
    }
    const mixed = mixMetadataKinds(kind, k);
    if (mixed === null) {
      throw new TypeError(
        `The point metadata "${key}" holds values of different kinds (${kind} and ${k}); every point must hold one kind (bool, int, float or str) per key.`
      );
    }
    kind = mixed;
  }
  return kind ?? null;
}
function checkPointMetadata(metadata, nPoints) {
  for (const [key, values] of Object.entries(metadata)) {
    pointMetadataKind(values, key);
    if (values.length !== nPoints) {
      throw new RangeError(
        `The point metadata "${key}" has ${values.length} value(s), but the instance has ${nPoints} point(s).`
      );
    }
  }
}
function copyPointMetadata(metadata) {
  const out = {};
  for (const [key, values] of Object.entries(metadata ?? {})) {
    out[key] = values instanceof Float64Array ? values.slice() : [...values];
  }
  return out;
}
function pointMetadataOf(columns, start, end) {
  const out = {};
  const n = end - start;
  if (!columns || n <= 0) return out;
  for (const key of Object.keys(columns)) {
    const { kind, values, present } = columns[key];
    const has = (i) => present === null || Boolean(Number(present[start + i]));
    if (kind === "float") {
      const column2 = new Float64Array(n);
      let any2 = false;
      for (let i = 0; i < n; i++) {
        column2[i] = has(i) ? Number(values[start + i]) : Number.NaN;
        if (!Number.isNaN(column2[i])) any2 = true;
      }
      if (any2) out[key] = column2;
      continue;
    }
    const column = new Array(n);
    let any = false;
    for (let i = 0; i < n; i++) {
      if (has(i)) {
        column[i] = metadataValue(kind, values[start + i]);
        any = true;
      } else {
        column[i] = null;
      }
    }
    if (any) out[key] = column;
  }
  return out;
}
function remapPointMetadata(metadata, sourceIndex) {
  const out = {};
  for (const [key, values] of Object.entries(metadata ?? {})) {
    if (values instanceof Float64Array) {
      const column2 = Float64Array.from(
        sourceIndex,
        (j) => j >= 0 && j < values.length ? values[j] : Number.NaN
      );
      if (column2.some((v) => !Number.isNaN(v))) out[key] = column2;
      continue;
    }
    const column = sourceIndex.map(
      (j) => j >= 0 && j < values.length && !isMissingPointValue(values[j]) ? values[j] : null
    );
    if (column.some((v) => v !== null)) out[key] = column;
  }
  return out;
}
function pointMetadataKeysOf(instances) {
  const keys = /* @__PURE__ */ new Set();
  for (const instance of instances) {
    for (const [key, values] of Object.entries(instance.pointMetadata ?? {})) {
      if (pointMetadataKind(values, key) !== null) keys.add(key);
    }
  }
  return [...keys].sort();
}

// src/model/instance.ts
var _centroidFactory = null;
function _registerCentroidFactory(factory) {
  _centroidFactory = factory;
}
var _bboxFactory = null;
function _registerBboxFactory(factory) {
  _bboxFactory = factory;
}
var Track = class {
  name;
  constructor(name = "") {
    this.name = name;
  }
  matches(other, method = "name") {
    if (method === "name") {
      return this.name === other.name;
    }
    if (method === "identity") {
      return this === other;
    }
    throw new Error("Unknown matching method: " + method);
  }
};
var EMPTY_F64 = new Float64Array(0);
var EMPTY_U8 = new Uint8Array(0);
function pointsEmpty(length, names) {
  const pts = [];
  for (let i = 0; i < length; i += 1) {
    pts.push({
      xy: [Number.NaN, Number.NaN],
      visible: false,
      complete: false,
      name: names?.[i]
    });
  }
  return pts;
}
function predictedPointsEmpty(length, names) {
  const pts = [];
  for (let i = 0; i < length; i += 1) {
    pts.push({
      xy: [Number.NaN, Number.NaN],
      visible: false,
      complete: false,
      score: Number.NaN,
      name: names?.[i]
    });
  }
  return pts;
}
function clonePoint(p, name) {
  const xy = p.xy;
  const out = {
    xy: [xy[0], xy[1]],
    visible: p.visible,
    complete: p.complete,
    name: name ?? p.name
  };
  if (p.labeled === false) out.labeled = false;
  const score = p.score;
  if (typeof score === "number") out.score = score;
  return out;
}
function pointsFromArray(array, names) {
  const pts = [];
  for (let i = 0; i < array.length; i += 1) {
    const row = array[i] ?? [Number.NaN, Number.NaN];
    const visible = row.length > 2 ? Boolean(row[2]) : !Number.isNaN(row[0]);
    const complete = row.length > 3 ? Boolean(row[3]) : false;
    pts.push({
      xy: [row[0] ?? Number.NaN, row[1] ?? Number.NaN],
      visible,
      complete,
      name: names?.[i]
    });
  }
  return pts;
}
function predictedPointsFromArray(array, names) {
  const pts = [];
  for (let i = 0; i < array.length; i += 1) {
    const row = array[i] ?? [Number.NaN, Number.NaN, Number.NaN];
    const visible = row.length > 3 ? Boolean(row[3]) : !Number.isNaN(row[0]);
    const complete = row.length > 4 ? Boolean(row[4]) : false;
    pts.push({
      xy: [row[0] ?? Number.NaN, row[1] ?? Number.NaN],
      score: row[2] ?? Number.NaN,
      visible,
      complete,
      name: names?.[i]
    });
  }
  return pts;
}
var PointView = class {
  // True-private backing (ECMAScript #fields) so a view carries no enumerable
  // own properties: `{ ...point }` and `JSON.stringify(point)` see nothing but
  // the getters, and there is no circular `_owner` leak. The `Point` fields are
  // exposed as accessors below.
  #owner;
  #i;
  constructor(owner, i) {
    this.#owner = owner;
    this.#i = i;
  }
  get xy() {
    const xy = this.#owner._xy;
    const j = this.#i << 1;
    return [xy[j], xy[j + 1]];
  }
  set xy(v) {
    const xy = this.#owner._xy;
    const j = this.#i << 1;
    xy[j] = v[0];
    xy[j + 1] = v[1];
  }
  get visible() {
    return this.#owner._visible[this.#i] !== 0;
  }
  set visible(v) {
    this.#owner._visible[this.#i] = v ? 1 : 0;
  }
  get complete() {
    return this.#owner._complete[this.#i] !== 0;
  }
  set complete(v) {
    this.#owner._complete[this.#i] = v ? 1 : 0;
  }
  /** Whether the point is labelled; a visible point always is. */
  get labeled() {
    const labeled = this.#owner._labeled;
    return labeled ? labeled[this.#i] !== 0 || this.#owner._visible[this.#i] !== 0 : true;
  }
  set labeled(v) {
    if (v && !this.#owner._labeled) return;
    this.#owner._labeledColumn()[this.#i] = v ? 1 : 0;
  }
  get score() {
    const s = this.#owner._score;
    return s ? s[this.#i] : void 0;
  }
  set score(v) {
    this.#owner._scoreColumn()[this.#i] = v ?? Number.NaN;
  }
  get name() {
    return this.#owner._pointName(this.#i);
  }
  set name(v) {
    this.#owner._setPointName(this.#i, v);
  }
};
var Instance = class _Instance {
  skeleton;
  track;
  fromPredicted;
  trackingScore;
  /**
   * Persistent cross-video re-ID identity of this detection (SLP 2.5+), distinct
   * from the ephemeral within-video {@link Track}. Persisted in the `/identity`
   * catalog + `/identity/links`; attached after read, defaults to null.
   */
  identity = null;
  /** Confidence of the {@link identity} assignment (SLP 2.5+); null if unrecorded. */
  identityScore = null;
  /** Per-detection re-ID appearance embedding (SLP 2.5+); persisted in `/embeddings`. */
  identityEmbedding = null;
  /** Class/category membership (SLP 2.7+); persisted via the `/categories` catalog + links. */
  category = null;
  /** Confidence of the {@link category} assignment (SLP 2.7+); null if unrecorded. */
  categoryScore = null;
  /** Per-detection category appearance embedding (SLP 2.7+); persisted in `/embeddings`. */
  categoryEmbedding = null;
  /**
   * Per-instance values (bool, number or string), stored by SLP format 3.0 in
   * `/instances/metadata`. The 2.x layout cannot store them, so a save
   * writes format 3.0 for them (see `slpVersion` on `saveSlpToBytes`).
   */
  metadata = {};
  /**
   * Per-point values by key, one value per point (see {@link PointMetadata}),
   * stored by SLP format 3.0 in `/points/metadata` (user instances) or
   * `/pred_points/metadata` (predicted instances). The 2.x layout cannot
   * store them, so a save writes format 3.0 for them. A column must keep one
   * value per point: change it along with the points.
   */
  pointMetadata = {};
  // Columnar keypoint storage (retained). Built once at construction from the
  // transient `Point[]`/dict, which is then discarded. `points` reads/writes go
  // through lightweight PointView flyweights over these. See {@link PointView}.
  _xy = EMPTY_F64;
  // interleaved [x0,y0,x1,y1,...], length 2n
  _visible = EMPTY_U8;
  // n
  _complete = EMPTY_U8;
  // n
  /** n, or null when every point is labelled (always so for 1.x/2.x files). */
  _labeled = null;
  _score = null;
  // n (predicted) or null (user)
  _names = null;
  // null ⇒ derive from skeleton
  _n = 0;
  constructor(options) {
    this.skeleton = options.skeleton;
    this.track = options.track ?? null;
    this.fromPredicted = options.fromPredicted ?? null;
    this.trackingScore = options.trackingScore ?? 0;
    this.metadata = options.metadata ? { ...options.metadata } : {};
    let pts;
    if (Array.isArray(options.points)) {
      const arr = options.points;
      pts = arr.length > 0 && Array.isArray(arr[0]) ? pointsFromArray(arr, options.skeleton.nodeNames) : arr;
    } else {
      pts = pointsFromDict(options.points, options.skeleton);
    }
    this._ingest(pts);
    if (options.pointMetadata) {
      checkPointMetadata(options.pointMetadata, this._n);
      this.pointMetadata = copyPointMetadata(options.pointMetadata);
    }
  }
  /** Pack a transient `Point[]` into the columnar typed-array storage. */
  _ingest(pts) {
    const n = pts.length;
    const xy = new Float64Array(2 * n);
    const visible = new Uint8Array(n);
    const complete = new Uint8Array(n);
    const hasScore = n > 0 && typeof pts[0].score === "number";
    const score = hasScore ? new Float64Array(n) : null;
    let labeled = null;
    const nodeNames = this.skeleton.nodeNames;
    let names = null;
    for (let i = 0; i < n; i += 1) {
      const p = pts[i];
      const j = i << 1;
      xy[j] = p.xy[0];
      xy[j + 1] = p.xy[1];
      visible[i] = p.visible ? 1 : 0;
      complete[i] = p.complete ? 1 : 0;
      if (p.labeled === false) {
        labeled ??= new Uint8Array(n).fill(1);
        labeled[i] = 0;
      }
      if (score) score[i] = p.score ?? Number.NaN;
      if (p.name !== nodeNames[i]) {
        if (!names) {
          names = new Array(n);
          for (let k = 0; k < n; k += 1) names[k] = nodeNames[k];
        }
        names[i] = p.name;
      }
    }
    this._xy = xy;
    this._visible = visible;
    this._complete = complete;
    this._labeled = labeled;
    this._score = score;
    this._names = names;
    this._n = n;
  }
  /**
   * Fill the columnar storage directly from the SLP readers' parsed point
   * columns over `[start, end)`, skipping the intermediate `Point[]` literals
   * (the slicePoints → pointsFromArray → `_ingest` path allocates ~3 throwaway
   * objects per point). Values match that path exactly: `x ?? NaN`, `y ?? NaN`,
   * `Boolean(visible)`, `Boolean(complete)`, and (predicted) `score ?? NaN`;
   * names derive from the skeleton. Used by {@link Instance._fromColumns}.
   */
  _fillFromColumns(columns, start, end, predicted) {
    const n = Math.max(0, end - start);
    const xy = new Float64Array(2 * n);
    const visible = new Uint8Array(n);
    const complete = new Uint8Array(n);
    const score = predicted ? new Float64Array(n) : null;
    const cx = columns.x;
    const cy = columns.y;
    const cv = columns.visible;
    const cc = columns.complete;
    const cl = columns.labeled;
    const cs = columns.score;
    let labeled = null;
    for (let i = 0; i < n; i += 1) {
      const src = start + i;
      const j = i << 1;
      xy[j] = cx && cx[src] != null ? cx[src] : Number.NaN;
      xy[j + 1] = cy && cy[src] != null ? cy[src] : Number.NaN;
      visible[i] = cv && cv[src] ? 1 : 0;
      complete[i] = cc && cc[src] ? 1 : 0;
      if (cl && cl[src] != null && !cl[src]) {
        labeled ??= new Uint8Array(n).fill(1);
        labeled[i] = 0;
      }
      if (score)
        score[i] = cs && cs[src] != null ? cs[src] : Number.NaN;
    }
    this._xy = xy;
    this._visible = visible;
    this._complete = complete;
    this._labeled = labeled;
    this._score = score;
    this._names = null;
    this._n = n;
  }
  /**
   * Build an Instance directly from reader point columns over `[start, end)`,
   * without materializing a `Point[]`. Internal fast path for buildLabeledFrames;
   * equivalent to `new Instance({ points: pointsFromArray(slicePoints(...)) })`.
   */
  static _fromColumns(opts) {
    const inst = Object.create(_Instance.prototype);
    inst.skeleton = opts.skeleton;
    inst.track = opts.track ?? null;
    inst.fromPredicted = opts.fromPredicted ?? null;
    inst.trackingScore = opts.trackingScore ?? 0;
    inst.metadata = opts.metadata ?? {};
    inst.pointMetadata = opts.pointMetadata ?? {};
    inst._labeled = null;
    inst._fillFromColumns(opts.columns, opts.start, opts.end, false);
    return inst;
  }
  /** Lazily allocate the score column (for a user instance gaining scores). */
  _scoreColumn() {
    if (!this._score) this._score = new Float64Array(this._n).fill(Number.NaN);
    return this._score;
  }
  /** Lazily allocate the `labeled` column (all labelled) on the first `false`. */
  _labeledColumn() {
    if (!this._labeled) this._labeled = new Uint8Array(this._n).fill(1);
    return this._labeled;
  }
  /**
   * Number of unlabelled points: neither labelled nor visible. These are what
   * the 2.x layout cannot store (see `unlabeledAs` on the writers).
   */
  get nUnlabeled() {
    const labeled = this._labeled;
    if (!labeled) return 0;
    let count = 0;
    for (let i = 0; i < this._n; i += 1) {
      if (!labeled[i] && !this._visible[i]) count += 1;
    }
    return count;
  }
  /** Node name for point `i` — derived from the skeleton unless overridden. */
  _pointName(i) {
    return this._names ? this._names[i] : this.skeleton.nodeNames[i];
  }
  _setPointName(i, v) {
    if (!this._names) {
      const nn = this.skeleton.nodeNames;
      this._names = new Array(this._n);
      for (let k = 0; k < this._n; k += 1) this._names[k] = nn[k];
    }
    this._names[i] = v;
  }
  /** The keypoints as an array of live {@link PointView}s (built on demand). */
  get points() {
    const n = this._n;
    const out = new Array(n);
    for (let i = 0; i < n; i += 1) out[i] = new PointView(this, i);
    return out;
  }
  set points(pts) {
    this._ingest(pts);
  }
  static fromArray(points, skeleton) {
    return new _Instance({
      points: pointsFromArray(points, skeleton.nodeNames),
      skeleton
    });
  }
  static fromNumpy(options) {
    return new _Instance({
      points: pointsFromArray(options.pointsData, options.skeleton.nodeNames),
      skeleton: options.skeleton,
      track: options.track ?? null,
      fromPredicted: options.fromPredicted ?? null,
      trackingScore: options.trackingScore,
      pointMetadata: options.pointMetadata
    });
  }
  static empty(options) {
    return new _Instance({
      points: pointsEmpty(
        options.skeleton.nodeNames.length,
        options.skeleton.nodeNames
      ),
      skeleton: options.skeleton
    });
  }
  get length() {
    return this._n;
  }
  get nVisible() {
    let count = 0;
    for (let i = 0; i < this._n; i += 1) if (this._visible[i]) count += 1;
    return count;
  }
  getPoint(target) {
    let index;
    if (typeof target === "number") {
      if (target < 0 || target >= this._n)
        throw new Error("Point index out of range.");
      index = target;
    } else if (typeof target === "string") {
      index = this.skeleton.index(target);
    } else {
      index = this.skeleton.index(target.name);
    }
    return new PointView(this, index);
  }
  numpy(options) {
    const invisibleAsNaN = options?.invisibleAsNaN ?? true;
    const xy = this._xy;
    const out = new Array(this._n);
    for (let i = 0; i < this._n; i += 1) {
      if (invisibleAsNaN && !this._visible[i]) {
        out[i] = [Number.NaN, Number.NaN];
      } else {
        const j = i << 1;
        out[i] = [xy[j], xy[j + 1]];
      }
    }
    return out;
  }
  toString() {
    const trackName = this.track ? `"${this.track.name}"` : "None";
    return `Instance(points=${JSON.stringify(this.numpy({ invisibleAsNaN: false }))}, track=${trackName})`;
  }
  /** Mean of visible point coordinates as `[x, y]`, or `null` if no points visible. */
  get centroidXy() {
    let sumX = 0, sumY = 0, count = 0;
    const xy = this._xy;
    for (let i = 0; i < this._n; i += 1) {
      const j = i << 1;
      const x = xy[j];
      const y = xy[j + 1];
      if (this._visible[i] && !Number.isNaN(x) && !Number.isNaN(y)) {
        sumX += x;
        sumY += y;
        count++;
      }
    }
    if (count === 0) return null;
    return [sumX / count, sumY / count];
  }
  /**
   * Create a Centroid from this instance.
   *
   * @param method - Computation method. Accepts the legacy camelCase names
   *   (`"centerOfMass"` (default), `"bboxCenter"`, `"anchor"`) and Python's
   *   snake_case names (`"center_of_mass"`, `"bbox_center"`). The persisted
   *   `source` is always canonical snake_case for Python interop.
   * @param node - Node specification for "anchor" method.
   * @returns UserCentroid or PredictedCentroid depending on instance type.
   */
  toCentroid(method, node) {
    if (!_centroidFactory) {
      throw new Error(
        "Centroid not available. Import centroid.ts before calling toCentroid()."
      );
    }
    return _centroidFactory(this, { method, node });
  }
  /**
   * Create an axis-aligned bounding box from this instance.
   *
   * `mode: "tight"` (default) fits the visible points; `mode: "centered"`
   * builds a fixed-`size` box around the instance's centroid. `padding`
   * inflates the box (scalar or `[px, py]`). A `PredictedInstance` yields a
   * `PredictedBoundingBox` with its `score`, anything else a
   * `UserBoundingBox`; the box links back via `box.instance`. Mirrors Python
   * `Instance.to_bbox` (oriented boxes aren't supported yet).
   *
   * @see BoundingBox.fromInstance for the full option list.
   */
  toBbox(options) {
    if (!_bboxFactory) {
      throw new Error(
        "BoundingBox not available. Import bbox.ts before calling toBbox()."
      );
    }
    return _bboxFactory(this, options);
  }
  get isEmpty() {
    for (let i = 0; i < this._n; i += 1) {
      if (this._visible[i] && !Number.isNaN(this._xy[i << 1])) return false;
    }
    return true;
  }
  /**
   * Check if this instance has the same pose as another instance.
   *
   * Mirrors Python `Instance.same_pose_as` (instance.py:699-753).
   *
   * @param other - Another instance to compare with.
   * @param tolerance - Maximum distance (in pixels) between corresponding points
   *   for them to be considered the same. If `null`/`undefined`, uses exact
   *   comparison including NaN==NaN handling.
   * @returns `true` if the instances have the same pose within tolerance.
   */
  samePoseAs(other, tolerance) {
    if (!this.skeleton.matches(other.skeleton)) return false;
    const a = this.numpy();
    const b = other.numpy();
    if (tolerance == null) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        for (let j = 0; j < 2; j += 1) {
          const av = a[i][j];
          const bv = b[i][j];
          const aNaN = Number.isNaN(av);
          const bNaN = Number.isNaN(bv);
          if (aNaN !== bNaN) return false;
          if (!aNaN && av !== bv) return false;
        }
      }
      return true;
    }
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      for (let j = 0; j < 2; j += 1) {
        if (Number.isNaN(a[i][j]) !== Number.isNaN(b[i][j])) return false;
      }
    }
    const aVals = [];
    const bVals = [];
    for (let i = 0; i < a.length; i += 1) {
      for (let j = 0; j < 2; j += 1) {
        if (!Number.isNaN(a[i][j])) {
          aVals.push(a[i][j]);
          bVals.push(b[i][j]);
        }
      }
    }
    if (aVals.length === 0) return true;
    for (let k = 0; k < aVals.length; k += 2) {
      const dx = aVals[k] - bVals[k];
      const dy = aVals[k + 1] - bVals[k + 1];
      const distance = Math.hypot(dx, dy);
      if (!(distance <= tolerance)) return false;
    }
    return true;
  }
  /**
   * Check if this instance has the same identity (track) as another instance.
   *
   * Mirrors Python `Instance.same_identity_as` (instance.py:755-770). Compares
   * tracks by reference identity, not by name.
   *
   * @param other - Another instance to compare with.
   * @returns `true` if both instances share the same `Track` object.
   */
  sameIdentityAs(other) {
    if (this.track == null || other.track == null) return false;
    return this.track === other.track;
  }
  /**
   * Check if this instance overlaps with another by bounding-box IoU.
   *
   * Mirrors Python `Instance.overlaps_with` (instance.py:772-830). Bounding
   * boxes are computed over VISIBLE points; if either has none, returns false.
   * If the boxes do not STRICTLY intersect on both axes (touching edges count
   * as no overlap), returns false regardless of `iouThreshold` — this matches
   * Python's `np.any(intersection_min >= intersection_max) -> False`
   * short-circuit, which runs before the threshold comparison.
   *
   * @param other - Another instance to compare with.
   * @param iouThreshold - Minimum IoU to count as overlapping (inclusive `>=`).
   */
  overlapsWith(other, iouThreshold = 0.5) {
    const boxA = this.boundingBox();
    const boxB = other.boundingBox();
    if (!boxA || !boxB) return false;
    const interMinX = Math.max(boxA[0][0], boxB[0][0]);
    const interMinY = Math.max(boxA[0][1], boxB[0][1]);
    const interMaxX = Math.min(boxA[1][0], boxB[1][0]);
    const interMaxY = Math.min(boxA[1][1], boxB[1][1]);
    if (interMinX >= interMaxX || interMinY >= interMaxY) return false;
    const interArea = (interMaxX - interMinX) * (interMaxY - interMinY);
    const areaA = (boxA[1][0] - boxA[0][0]) * (boxA[1][1] - boxA[0][1]);
    const areaB = (boxB[1][0] - boxB[0][0]) * (boxB[1][1] - boxB[0][1]);
    const union = areaA + areaB - interArea;
    const iou = union > 0 ? interArea / union : 0;
    return iou >= iouThreshold;
  }
  /**
   * Get the bounding box of visible points.
   *
   * Mirrors Python `Instance.bounding_box` (instance.py:832-849).
   *
   * @returns `[[minX, minY], [maxX, maxY]]` over visible points, or `null` if
   *   there are no visible points.
   */
  boundingBox() {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let any = false;
    const xy = this._xy;
    for (let i = 0; i < this._n; i += 1) {
      if (!this._visible[i]) continue;
      const x = xy[i << 1];
      const y = xy[(i << 1) + 1];
      any = true;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    if (!any) return null;
    return [
      [minX, minY],
      [maxX, maxY]
    ];
  }
};
var PredictedInstance = class _PredictedInstance extends Instance {
  score;
  constructor(options) {
    const { score = 0, ...rest } = options;
    const pts = Array.isArray(rest.points) ? rest.points : predictedPointsFromDict(
      rest.points,
      rest.skeleton
    );
    super({
      points: pts,
      skeleton: rest.skeleton,
      track: rest.track,
      trackingScore: rest.trackingScore,
      fromPredicted: rest.fromPredicted,
      metadata: rest.metadata,
      pointMetadata: rest.pointMetadata
    });
    this.score = score;
  }
  static fromArray(points, skeleton, score) {
    return new _PredictedInstance({
      points: predictedPointsFromArray(points, skeleton.nodeNames),
      skeleton,
      score
    });
  }
  static fromNumpy(options) {
    return new _PredictedInstance({
      points: predictedPointsFromArray(
        options.pointsData,
        options.skeleton.nodeNames
      ),
      skeleton: options.skeleton,
      track: options.track ?? null,
      score: options.score,
      trackingScore: options.trackingScore,
      pointMetadata: options.pointMetadata
    });
  }
  static empty(options) {
    return new _PredictedInstance({
      points: predictedPointsEmpty(
        options.skeleton.nodeNames.length,
        options.skeleton.nodeNames
      ),
      skeleton: options.skeleton
    });
  }
  /**
   * Build a PredictedInstance directly from reader point columns over
   * `[start, end)`, without materializing a `Point[]`. Internal fast path for
   * buildLabeledFrames; equivalent to `new PredictedInstance({ points:
   * predictedPointsFromArray(slicePoints(...)) })`.
   */
  static _fromColumns(opts) {
    const inst = Object.create(
      _PredictedInstance.prototype
    );
    inst.skeleton = opts.skeleton;
    inst.track = opts.track ?? null;
    inst.fromPredicted = opts.fromPredicted ?? null;
    inst.trackingScore = opts.trackingScore ?? 0;
    inst.score = opts.score ?? 0;
    inst.metadata = opts.metadata ?? {};
    inst.pointMetadata = opts.pointMetadata ?? {};
    inst._labeled = null;
    inst._fillFromColumns(opts.columns, opts.start, opts.end, true);
    return inst;
  }
  numpy(options) {
    const invisibleAsNaN = options?.invisibleAsNaN ?? true;
    const withScores = options?.scores ?? false;
    const xy = this._xy;
    const score = this._score;
    const out = new Array(this._n);
    for (let i = 0; i < this._n; i += 1) {
      const hidden = invisibleAsNaN && !this._visible[i];
      const x = hidden ? Number.NaN : xy[i << 1];
      const y = hidden ? Number.NaN : xy[(i << 1) + 1];
      out[i] = withScores ? [x, y, score ? score[i] : 0] : [x, y];
    }
    return out;
  }
  toString() {
    const trackName = this.track ? `"${this.track.name}"` : "None";
    return `PredictedInstance(points=${JSON.stringify(this.numpy({ invisibleAsNaN: false }))}, track=${trackName}, score=${this.score.toFixed(2)}, tracking_score=${this.trackingScore ?? "None"})`;
  }
};
function pointsFromDict(pointsDict, skeleton) {
  const points = pointsEmpty(skeleton.nodeNames.length, skeleton.nodeNames);
  for (const [nodeName, data] of Object.entries(pointsDict)) {
    const index = skeleton.index(nodeName);
    points[index] = {
      xy: [data[0] ?? Number.NaN, data[1] ?? Number.NaN],
      visible: data.length > 2 ? Boolean(data[2]) : !Number.isNaN(data[0]),
      complete: data.length > 3 ? Boolean(data[3]) : false,
      name: nodeName
    };
  }
  return points;
}
function predictedPointsFromDict(pointsDict, skeleton) {
  const points = predictedPointsEmpty(
    skeleton.nodeNames.length,
    skeleton.nodeNames
  );
  for (const [nodeName, data] of Object.entries(pointsDict)) {
    const index = skeleton.index(nodeName);
    points[index] = {
      xy: [data[0] ?? Number.NaN, data[1] ?? Number.NaN],
      score: data[2] ?? Number.NaN,
      visible: data.length > 3 ? Boolean(data[3]) : !Number.isNaN(data[0]),
      complete: data.length > 4 ? Boolean(data[4]) : false,
      name: nodeName
    };
  }
  return points;
}

// src/model/skeleton.ts
var Node = class {
  name;
  constructor(name) {
    this.name = name;
  }
};
var Edge = class {
  source;
  destination;
  constructor(source, destination) {
    this.source = source;
    this.destination = destination;
  }
  at(index) {
    if (index === 0) return this.source;
    if (index === 1) return this.destination;
    throw new Error("Edge only has 2 nodes (source and destination).");
  }
};
var Symmetry = class {
  nodes;
  constructor(nodes) {
    const set = new Set(nodes);
    if (set.size !== 2) {
      throw new Error("Symmetry must contain exactly 2 nodes.");
    }
    this.nodes = set;
  }
  at(index) {
    let i = 0;
    for (const node of this.nodes) {
      if (i === index) return node;
      i += 1;
    }
    throw new Error("Symmetry index out of range.");
  }
};
var NAME_DELIM = "\0";
function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) {
    if (!b.has(x)) return false;
  }
  return true;
}
function edgeKey(source, destination) {
  return source + NAME_DELIM + destination;
}
function symmetryKey(symmetry) {
  const names = Array.from(symmetry.nodes).map((node) => node.name);
  names.sort();
  return names.join(NAME_DELIM);
}
var Skeleton = class {
  nodes;
  edges;
  symmetries;
  name;
  nameToNode;
  nodeToIndex;
  constructor(options) {
    const resolved = Array.isArray(options) ? { nodes: options } : options;
    this.nodes = resolved.nodes.map(
      (node) => typeof node === "string" ? new Node(node) : node
    );
    this.edges = [];
    this.symmetries = [];
    this.name = resolved.name;
    this.nameToNode = /* @__PURE__ */ new Map();
    this.nodeToIndex = /* @__PURE__ */ new Map();
    this.rebuildCache();
    if (resolved.edges) {
      this.edges = resolved.edges.map(
        (edge) => edge instanceof Edge ? edge : this.edgeFrom(edge)
      );
    }
    if (resolved.symmetries) {
      this.symmetries = resolved.symmetries.map(
        (symmetry) => symmetry instanceof Symmetry ? symmetry : this.symmetryFrom(symmetry)
      );
    }
  }
  rebuildCache(nodes = this.nodes) {
    this.nameToNode = new Map(nodes.map((node) => [node.name, node]));
    this.nodeToIndex = new Map(nodes.map((node, index) => [node, index]));
  }
  get nodeNames() {
    return this.nodes.map((node) => node.name);
  }
  index(node) {
    if (typeof node === "number") return node;
    if (typeof node === "string") {
      const found = this.nameToNode.get(node);
      if (!found) throw new Error(`Node '${node}' not found in skeleton.`);
      return this.nodeToIndex.get(found) ?? -1;
    }
    const idx = this.nodeToIndex.get(node);
    if (idx === void 0) throw new Error("Node not found in skeleton.");
    return idx;
  }
  node(node) {
    if (node instanceof Node) return node;
    if (typeof node === "number") return this.nodes[node];
    const found = this.nameToNode.get(node);
    if (!found) throw new Error(`Node '${node}' not found in skeleton.`);
    return found;
  }
  get edgeIndices() {
    return this.edges.map((edge) => [
      this.index(edge.source),
      this.index(edge.destination)
    ]);
  }
  get symmetryNames() {
    return this.symmetries.map((symmetry) => {
      const nodes = Array.from(symmetry.nodes).map((node) => node.name);
      return [nodes[0], nodes[1]];
    });
  }
  /**
   * Check if this skeleton matches another skeleton's structure.
   *
   * Two skeletons match if they have the same nodes (by name), the same edges
   * (by directed source/destination name pairs), and the same symmetries (by
   * unordered node-name pairs). All comparisons are by node NAME, never by Node
   * identity. Two empty skeletons match.
   *
   * @param other Another skeleton to compare with.
   * @param opts.requireSameOrder If true, node names must be in the same order;
   *   if false (default), only the set of node names must match. Affects ONLY
   *   the node-name check — edges and symmetries are always compared as
   *   unordered sets.
   * @returns True if the skeletons match, false otherwise.
   */
  matches(other, opts = {}) {
    const requireSameOrder = opts.requireSameOrder ?? false;
    if (this.nodes.length !== other.nodes.length) return false;
    const selfNames = this.nodeNames;
    const otherNames = other.nodeNames;
    if (requireSameOrder) {
      for (let i = 0; i < selfNames.length; i += 1) {
        if (selfNames[i] !== otherNames[i]) return false;
      }
    } else {
      if (!setsEqual(new Set(selfNames), new Set(otherNames))) return false;
    }
    if (this.edges.length !== other.edges.length) return false;
    const selfEdgeSet = new Set(
      this.edges.map(
        (edge) => edgeKey(edge.source.name, edge.destination.name)
      )
    );
    const otherEdgeSet = new Set(
      other.edges.map(
        (edge) => edgeKey(edge.source.name, edge.destination.name)
      )
    );
    if (!setsEqual(selfEdgeSet, otherEdgeSet)) return false;
    if (this.symmetries.length !== other.symmetries.length) return false;
    const selfSymSet = new Set(this.symmetries.map(symmetryKey));
    const otherSymSet = new Set(other.symmetries.map(symmetryKey));
    return setsEqual(selfSymSet, otherSymSet);
  }
  /**
   * Calculate node overlap metrics with another skeleton.
   *
   * Node names are de-duplicated to sets first.
   *
   * @param other Another skeleton to compare with.
   * @returns An object with similarity metrics:
   *   - `nCommon`: Number of nodes in common.
   *   - `nSelfOnly`: Number of nodes only in this skeleton.
   *   - `nOtherOnly`: Number of nodes only in the other skeleton.
   *   - `jaccard`: Jaccard similarity (intersection/union), 0 if union empty.
   *   - `dice`: Dice coefficient (2*intersection/(nSelf+nOther)), 0 if both empty.
   */
  nodeSimilarities(other) {
    const selfNodes = new Set(this.nodeNames);
    const otherNodes = new Set(other.nodeNames);
    let nCommon = 0;
    for (const name of selfNodes) {
      if (otherNodes.has(name)) nCommon += 1;
    }
    const sizeSelf = selfNodes.size;
    const sizeOther = otherNodes.size;
    const nSelfOnly = sizeSelf - nCommon;
    const nOtherOnly = sizeOther - nCommon;
    const nUnion = sizeSelf + sizeOther - nCommon;
    const jaccard = nUnion > 0 ? nCommon / nUnion : 0;
    const dice = sizeSelf + sizeOther > 0 ? 2 * nCommon / (sizeSelf + sizeOther) : 0;
    return { nCommon, nSelfOnly, nOtherOnly, jaccard, dice };
  }
  addEdge(source, destination) {
    this.edges.push(new Edge(this.node(source), this.node(destination)));
  }
  addSymmetry(left, right) {
    this.symmetries.push(new Symmetry([this.node(left), this.node(right)]));
  }
  edgeFrom(edge) {
    const [source, destination] = edge;
    return new Edge(this.node(source), this.node(destination));
  }
  symmetryFrom(symmetry) {
    const [a, b] = symmetry;
    return new Symmetry([this.node(a), this.node(b)]);
  }
};

// src/model/source-mark.ts
var marks = /* @__PURE__ */ new WeakMap();
var ACCESS_RANK = {
  edit: 0,
  keep: 1,
  view: 2
};
function sourceMarkOf(record) {
  return record ? marks.get(record) : void 0;
}
function markSource(record, sourceFormat) {
  if (record && sourceFormat) marks.set(record, sourceFormat);
}
function copySourceMark(from, to) {
  const mark = sourceMarkOf(from);
  if (mark && to) marks.set(to, mark);
}
function takeViewMark(target, source) {
  const incoming = sourceMarkOf(source);
  if (target && incoming?.access === "view") marks.set(target, incoming);
}
function sessionRecords(sessions) {
  const records = [];
  for (const session of sessions) {
    for (const group of session.frameGroups.values()) {
      records.push(group, ...group.instanceGroups);
    }
  }
  return records;
}
function markSessionSource(sessions, sourceFormat) {
  if (!sourceFormat) return;
  for (const record of sessionRecords(sessions)) {
    markSource(record, sourceFormat);
  }
}
function markFrameSource(frame, sourceFormat) {
  if (!sourceFormat) return;
  markSource(frame, sourceFormat);
  for (const list of [
    frame.instances,
    frame.centroids,
    frame.bboxes,
    frame.masks,
    frame.labelImages,
    frame.rois
  ]) {
    for (const record of list) markSource(record, sourceFormat);
  }
}
function keepSourceMark(from, out) {
  if (Array.isArray(out)) {
    for (const record of out) copySourceMark(from, record);
  } else {
    copySourceMark(from, out);
  }
  return out;
}
function markFromSources(target, sources) {
  let strictest;
  for (const source of sources) {
    const mark = sourceMarkOf(source);
    if (!mark) continue;
    if (!strictest || ACCESS_RANK[mark.access] > ACCESS_RANK[strictest.access]) {
      strictest = mark;
    }
  }
  if (strictest) marks.set(target, strictest);
}
function setSourceAccess(labels, access) {
  if (access !== "keep" && access !== "view" && access !== "edit") {
    throw new TypeError(
      `access must be "keep", "view" or "edit", got ${JSON.stringify(access)}.`
    );
  }
  const switched = /* @__PURE__ */ new Map();
  const switchedTo = (old) => {
    if (old.access === access) return old;
    let next = switched.get(old);
    if (!next) {
      next = Object.freeze({ ...old, access });
      switched.set(old, next);
    }
    return next;
  };
  let count = 0;
  const swap = (record) => {
    const old = marks.get(record);
    if (!old || old.access === access) return;
    marks.set(record, switchedTo(old));
    count += 1;
  };
  const swapFrame = (frame) => {
    swap(frame);
    for (const list of [
      frame.instances,
      frame.centroids,
      frame.bboxes,
      frame.masks,
      frame.labelImages,
      frame.rois
    ]) {
      for (const record of list) swap(record);
    }
  };
  if (labels.sourceFormat)
    labels.sourceFormat = switchedTo(labels.sourceFormat);
  for (const frame of labels.labeledFrames) swapFrame(frame);
  for (const roi of labels._staticRois) swap(roi);
  for (const record of sessionRecords(labels.sessions)) swap(record);
  const store = labels._lazyDataStore;
  if (store) {
    if (store.sourceFormat) store.sourceFormat = switchedTo(store.sourceFormat);
    for (const [byFrame, undistributed] of [
      [store._centroidByFrame, store._undistributedCentroids],
      [store._bboxByFrame, store._undistributedBboxes],
      [store._maskByFrame, store._undistributedMasks],
      [store._roiByFrame, store._undistributedRois],
      [store._labelImageByFrame, store._undistributedLabelImages]
    ]) {
      for (const record of undistributed) swap(record);
      for (const list of byFrame.values()) {
        for (const record of list) swap(record);
      }
    }
  }
  const lazyFrames = labels._lazyFrameList;
  if (lazyFrames) {
    for (const frame of lazyFrames._supplementary) swapFrame(frame);
    for (const frame of lazyFrames._cachedFrames()) swapFrame(frame);
  }
  return count;
}

// src/video/errors.ts
var UnsupportedVideoFormatError = class extends Error {
  /** The offending file extension (without the leading dot), e.g. `"mpg"`. */
  extension;
  /**
   * @param extension The offending extension, without the dot.
   * @param message Optional message replacing the default transcode advice
   *   (used by subclasses such as {@link UnsupportedTiffError}).
   */
  constructor(extension, message) {
    super(
      message ?? `Unsupported video format ".${extension}". MPEG program streams cannot be decoded in the browser or desktop app. Transcode to MP4 (H.264) first, e.g. \`ffmpeg -i input.${extension} -c:v libx264 output.mp4\`.`
    );
    this.name = "UnsupportedVideoFormatError";
    this.extension = extension;
    Object.setPrototypeOf(this, new.target.prototype);
  }
};
var COMPRESSION_NAMES = {
  2: "CCITT RLE",
  3: "CCITT Group 3 fax",
  4: "CCITT Group 4 fax",
  6: "old-style JPEG",
  7: "JPEG",
  9: "JBIG",
  10: "JBIG",
  34661: "JBIG",
  32809: "ThunderScan",
  32895: "IT8 CT",
  32896: "IT8 LW",
  32897: "IT8 MP",
  32898: "IT8 BL",
  32908: "PixarFilm",
  32909: "PixarLog",
  32947: "DCS",
  34676: "SGILog",
  34677: "SGILog24",
  34712: "JPEG 2000",
  34887: "LERC",
  34925: "LZMA",
  34933: "PNG",
  34934: "JPEG XR",
  5e4: "Zstandard",
  50001: "WebP",
  50002: "JPEG XL",
  52546: "JPEG XL"
};
function tiffCompressionName(code) {
  if (typeof code === "string") return code;
  const name = COMPRESSION_NAMES[code];
  return name ? `${name} (${code})` : String(code);
}
var UnsupportedTiffError = class extends UnsupportedVideoFormatError {
  /** Which part of the file is unsupported. */
  feature;
  /** The offending value (e.g. compression code `7`). */
  value;
  constructor(feature, value, detail) {
    const what = feature === "compression" ? `compression ${tiffCompressionName(value)}` : `${feature} ${value}`;
    super(
      "tif",
      `Unsupported TIFF ${what}${detail ? ` ${detail}` : ""}. sleap-io.js decodes uncompressed, LZW, Deflate/zlib and PackBits TIFFs with 8/16/32-bit integer or 32/64-bit float samples (grayscale, RGB or palette color). Re-save the file in one of those, e.g. in Fiji (File > Save As > Tiff...) or with Python: \`tifffile.imwrite(out, tifffile.imread(src), compression='zlib')\`.`
    );
    this.name = "UnsupportedTiffError";
    this.feature = feature;
    this.value = value;
    Object.setPrototypeOf(this, new.target.prototype);
  }
};
var TiffFormatError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "TiffFormatError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
};

// src/video/raw-frame.ts
function allocPixels(dtype, n) {
  switch (dtype) {
    case "uint8":
      return new Uint8Array(n);
    case "int8":
      return new Int8Array(n);
    case "uint16":
      return new Uint16Array(n);
    case "int16":
      return new Int16Array(n);
    case "uint32":
      return new Uint32Array(n);
    case "int32":
      return new Int32Array(n);
    case "float32":
      return new Float32Array(n);
    case "float64":
      return new Float64Array(n);
  }
}
function pixelMinMax(data) {
  let min = Infinity;
  let max = -Infinity;
  const isFloat = data instanceof Float32Array || data instanceof Float64Array;
  if (isFloat) {
    for (let i = 0; i < data.length; i++) {
      const v = data[i];
      if (v < min && Number.isFinite(v)) min = v;
      if (v > max && Number.isFinite(v)) max = v;
    }
  } else {
    for (let i = 0; i < data.length; i++) {
      const v = data[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
  }
  if (min === Infinity) return { min: NaN, max: NaN };
  return { min, max };
}
function makeRawFrame(data, width, height, channels, dtype) {
  const { min, max } = pixelMinMax(data);
  return { data, width, height, channels, dtype, min, max };
}
var hasGlobalImageData = typeof globalThis !== "undefined" && typeof globalThis.ImageData !== "undefined";
async function makeImageData(rgba, width, height) {
  if (hasGlobalImageData) {
    return new ImageData(rgba, width, height);
  }
  try {
    const sc = await import("skia-canvas");
    return new sc.ImageData(rgba, width, height);
  } catch {
    return {
      data: rgba,
      width,
      height,
      colorSpace: "srgb"
    };
  }
}
function rawToRgba(raw, range, opts) {
  const { data, width, height, channels } = raw;
  const n = width * height;
  const out = new Uint8ClampedArray(n * 4);
  const [lo, hi] = range;
  const span = hi - lo;
  const map = (v) => {
    if (!(span > 0)) return v > lo ? 255 : 0;
    return Math.round((v - lo) * 255 / span);
  };
  const invert = opts.invert === true;
  const rgb = opts.rgb && channels >= 3;
  let lut = null;
  let lutOffset = 0;
  if (data instanceof Uint8Array || data instanceof Int8Array || data instanceof Uint16Array || data instanceof Int16Array) {
    const size = data.BYTES_PER_ELEMENT === 1 ? 256 : 65536;
    lutOffset = data instanceof Int8Array ? 128 : data instanceof Int16Array ? 32768 : 0;
    lut = new Uint8ClampedArray(size);
    for (let i = 0; i < size; i++) {
      const v = map(i - lutOffset);
      lut[i] = invert ? 255 - Math.min(255, Math.max(0, v)) : v;
    }
  }
  if (lut) {
    if (rgb) {
      for (let p = 0, i = 0, o = 0; p < n; p++, i += channels, o += 4) {
        out[o] = lut[data[i] + lutOffset];
        out[o + 1] = lut[data[i + 1] + lutOffset];
        out[o + 2] = lut[data[i + 2] + lutOffset];
        out[o + 3] = 255;
      }
    } else {
      for (let p = 0, i = 0, o = 0; p < n; p++, i += channels, o += 4) {
        const g = lut[data[i] + lutOffset];
        out[o] = g;
        out[o + 1] = g;
        out[o + 2] = g;
        out[o + 3] = 255;
      }
    }
    return out;
  }
  const conv = (v) => {
    const m = map(v);
    if (!invert) return m;
    if (Number.isNaN(m)) return 255;
    return 255 - Math.min(255, Math.max(0, m));
  };
  for (let p = 0, i = 0, o = 0; p < n; p++, i += channels, o += 4) {
    if (rgb) {
      out[o] = conv(data[i]);
      out[o + 1] = conv(data[i + 1]);
      out[o + 2] = conv(data[i + 2]);
    } else {
      const g = conv(data[i]);
      out[o] = g;
      out[o + 1] = g;
      out[o + 2] = g;
    }
    out[o + 3] = 255;
  }
  return out;
}
function selectRawChannel(raw, channel) {
  if (raw.channels === 1) return raw;
  const n = raw.width * raw.height;
  const out = allocPixels(raw.dtype, n);
  for (let p = 0, i = channel; p < n; p++, i += raw.channels) {
    out[p] = raw.data[i];
  }
  return makeRawFrame(out, raw.width, raw.height, 1, raw.dtype);
}
function cropRawFrame(raw, crop, fill = 0) {
  const { width: w, height: h, channels: c, data } = raw;
  const [x1, y1, x2, y2] = crop;
  const cw = x2 - x1;
  const ch = y2 - y1;
  const out = allocPixels(raw.dtype, Math.max(0, cw * ch * c));
  const fills = Array.isArray(fill) ? Array.from({ length: c }, (_, k) => fill[k] ?? fill[fill.length - 1] ?? 0) : new Array(c).fill(fill);
  if (x1 < 0 || y1 < 0 || x2 > w || y2 > h) {
    for (let i = 0; i < out.length; i += c) {
      for (let k = 0; k < c; k++) out[i + k] = fills[k];
    }
  }
  const sx1 = Math.max(0, x1);
  const sy1 = Math.max(0, y1);
  const sx2 = Math.max(sx1, Math.min(w, x2));
  const sy2 = Math.max(sy1, Math.min(h, y2));
  const rowLen = (sx2 - sx1) * c;
  for (let y = sy1; y < sy2; y++) {
    const src = (y * w + sx1) * c;
    const dst = ((y - y1) * cw + (sx1 - x1)) * c;
    out.set(data.subarray(src, src + rowLen), dst);
  }
  return makeRawFrame(out, Math.max(0, cw), Math.max(0, ch), c, raw.dtype);
}
function imageDataToRawFrame(img, channels) {
  const n = img.width * img.height;
  const out = new Uint8Array(n * channels);
  for (let p = 0, i = 0, o = 0; p < n; p++, i += 4, o += channels) {
    for (let k = 0; k < channels; k++) out[o + k] = img.data[i + k];
  }
  return makeRawFrame(out, img.width, img.height, channels, "uint8");
}

// src/video/tiff/codecs.ts
import { Inflate } from "pako";
function decodePackBits(src, expected) {
  const out = new Uint8Array(expected);
  let i = 0;
  let o = 0;
  while (i < src.length && o < expected) {
    const n = src[i++] << 24 >> 24;
    if (n >= 0) {
      const count = Math.min(n + 1, expected - o, src.length - i);
      out.set(src.subarray(i, i + count), o);
      i += n + 1;
      o += count;
    } else if (n !== -128) {
      const count = Math.min(1 - n, expected - o);
      if (i >= src.length) break;
      out.fill(src[i++], o, o + count);
      o += count;
    }
  }
  return out;
}
function decodeLzw(src, expected) {
  if (src.length >= 2 && src[0] === 0 && (src[1] & 1) === 1) {
    throw new UnsupportedTiffError(
      "compression",
      "old-style LZW (LSB-first, pre-TIFF 6.0)"
    );
  }
  const CLEAR = 256;
  const EOI = 257;
  const start = new Int32Array(4096);
  const length = new Int32Array(4096).fill(1, 0, 256);
  const out = new Uint8Array(expected);
  let o = 0;
  let next = 258;
  let nbits = 9;
  let old = -1;
  let oldStart = 0;
  let pos = 0;
  let buf = 0;
  let bufBits = 0;
  const n = src.length;
  while (o < expected) {
    while (bufBits < nbits) {
      if (pos >= n) return out;
      buf = (buf << 8 | src[pos++]) >>> 0;
      bufBits += 8;
    }
    const code = buf >>> bufBits - nbits & (1 << nbits) - 1;
    bufBits -= nbits;
    buf &= (1 << bufBits) - 1;
    if (code === EOI) break;
    if (code === CLEAR) {
      next = 258;
      nbits = 9;
      old = -1;
      continue;
    }
    const at = o;
    if (code < 256) {
      out[o++] = code;
    } else if (code < next) {
      const s0 = start[code];
      const end = Math.min(o + length[code], expected);
      for (let k = s0; o < end; k++) out[o++] = out[k];
    } else if (code === next && old !== -1) {
      const end = Math.min(o + length[old] + 1, expected);
      for (let k = oldStart; o < end; k++) out[o++] = out[k];
    } else {
      throw new TiffFormatError(
        `Corrupt LZW stream (code ${code} > next ${next})`
      );
    }
    if (old !== -1 && next < 4096) {
      start[next] = oldStart;
      length[next] = length[old] + 1;
      next++;
      if (next >= (1 << nbits) - 1 && nbits < 12) nbits++;
    }
    old = code;
    oldStart = at;
  }
  return out;
}
var INFLATE_CHUNK = 1 << 20;
function inflateBounded(src, out, limit, raw) {
  const inflator = new Inflate({
    raw,
    chunkSize: Math.max(1, Math.min(limit, INFLATE_CHUNK))
  });
  let produced = 0;
  let ended = false;
  let error = null;
  inflator.onData = (data) => {
    const bytes = data;
    if (produced < out.length) {
      out.set(bytes.subarray(0, out.length - produced), produced);
    }
    produced += bytes.length;
    if (produced > limit) {
      throw new TiffFormatError(
        `Deflate data expands past the ${limit} bytes its strip or tile holds: the file is corrupt.`
      );
    }
  };
  inflator.onEnd = (status) => {
    ended = true;
    if (status !== 0) {
      const msg = inflator.strm?.msg;
      error = msg || `zlib error ${status}`;
    }
  };
  inflator.push(src);
  return { produced, ended, error };
}
function decodeDeflate(src, expected, limit = expected) {
  const out = new Uint8Array(expected);
  let result = inflateBounded(src, out, limit, false);
  if (result.error !== null) {
    out.fill(0);
    result = inflateBounded(src, out, limit, true);
  }
  if (result.error !== null) {
    throw new TiffFormatError(`Corrupt Deflate data: ${result.error}`);
  }
  if (!result.ended && result.produced < expected) {
    throw new TiffFormatError(
      "Corrupt Deflate data: the compressed stream is cut off."
    );
  }
  return out;
}
function maxDecodedBytes(compression, n) {
  switch (compression) {
    case 8:
    case 32946:
      return n * 1032 + 1032;
    // 258 bytes from 2 bits
    case 5:
      return n * 2732 + 4096;
    // up to 4096 bytes from a 12-bit code
    case 32773:
      return n * 64 + 128;
    // 128 bytes from 2
    default:
      return n;
  }
}
function decompress(compression, src, expected, limit = expected) {
  switch (compression) {
    case 1: {
      if (src.length === expected) return src;
      const out = new Uint8Array(expected);
      out.set(src.subarray(0, Math.min(expected, src.length)));
      return out;
    }
    case 5:
      return decodeLzw(src, expected);
    case 8:
    case 32946:
      return decodeDeflate(src, expected, limit);
    case 32773:
      return decodePackBits(src, expected);
    default:
      throw new UnsupportedTiffError("compression", compression);
  }
}
function undoHorizontalPredictor(data, rows, cols, stride) {
  const rowLen = cols * stride;
  if (data instanceof BigUint64Array) {
    for (let r = 0; r < rows; r++) {
      const base = r * rowLen;
      for (let i = stride; i < rowLen; i++) {
        data[base + i] = BigInt.asUintN(
          64,
          data[base + i] + data[base + i - stride]
        );
      }
    }
    return;
  }
  for (let r = 0; r < rows; r++) {
    const base = r * rowLen;
    for (let i = stride; i < rowLen; i++) {
      data[base + i] += data[base + i - stride];
    }
  }
}
function undoFloatPredictor(bytes, rows, cols, stride, bytesPerSample) {
  const wc = cols * stride;
  const rowBytes = wc * bytesPerSample;
  const out = new Uint8Array(rows * rowBytes);
  for (let r = 0; r < rows; r++) {
    const base = r * rowBytes;
    for (let i = stride; i < rowBytes; i++) {
      bytes[base + i] = bytes[base + i] + bytes[base + i - stride] & 255;
    }
    for (let v = 0; v < wc; v++) {
      const dst = base + v * bytesPerSample;
      for (let b = 0; b < bytesPerSample; b++) {
        out[dst + b] = bytes[base + b * wc + v];
      }
    }
  }
  return out;
}

// src/video/tiff/tiff-file.ts
var TYPE_SIZES = {
  1: 1,
  // BYTE
  2: 1,
  // ASCII
  3: 2,
  // SHORT
  4: 4,
  // LONG
  5: 8,
  // RATIONAL
  6: 1,
  // SBYTE
  7: 1,
  // UNDEFINED
  8: 2,
  // SSHORT
  9: 4,
  // SLONG
  10: 8,
  // SRATIONAL
  11: 4,
  // FLOAT
  12: 8,
  // DOUBLE
  13: 4,
  // IFD
  16: 8,
  // LONG8
  17: 8,
  // SLONG8
  18: 8
  // IFD8
};
var TAG = {
  NewSubfileType: 254,
  ImageWidth: 256,
  ImageLength: 257,
  BitsPerSample: 258,
  Compression: 259,
  Photometric: 262,
  FillOrder: 266,
  ImageDescription: 270,
  StripOffsets: 273,
  SamplesPerPixel: 277,
  RowsPerStrip: 278,
  StripByteCounts: 279,
  PlanarConfig: 284,
  Predictor: 317,
  ColorMap: 320,
  TileWidth: 322,
  TileLength: 323,
  TileOffsets: 324,
  TileByteCounts: 325,
  ExtraSamples: 338,
  SampleFormat: 339
};
var HOST_LE = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
var MAX_PAGE_BYTES = 2 ** 30;
var MAX_ARRAY_BYTES = 2 ** 31;
function bytesPerStored(dtype) {
  switch (dtype) {
    case "uint8":
    case "int8":
      return 1;
    case "uint16":
    case "int16":
    case "float16":
      return 2;
    case "uint32":
    case "int32":
    case "float32":
      return 4;
    case "float64":
      return 8;
  }
}
function bytesToTyped(raw, dtype, littleEndian, n) {
  const size = bytesPerStored(dtype);
  const copy = new Uint8Array(n * size);
  copy.set(raw.subarray(0, Math.min(raw.length, n * size)));
  if (size > 1 && littleEndian !== HOST_LE) {
    for (let i = 0; i < copy.length; i += size) {
      for (let a = i, b = i + size - 1; a < b; a++, b--) {
        const t = copy[a];
        copy[a] = copy[b];
        copy[b] = t;
      }
    }
  }
  const buf = copy.buffer;
  switch (dtype) {
    case "uint8":
      return copy;
    case "int8":
      return new Int8Array(buf);
    case "uint16":
    case "float16":
      return new Uint16Array(buf);
    case "int16":
      return new Int16Array(buf);
    case "uint32":
      return new Uint32Array(buf);
    case "int32":
      return new Int32Array(buf);
    case "float32":
      return new Float32Array(buf);
    case "float64":
      return new Float64Array(buf);
  }
}
function unsignedView(a) {
  const { buffer, byteOffset, byteLength } = a;
  switch (a.BYTES_PER_ELEMENT) {
    case 1:
      return new Uint8Array(buffer, byteOffset, byteLength);
    case 2:
      return new Uint16Array(buffer, byteOffset, byteLength / 2);
    case 4:
      return new Uint32Array(buffer, byteOffset, byteLength / 4);
    default:
      return new BigUint64Array(buffer, byteOffset, byteLength / 8);
  }
}
function halfToFloat(src) {
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const h = src[i];
    const s = h & 32768 ? -1 : 1;
    const e = h >> 10 & 31;
    const f = h & 1023;
    if (e === 0) out[i] = s * 2 ** -14 * (f / 1024);
    else if (e === 31) out[i] = f ? NaN : s * Infinity;
    else out[i] = s * 2 ** (e - 15) * (1 + f / 1024);
  }
  return out;
}
function storedDtypeOf(sampleFormat, bits, pageIndex) {
  const fmt = sampleFormat === 4 ? 1 : sampleFormat;
  if (fmt === 1) {
    if (bits === 8) return "uint8";
    if (bits === 16) return "uint16";
    if (bits === 32) return "uint32";
  } else if (fmt === 2) {
    if (bits === 8) return "int8";
    if (bits === 16) return "int16";
    if (bits === 32) return "int32";
  } else if (fmt === 3) {
    if (bits === 16) return "float16";
    if (bits === 32) return "float32";
    if (bits === 64) return "float64";
  } else {
    throw new UnsupportedTiffError(
      "sampleFormat",
      sampleFormat,
      `in page ${pageIndex}`
    );
  }
  throw new UnsupportedTiffError(
    "bitsPerSample",
    bits,
    `(${fmt === 3 ? "float" : fmt === 2 ? "signed" : "unsigned"} samples) in page ${pageIndex}`
  );
}
function decodedSampleBytes(p) {
  return p.dtype === "float32" ? 4 : p.bitsPerSample / 8;
}
function pageDataBytes(p) {
  return p.width * p.height * p.samplesPerPixel * (p.bitsPerSample / 8);
}
var TiffFile = class _TiffFile {
  /** Name used in error messages. */
  name;
  littleEndian;
  bigTiff;
  /** File size in bytes. */
  size;
  source;
  /** Known IFD offsets, in chain order. */
  ifdOffsets;
  ifdSeen;
  chainEnded = false;
  /** Tail of the serialized IFD walk (see walkStep). */
  walkTail = Promise.resolve();
  /** Evenly spaced IFDs: offset(k) = base + k * stride, for k < count. */
  predicted = null;
  /** Computed pages: page k = page 0 with data shifted by k * pageBytes. */
  virtual = null;
  /** Index of the first page whose dimensions differ from page 0's. */
  firstMismatch = null;
  page0Signature = null;
  window = null;
  chunk = 4096;
  /** Reads of the source made for IFDs, and those made to count pages. */
  ifdReads = 0;
  countReads = 0;
  pageCache = /* @__PURE__ */ new Map();
  descRead = /* @__PURE__ */ new Set();
  constructor(source, name, littleEndian, bigTiff, size, firstIfd) {
    this.source = source;
    this.name = name;
    this.littleEndian = littleEndian;
    this.bigTiff = bigTiff;
    this.size = size;
    this.ifdOffsets = [firstIfd];
    this.ifdSeen = /* @__PURE__ */ new Set([firstIfd]);
  }
  /**
   * Open a TIFF: reads and validates the header only.
   *
   * @throws TiffFormatError if the bytes are not a TIFF.
   */
  static async open(source, options = {}) {
    const name = options.name ?? "TIFF";
    const size = await source.size();
    const head = await source.read(0, 16);
    if (head.length < 8) {
      throw new TiffFormatError(`"${name}" is too small to be a TIFF file.`);
    }
    let le;
    if (head[0] === 73 && head[1] === 73) le = true;
    else if (head[0] === 77 && head[1] === 77) le = false;
    else throw new TiffFormatError(`"${name}" is not a TIFF file.`);
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const magic = dv.getUint16(2, le);
    let big = false;
    let first;
    if (magic === 42) {
      first = dv.getUint32(4, le);
    } else if (magic === 43) {
      if (head.length < 16 || dv.getUint16(4, le) !== 8) {
        throw new TiffFormatError(`"${name}" has an invalid BigTIFF header.`);
      }
      big = true;
      first = Number(dv.getBigUint64(8, le));
    } else {
      throw new TiffFormatError(`"${name}" is not a TIFF file.`);
    }
    if (first <= 0 || first >= size) {
      throw new TiffFormatError(`"${name}" has no image directory.`);
    }
    return new _TiffFile(source, name, le, big, size, first);
  }
  /** Release the byte source. */
  close() {
    this.window = null;
    this.pageCache.clear();
    this.source.close();
  }
  /** Read raw bytes (used for page data). */
  read(offset, length) {
    return this.source.read(offset, length);
  }
  // ---------------------------------------------------------------------------
  // IFD walking
  // ---------------------------------------------------------------------------
  /** Bytes at `[offset, offset + length)` through the adaptive IFD window. */
  async windowRead(offset, length) {
    const w = this.window;
    if (w && offset >= w.start && offset + length <= w.start + w.bytes.length) {
      return w.bytes.subarray(offset - w.start, offset - w.start + length);
    }
    const len = Math.min(Math.max(length, this.chunk), this.size - offset);
    this.ifdReads++;
    const bytes = await this.source.read(offset, len);
    this.window = { start: offset, bytes };
    if (bytes.length < length) {
      throw new TiffFormatError(
        `"${this.name}" is truncated (IFD at ${offset} runs past the end).`
      );
    }
    return bytes.subarray(0, length);
  }
  async parseIfd(offset) {
    if (offset <= 0 || offset >= this.size) {
      throw new TiffFormatError(
        `"${this.name}" has an IFD offset (${offset}) outside the file.`
      );
    }
    const le = this.littleEndian;
    const countSize = this.bigTiff ? 8 : 2;
    const entrySize = this.bigTiff ? 20 : 12;
    const fieldSize = this.bigTiff ? 8 : 4;
    const head = await this.windowRead(offset, countSize);
    const hdv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const n = this.bigTiff ? Number(hdv.getBigUint64(0, le)) : hdv.getUint16(0, le);
    if (n === 0 || n > 4096) {
      throw new TiffFormatError(
        `"${this.name}" has a corrupt IFD at ${offset} (${n} entries).`
      );
    }
    const total = countSize + n * entrySize + fieldSize;
    const bytes = await this.windowRead(offset, total);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const entries = /* @__PURE__ */ new Map();
    for (let i = 0; i < n; i++) {
      const p = countSize + i * entrySize;
      const tag = dv.getUint16(p, le);
      const type = dv.getUint16(p + 2, le);
      const count = this.bigTiff ? Number(dv.getBigUint64(p + 4, le)) : dv.getUint32(p + 4, le);
      const valuePos = p + (this.bigTiff ? 12 : 8);
      const typeSize = TYPE_SIZES[type];
      if (!typeSize) continue;
      const nbytes = typeSize * count;
      if (nbytes <= fieldSize) {
        entries.set(tag, {
          tag,
          type,
          count,
          valueOffset: 0,
          inline: bytes.slice(valuePos, valuePos + nbytes)
        });
      } else {
        const valueOffset = this.bigTiff ? Number(dv.getBigUint64(valuePos, le)) : dv.getUint32(valuePos, le);
        entries.set(tag, { tag, type, count, valueOffset, inline: null });
      }
    }
    const nextPos = countSize + n * entrySize;
    const next = this.bigTiff ? Number(dv.getBigUint64(nextPos, le)) : dv.getUint32(nextPos, le);
    return { offset, entries, next };
  }
  /**
   * Width/height/samples/sample-type key of an IFD from its inline values
   * (out-of-line values, e.g. BitsPerSample of RGB pages, count as -1).
   */
  signature(ifd) {
    const inl = (tag, fallback = -1) => {
      const e = ifd.entries.get(tag);
      if (!e) return fallback;
      if (!e.inline || e.count < 1) return -1;
      return this.decodeNumbers(e.type, e.inline, 1)[0] ?? -1;
    };
    const spp = inl(TAG.SamplesPerPixel, 1);
    const bits = inl(TAG.BitsPerSample, 1);
    const fmt = inl(TAG.SampleFormat, 1);
    return `${inl(TAG.ImageWidth)}x${inl(TAG.ImageLength)}x${spp}:${bits}:${fmt}`;
  }
  /** Record page `index`'s signature against page 0 (for series runs). */
  noteSignature(index, ifd) {
    const sig = this.signature(ifd);
    if (index === 0) this.page0Signature = sig;
    else if (this.firstMismatch === null && this.page0Signature !== null && sig !== this.page0Signature) {
      this.firstMismatch = index;
    }
  }
  /**
   * Walk one step down the chain. Returns false at the end of the chain.
   *
   * Steps are serialized: concurrent page lookups each await the step in
   * flight before starting their own, so two lookups never parse the same
   * IFD and mistake its `next` (already recorded by the other) for a cycle.
   */
  walkStep() {
    const step = this.walkTail.then(() => this.walkStepNow());
    this.walkTail = step.catch(() => void 0);
    return step;
  }
  async walkStepNow() {
    if (this.chainEnded) return false;
    const offs = this.ifdOffsets;
    const k = offs.length - 1;
    const offset = offs[k];
    const ifd = await this.parseIfd(offset);
    if (this.ifdOffsets !== offs || offs.length - 1 !== k) {
      return !this.chainEnded;
    }
    this.noteSignature(k, ifd);
    const next = ifd.next;
    const w = this.window;
    const inWindow = w !== null && next >= w.start && next < w.start + w.bytes.length;
    if (inWindow || next > offset && next - offset <= 4096) {
      this.chunk = Math.min(this.chunk * 4, 1 << 20);
    } else {
      this.chunk = 4096;
    }
    if (next === 0 || next >= this.size) {
      this.chainEnded = true;
      return false;
    }
    if (this.ifdSeen.has(next)) {
      throw new TiffFormatError(`"${this.name}" has a cyclic IFD chain.`);
    }
    this.ifdSeen.add(next);
    this.ifdOffsets.push(next);
    return true;
  }
  /** Offset of IFD `index`, walking the chain as needed; null past the end. */
  async ifdOffset(index) {
    for (; ; ) {
      if (this.predicted) {
        return index < this.predicted.count ? this.predicted.base + index * this.predicted.stride : null;
      }
      if (index < this.ifdOffsets.length) return this.ifdOffsets[index];
      if (!await this.walkStep() && !this.predicted) return null;
    }
  }
  /**
   * Try to predict the page count of evenly spaced IFDs from the first few
   * (constant stride, same entry count): probe the predicted last IFD (its
   * `next` must be 0) and one in the middle. On success the remaining chain
   * is never walked.
   */
  async tryPredict() {
    const offs = this.ifdOffsets;
    if (offs.length < 4) return false;
    const base = offs[0];
    const stride = offs[1] - offs[0];
    if (stride <= 4096) return false;
    for (let i = 2; i < offs.length; i++) {
      if (offs[i] - offs[i - 1] !== stride) return false;
    }
    const first = await this.parseIfd(base);
    const entryCount = first.entries.size;
    const ifdBytes = (this.bigTiff ? 16 : 6) + entryCount * (this.bigTiff ? 20 : 12);
    const kmax = Math.floor((this.size - ifdBytes - base) / stride);
    if (kmax < offs.length) return false;
    const check = async (k, wantNext) => {
      try {
        const ifd = await this.parseIfd(base + k * stride);
        if (ifd.entries.size !== entryCount) return false;
        if (this.signature(ifd) !== this.page0Signature) return false;
        return wantNext === null || ifd.next === wantNext;
      } catch {
        return false;
      }
    };
    let last = -1;
    for (let k = kmax; k >= Math.max(offs.length, kmax - 2); k--) {
      if (await check(k, 0)) {
        last = k;
        break;
      }
    }
    if (last < 0) return false;
    const mid = Math.floor(last / 2);
    if (mid >= offs.length && !await check(mid, base + (mid + 1) * stride)) {
      return false;
    }
    if (!await check(last - 1, base + last * stride)) return false;
    this.predicted = { base, stride, count: last + 1, entryCount };
    this.chainEnded = true;
    return true;
  }
  /** Drop a failed stride prediction and fall back to walking the chain. */
  dropPrediction() {
    this.predicted = null;
    this.chainEnded = false;
    this.ifdOffsets = this.ifdOffsets.slice(0, 4);
    this.ifdSeen = new Set(this.ifdOffsets);
  }
  /**
   * Declare pages `0..count-1` as one contiguous, uncompressed block starting
   * at page 0's data (page k's data = page 0's shifted by `k * pageBytes`).
   * Used for ImageJ stacks (`images=N`, possibly with only the first IFD) and
   * tifffile contiguous series. Returns false (and changes nothing) when page
   * 0 is not a single contiguous uncompressed block or the file is too short.
   */
  async setContiguousPages(count) {
    if (count < 1 || count > await this.contiguousCapacity()) return false;
    const p0 = await this.page(0);
    this.virtual = { pageBytes: pageDataBytes(p0), count };
    return true;
  }
  /**
   * How many pages the file has room for if they follow page 0's data
   * back-to-back; 0 when page 0 is not one contiguous uncompressed block.
   */
  async contiguousCapacity() {
    const p0 = await this.page(0);
    if (p0?.compression !== 1 || p0.tiled) return 0;
    const pageBytes = pageDataBytes(p0);
    let pos = p0.offsets[0];
    let total = 0;
    for (let i = 0; i < p0.offsets.length; i++) {
      if (p0.offsets[i] !== pos) return 0;
      pos += p0.byteCounts[i];
      total += p0.byteCounts[i];
    }
    if (total !== pageBytes) return 0;
    return Math.max(0, Math.floor((this.size - p0.offsets[0]) / pageBytes));
  }
  /**
   * Whether the file lists pages `0..count-1` with contiguous data (see
   * {@link lastContiguousIfd}).
   */
  async listsContiguousPages(count) {
    return await this.lastContiguousIfd(count) !== null;
  }
  /**
   * Whether a page like page 0 follows the contiguous pages `0..count-1`; null
   * when the file does not list those (see {@link listsContiguousPages}).
   */
  async contiguousPagesContinue(count) {
    if (await this.contiguousCapacity() < count) return null;
    const last = await this.lastContiguousIfd(count);
    if (!last) return null;
    if (last.next === 0 || last.next >= this.size) return false;
    try {
      const next = await this.parseIfd(last.next);
      return this.signature(next) === this.page0Signature;
    } catch {
      return false;
    }
  }
  /**
   * The IFD of page `count - 1` of a series with contiguous data, found without
   * walking to it: IFDs of such a series are evenly spaced after page 0's, so
   * the last one's place is predicted, and it must point at the last page's
   * data. Null when it is not there.
   */
  async lastContiguousIfd(count) {
    const p0 = await this.page(0);
    const ifd1 = await this.ifdOffset(1);
    if (!p0 || ifd1 === null) return null;
    const ifd2 = count > 2 ? await this.ifdOffset(2) : ifd1;
    if (ifd2 === null) return null;
    try {
      const at = ifd1 + (count - 2) * (ifd2 - ifd1);
      const ifd = await this.parseIfd(at);
      if (this.signature(ifd) !== this.page0Signature) return null;
      const offsets = await this.numbers(ifd, TAG.StripOffsets);
      const want = p0.offsets[0] + (count - 1) * pageDataBytes(p0);
      return offsets?.[0] === want ? ifd : null;
    } catch {
      return null;
    }
  }
  /** Whether {@link setContiguousPages} is in effect. */
  get contiguous() {
    return this.virtual !== null;
  }
  /**
   * Total number of pages. Uses computed/predicted counts when available;
   * otherwise walks the IFD chain (with adaptive windowed reads).
   */
  async pageCount() {
    return await this.pageCountWithin(Infinity);
  }
  /**
   * {@link pageCount} if it can be found in about `maxReads` reads of the
   * source, including those that earlier calls made for it, else null. (Reads, not IFDs: a compact IFD table of thousands of
   * pages takes a few, IFDs spread among the image data one each.)
   */
  async pageCountWithin(maxReads) {
    if (this.virtual) return this.virtual.count;
    if (this.predicted) return this.predicted.count;
    while (!this.chainEnded) {
      if (this.countReads >= maxReads) return null;
      const before = this.ifdReads;
      const more = await this.walkStep();
      this.countReads += this.ifdReads - before;
      if (!more) break;
      if (this.ifdOffsets.length === 4 && await this.tryPredict()) {
        return this.predicted.count;
      }
    }
    const late = this.predicted;
    if (late) return late.count;
    return this.ifdOffsets.length;
  }
  /**
   * Number of leading pages with the same width/height/samples as page 0
   * (the first "series" of a generic file). Walks the chain like
   * {@link pageCount}; with a stride prediction, spot-checked pages share
   * page 0's dimensions, so all pages count.
   */
  async uniformRunLength() {
    return await this.uniformRunWithin(Infinity);
  }
  /** {@link uniformRunLength} within `maxReads` (see {@link pageCountWithin}). */
  async uniformRunWithin(maxReads) {
    const n = await this.pageCountWithin(maxReads);
    if (this.predicted || this.virtual) return n;
    return this.firstMismatch ?? n;
  }
  /** Whether a page exists at `index` (walks at most to it). */
  async hasPage(index) {
    if (index < 0) return false;
    if (this.virtual) return index < this.virtual.count;
    return await this.ifdOffset(index) !== null;
  }
  // ---------------------------------------------------------------------------
  // Tag values
  // ---------------------------------------------------------------------------
  decodeNumbers(type, bytes, count) {
    const le = this.littleEndian;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
      switch (type) {
        case 1:
        case 2:
        case 7:
          out[i] = dv.getUint8(i);
          break;
        case 6:
          out[i] = dv.getInt8(i);
          break;
        case 3:
          out[i] = dv.getUint16(i * 2, le);
          break;
        case 8:
          out[i] = dv.getInt16(i * 2, le);
          break;
        case 4:
        case 13:
          out[i] = dv.getUint32(i * 4, le);
          break;
        case 9:
          out[i] = dv.getInt32(i * 4, le);
          break;
        case 5: {
          const d = dv.getUint32(i * 8 + 4, le);
          out[i] = d ? dv.getUint32(i * 8, le) / d : 0;
          break;
        }
        case 10: {
          const d = dv.getInt32(i * 8 + 4, le);
          out[i] = d ? dv.getInt32(i * 8, le) / d : 0;
          break;
        }
        case 11:
          out[i] = dv.getFloat32(i * 4, le);
          break;
        case 12:
          out[i] = dv.getFloat64(i * 8, le);
          break;
        case 16:
        case 18:
          out[i] = Number(dv.getBigUint64(i * 8, le));
          break;
        case 17:
          out[i] = Number(dv.getBigInt64(i * 8, le));
          break;
        default:
          out[i] = 0;
      }
    }
    return out;
  }
  async entryBytes(e) {
    if (e.inline) return e.inline;
    const n = TYPE_SIZES[e.type] * e.count;
    if (e.valueOffset + n > this.size) {
      throw new TiffFormatError(
        `"${this.name}" is truncated or corrupt (tag ${e.tag} lists ${e.count} values that run past the end of the file).`
      );
    }
    const bytes = await this.source.read(e.valueOffset, n);
    if (bytes.length < n) {
      throw new TiffFormatError(
        `"${this.name}" is truncated (tag ${e.tag} values run past the end).`
      );
    }
    return bytes;
  }
  async numbers(ifd, tag) {
    const e = ifd.entries.get(tag);
    if (!e) return void 0;
    return this.decodeNumbers(e.type, await this.entryBytes(e), e.count);
  }
  async number(ifd, tag, fallback) {
    const v = await this.numbers(ifd, tag);
    return v && v.length > 0 ? v[0] : fallback;
  }
  async string(ifd, tag) {
    const e = ifd.entries.get(tag);
    if (!e) return void 0;
    const bytes = await this.entryBytes(e);
    let end = bytes.length;
    while (end > 0 && bytes[end - 1] === 0) end--;
    const body = bytes.subarray(0, end);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(body);
    } catch {
      return new TextDecoder("latin1").decode(body);
    }
  }
  // ---------------------------------------------------------------------------
  // Pages
  // ---------------------------------------------------------------------------
  async resolvePage(index, ifd, withDescription) {
    const width = await this.number(ifd, TAG.ImageWidth, 0);
    const height = await this.number(ifd, TAG.ImageLength, 0);
    if (!(Number.isInteger(width) && width > 0) || !(Number.isInteger(height) && height > 0)) {
      throw new TiffFormatError(
        `"${this.name}" page ${index} has no image dimensions.`
      );
    }
    const spp = await this.number(ifd, TAG.SamplesPerPixel, 1);
    if (!(Number.isInteger(spp) && spp > 0)) {
      throw new TiffFormatError(
        `"${this.name}" page ${index} has ${spp} samples per pixel.`
      );
    }
    const bpsList = await this.numbers(ifd, TAG.BitsPerSample) ?? [1];
    const bits = bpsList[0];
    if (bpsList.some((b) => b !== bits)) {
      throw new UnsupportedTiffError(
        "bitsPerSample",
        bpsList.join(","),
        `(mixed per-sample bit depths) in page ${index}`
      );
    }
    const fmtList = await this.numbers(ifd, TAG.SampleFormat) ?? [1];
    const sampleFormat = fmtList[0];
    const compression = await this.number(ifd, TAG.Compression, 1);
    const photometric = await this.number(
      ifd,
      TAG.Photometric,
      spp >= 3 ? 2 : 1
    );
    const planarConfig = await this.number(ifd, TAG.PlanarConfig, 1);
    const predictor = await this.number(ifd, TAG.Predictor, 1);
    const fillOrder = await this.number(ifd, TAG.FillOrder, 1);
    const tiled = ifd.entries.has(TAG.TileWidth);
    let rowsPerStrip = await this.number(ifd, TAG.RowsPerStrip, height);
    if (!Number.isInteger(rowsPerStrip)) {
      throw new TiffFormatError(
        `"${this.name}" page ${index} has ${rowsPerStrip} rows per strip.`
      );
    }
    if (rowsPerStrip <= 0 || rowsPerStrip > height) rowsPerStrip = height;
    const tileWidth = tiled ? await this.number(ifd, TAG.TileWidth, 0) : 0;
    const tileLength = tiled ? await this.number(ifd, TAG.TileLength, 0) : 0;
    const offsets = await this.numbers(ifd, tiled ? TAG.TileOffsets : TAG.StripOffsets) ?? [];
    let byteCounts = await this.numbers(
      ifd,
      tiled ? TAG.TileByteCounts : TAG.StripByteCounts
    );
    const colormap = photometric === 3 ? Uint16Array.from(await this.numbers(ifd, TAG.ColorMap) ?? []) : null;
    const extraSamples = await this.numbers(ifd, TAG.ExtraSamples) ?? [];
    const description = withDescription ? await this.string(ifd, TAG.ImageDescription) : void 0;
    if (![1, 5, 8, 32946, 32773].includes(compression)) {
      throw new UnsupportedTiffError(
        "compression",
        compression,
        `in page ${index} of "${this.name}"`
      );
    }
    if (![0, 1, 2, 3].includes(photometric)) {
      const names = {
        4: "transparency mask",
        5: "CMYK/separated",
        6: "YCbCr",
        8: "CIELab",
        9: "ICCLab",
        10: "ITULab",
        32803: "CFA (raw Bayer)",
        32844: "LogL",
        32845: "LogLuv",
        34892: "LinearRaw"
      };
      throw new UnsupportedTiffError(
        "photometric",
        names[photometric] ? `${names[photometric]} (${photometric})` : photometric,
        `in page ${index} of "${this.name}"`
      );
    }
    if (fillOrder === 2) {
      throw new UnsupportedTiffError(
        "fillOrder",
        2,
        `(bit-reversed bytes) in page ${index} of "${this.name}"`
      );
    }
    if (bits % 8 !== 0) {
      throw new UnsupportedTiffError(
        "bitsPerSample",
        bits,
        `in page ${index} of "${this.name}"`
      );
    }
    const stored = storedDtypeOf(sampleFormat, bits, index);
    if (photometric === 3 && stored !== "uint8" && stored !== "uint16") {
      throw new UnsupportedTiffError(
        "bitsPerSample",
        bits,
        `(palette images must be 8- or 16-bit) in page ${index}`
      );
    }
    const paletteSize = 3 * 2 ** bits;
    if (colormap && colormap.length < paletteSize) {
      throw new TiffFormatError(
        `"${this.name}" page ${index} is a palette image, but ` + (colormap.length === 0 ? "it has no ColorMap." : `its ColorMap has ${colormap.length} of ${paletteSize} values.`)
      );
    }
    if (photometric === 2 && spp < 3) {
      throw new UnsupportedTiffError(
        "layout",
        `RGB with ${spp} sample(s)`,
        `in page ${index}`
      );
    }
    if (![1, 2, 3].includes(predictor)) {
      throw new UnsupportedTiffError(
        "layout",
        `predictor ${predictor}`,
        `in page ${index}`
      );
    }
    if (tiled && !(Number.isInteger(tileWidth) && tileWidth > 0 && Number.isInteger(tileLength) && tileLength > 0)) {
      throw new TiffFormatError(`"${this.name}" page ${index} has bad tiles.`);
    }
    if (!byteCounts) {
      if (compression !== 1) {
        throw new TiffFormatError(
          `"${this.name}" page ${index} has no strip/tile byte counts.`
        );
      }
      const perPixel = (planarConfig === 2 ? 1 : spp) * (bits / 8);
      byteCounts = offsets.map((_, i) => {
        if (tiled) return tileWidth * tileLength * perPixel;
        const strip = i % Math.ceil(height / rowsPerStrip);
        const rows = Math.min(rowsPerStrip, height - strip * rowsPerStrip);
        return rows * width * perPixel;
      });
    }
    const decodedPer = stored === "float16" ? 4 : bits / 8;
    const pageBytes = width * height * Math.max(4, spp * decodedPer);
    const chunkBytes = tiled ? tileWidth * tileLength * (planarConfig === 2 ? 1 : spp) * decodedPer : 0;
    if (pageBytes > MAX_PAGE_BYTES || chunkBytes > MAX_PAGE_BYTES) {
      throw new TiffFormatError(
        `"${this.name}" page ${index} is ${width} x ${height} with ${spp} sample(s) of ${bits} bits${tiled ? ` (tiles ${tileWidth} x ${tileLength})` : ""}: over the reader's limit of ${MAX_PAGE_BYTES} bytes per decoded page or tile (corrupt file?).`
      );
    }
    if (compression === 1 && width * height * spp * (bits / 8) > this.size) {
      throw new TiffFormatError(
        `"${this.name}" page ${index} is ${width} x ${height} with ${spp} uncompressed sample(s) of ${bits} bits, more data than the whole file holds (${this.size} bytes): the file is corrupt.`
      );
    }
    return {
      index,
      width,
      height,
      samplesPerPixel: spp,
      bitsPerSample: bits,
      sampleFormat,
      compression,
      photometric,
      planarConfig,
      predictor,
      rowsPerStrip,
      tiled,
      tileWidth,
      tileLength,
      offsets,
      byteCounts,
      colormap,
      extraSamples,
      dtype: stored === "float16" ? "float32" : stored,
      description
    };
  }
  /**
   * Resolve page `index` (tags only, no pixel data). `null` past the last
   * page.
   *
   * @param withDescription Also read the ImageDescription (tag 270).
   */
  async page(index, withDescription = false) {
    if (index < 0) return null;
    const cached = this.pageCache.get(index);
    if (cached && (!withDescription || this.descRead.has(index))) {
      return cached;
    }
    if (this.virtual && index > 0) {
      if (index >= this.virtual.count) return null;
      const p0 = await this.page(0);
      const shift = index * this.virtual.pageBytes;
      const page2 = {
        ...p0,
        index,
        offsets: p0.offsets.map((o) => o + shift),
        description: void 0
      };
      return this.cachePage(page2);
    }
    const offset = await this.ifdOffset(index);
    if (offset === null) return null;
    const ifd = await this.parseIfd(offset);
    if (this.predicted) {
      const want = index === this.predicted.count - 1 ? 0 : this.predicted.base + (index + 1) * this.predicted.stride;
      if (ifd.entries.size !== this.predicted.entryCount || ifd.next !== want) {
        this.dropPrediction();
        return this.page(index, withDescription);
      }
    }
    if (index === 0) this.noteSignature(0, ifd);
    const page = await this.resolvePage(index, ifd, withDescription);
    if (withDescription) this.descRead.add(index);
    return this.cachePage(page);
  }
  cachePage(page) {
    this.pageCache.delete(page.index);
    this.pageCache.set(page.index, page);
    if (this.pageCache.size > 256) {
      for (const key of this.pageCache.keys()) {
        if (key !== 0) {
          this.pageCache.delete(key);
          break;
        }
      }
    }
    return page;
  }
  /**
   * Decode page `index` to chunky (HWS) samples in native units. Planar data
   * is interleaved; palette indices and MinIsWhite values are returned as
   * stored. `null` past the last page or when `signal` aborts.
   */
  async readPage(index, signal) {
    const page = await this.page(index);
    if (!page || signal?.aborted) return null;
    return this.decodePage(page, signal);
  }
  /** Decode a resolved page (see {@link readPage}). */
  async decodePage(page, signal) {
    const W = page.width;
    const H = page.height;
    const S = page.samplesPerPixel;
    const stored = storedDtypeOf(page.sampleFormat, page.bitsPerSample, 0);
    const bytesPer = bytesPerStored(stored);
    const planes = page.planarConfig === 2 ? S : 1;
    const spc = page.planarConfig === 2 ? 1 : S;
    const chunkW = page.tiled ? page.tileWidth : W;
    const chunkH = page.tiled ? page.tileLength : page.rowsPerStrip;
    const across = page.tiled ? Math.ceil(W / chunkW) : 1;
    const down = Math.ceil(H / chunkH);
    const perPlane = across * down;
    const total = perPlane * planes;
    if (page.offsets.length < total || page.byteCounts.length < total) {
      throw new TiffFormatError(
        `"${this.name}" page ${page.index} lists ${page.offsets.length} strips/tiles; ${total} expected.`
      );
    }
    const fullChunk = chunkH * chunkW * spc * bytesPer;
    const counts = this.dataRanges(page, total, fullChunk, (ci) => {
      const row = Math.floor(ci % perPlane / across);
      const rows = page.tiled ? chunkH : Math.min(chunkH, H - row * chunkH);
      return rows * chunkW * spc * bytesPer;
    });
    const chunks = await this.readChunks(page, counts, signal);
    if (!chunks) return null;
    const out = allocPixels(page.dtype, W * H * S);
    for (let p = 0; p < planes; p++) {
      for (let j = 0; j < perPlane; j++) {
        const ci = p * perPlane + j;
        const cy = Math.floor(j / across);
        const cx = j % across;
        const y0 = cy * chunkH;
        const x0 = cx * chunkW;
        const rows = page.tiled ? chunkH : Math.min(chunkH, H - y0);
        const cols = chunkW;
        const n = rows * cols * spc;
        const expected = n * bytesPer;
        const src = chunks[ci];
        if (src.length === 0) continue;
        const raw = decompress(page.compression, src, expected, fullChunk);
        let vals;
        if (page.predictor === 3) {
          if (page.sampleFormat !== 3) {
            throw new UnsupportedTiffError(
              "layout",
              "predictor 3 on integer samples",
              `in page ${page.index}`
            );
          }
          const be = undoFloatPredictor(
            raw === src ? raw.slice() : raw,
            rows,
            cols,
            spc,
            bytesPer
          );
          vals = bytesToTyped(be, stored, false, n);
        } else {
          vals = bytesToTyped(raw, stored, this.littleEndian, n);
          if (page.predictor === 2) {
            undoHorizontalPredictor(unsignedView(vals), rows, cols, spc);
          }
        }
        if (stored === "float16") vals = halfToFloat(vals);
        const xCount = Math.min(cols, W - x0);
        for (let r = 0; r < rows; r++) {
          const y = y0 + r;
          if (y >= H) break;
          if (planes === 1) {
            const s0 = r * cols * S;
            out.set(
              vals.subarray(s0, s0 + xCount * S),
              (y * W + x0) * S
            );
          } else {
            const rowBase = r * cols;
            const dstBase = (y * W + x0) * S + p;
            for (let x = 0; x < xCount; x++) {
              out[dstBase + x * S] = vals[rowBase + x];
            }
          }
        }
      }
    }
    return { data: out, width: W, height: H, samples: S, dtype: page.dtype };
  }
  /**
   * Bytes to read for each of a page's `total` strips/tiles (0 for one stored
   * without data), after checking that they lie inside the file and can hold
   * the `expected(i)` bytes of pixels they should.
   *
   * @param fullChunk Pixel bytes of a whole strip/tile (the last strip of a
   *   page may be shorter, but hold a whole one).
   */
  dataRanges(page, total, fullChunk, expected) {
    const counts = new Array(total);
    for (let i = 0; i < total; i++) {
      let count = page.byteCounts[i];
      const at = page.offsets[i];
      const want = expected(i);
      if (count === 0) {
        counts[i] = 0;
        continue;
      }
      count = Math.min(
        count,
        page.compression === 1 ? want : 2 * fullChunk + 65536
      );
      if (!(count > 0 && at >= 0 && at + count <= this.size)) {
        throw new TiffFormatError(
          `"${this.name}" is truncated or corrupt: page ${page.index}'s pixels (${count} bytes at ${at}) run past the end of the file (${this.size} bytes).`
        );
      }
      if (page.compression !== 1 && want > maxDecodedBytes(page.compression, count)) {
        throw new TiffFormatError(
          `"${this.name}" page ${page.index}: strip or tile ${i} has ${count} compressed bytes, too few for the ${want} bytes of pixels it should hold: the file is corrupt or truncated.`
        );
      }
      counts[i] = count;
    }
    return counts;
  }
  /** Read the stored bytes of every strip/tile, merging adjacent ones. */
  async readChunks(page, counts, signal) {
    const total = counts.length;
    const order = Array.from({ length: total }, (_, i2) => i2).sort(
      (a, b) => page.offsets[a] - page.offsets[b]
    );
    const out = new Array(total);
    const MAX_SPAN = 64 * 1024 * 1024;
    let i = 0;
    while (i < order.length) {
      if (signal?.aborted) return null;
      const startIdx = order[i];
      const start = page.offsets[startIdx];
      let end = start + counts[startIdx];
      let j = i + 1;
      while (j < order.length) {
        const k = order[j];
        const o = page.offsets[k];
        const e = o + counts[k];
        if (o > end || e - start > MAX_SPAN) break;
        end = Math.max(end, e);
        j++;
      }
      const span = end > start ? await this.source.read(start, end - start) : null;
      if (span && span.length < end - start) {
        throw new TiffFormatError(
          `"${this.name}" is truncated: page ${page.index}'s pixels end after ${span.length} of ${end - start} bytes at ${start}.`
        );
      }
      for (let m = i; m < j; m++) {
        const k = order[m];
        const count = counts[k];
        if (!span || count === 0) {
          out[k] = new Uint8Array(0);
          continue;
        }
        const rel = page.offsets[k] - start;
        out[k] = span.subarray(rel, Math.min(span.length, rel + count));
      }
      i = j;
    }
    return out;
  }
};
function isTiffBytes(bytes) {
  if (bytes.length < 4) return false;
  const le = bytes[0] === 73 && bytes[1] === 73;
  const be = bytes[0] === 77 && bytes[1] === 77;
  if (le) return (bytes[2] === 42 || bytes[2] === 43) && bytes[3] === 0;
  if (be) return bytes[2] === 0 && (bytes[3] === 42 || bytes[3] === 43);
  return false;
}

// src/video/backend.ts
function isRangeSource(source) {
  return typeof source === "object" && source !== null && typeof source.size === "number" && typeof source.readRange === "function";
}

// src/video/byte-source.ts
var BlobByteSource = class {
  blob;
  constructor(blob) {
    this.blob = blob;
  }
  async size() {
    return this.blob.size;
  }
  async read(offset, length) {
    const end = Math.min(offset + length, this.blob.size);
    if (end <= offset) return new Uint8Array(0);
    const buf = await this.blob.slice(offset, end).arrayBuffer();
    return new Uint8Array(buf);
  }
  close() {
  }
};
var MemoryByteSource = class {
  constructor(bytes) {
    this.bytes = bytes;
  }
  async size() {
    return this.bytes.length;
  }
  async read(offset, length) {
    const end = Math.min(offset + length, this.bytes.length);
    if (end <= offset) return new Uint8Array(0);
    return this.bytes.subarray(offset, end);
  }
  close() {
  }
};
var RangeByteSource = class {
  src;
  constructor(src) {
    this.src = src;
  }
  async size() {
    return this.src.size;
  }
  async read(offset, length) {
    const end = Math.min(offset + length, this.src.size);
    if (end <= offset) return new Uint8Array(0);
    return this.src.readRange(offset, end - offset);
  }
  close() {
    this.src.close?.();
  }
};
function parseContentRange(value) {
  const m = value?.match(/^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i);
  if (!m) return null;
  return {
    start: Number(m[1]),
    end: Number(m[2]),
    total: m[3] === "*" ? null : Number(m[3])
  };
}
var UrlByteSource = class _UrlByteSource {
  constructor(url, headers, total, blob) {
    this.url = url;
    this.headers = headers;
    this.total = total;
    this.blob = blob;
  }
  /** Probe the server and build a source. Throws `RemoteIOError` on HTTP errors. */
  static async open(url, headers = {}) {
    const probe = await fetchRetrying(url, {
      headers: { ...identityHeaders(headers), Range: "bytes=0-0" }
    });
    _UrlByteSource.checkResponse(probe, url);
    if (probe.status === 206) {
      const range = parseContentRange(probe.headers.get("Content-Range"));
      await probe.arrayBuffer().catch(() => void 0);
      if (range && range.start === 0 && range.total !== null) {
        return new _UrlByteSource(url, headers, range.total, null);
      }
      return _UrlByteSource.download(url, headers);
    }
    const blob = await probe.blob();
    return new _UrlByteSource(url, headers, blob.size, blob);
  }
  /** Download the whole file (no `Range`) and serve it from memory. */
  static async download(url, headers) {
    const response = await fetchRetrying(url, {
      headers: identityHeaders(headers)
    });
    _UrlByteSource.checkResponse(response, url);
    if (response.status !== 200) {
      throw new RemoteIOError({
        message: "the server answers with parts of the file but not its size (Content-Range is missing or, for a cross-origin server, not in Access-Control-Expose-Headers), and did not send the whole file",
        url,
        status: response.status
      });
    }
    const blob = await response.blob();
    return new _UrlByteSource(url, headers, blob.size, blob);
  }
  /** Throw for an HTTP error or an HTML page instead of the file. */
  static checkResponse(response, url) {
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.startsWith("text/html")) {
      throw new Error(
        `Expected binary data for "${url}" but received ${contentType}.`
      );
    }
    if (!response.ok) {
      throw new RemoteIOError({
        message: statusToMessage(response.status),
        url,
        status: response.status
      });
    }
  }
  async size() {
    return this.total;
  }
  async read(offset, length) {
    const end = Math.min(offset + length, this.total);
    if (end <= offset) return new Uint8Array(0);
    if (this.blob) return _UrlByteSource.slice(this.blob, offset, end);
    const response = await fetchRetrying(this.url, {
      headers: {
        ...identityHeaders(this.headers),
        Range: `bytes=${offset}-${end - 1}`
      }
    });
    const fail = (message) => {
      throw new RemoteIOError({
        message,
        url: this.url,
        status: response.status
      });
    };
    if (!response.ok) fail(statusToMessage(response.status));
    const request = `bytes ${offset}-${end - 1} of ${this.total}`;
    if (response.status === 206) {
      const header = response.headers.get("Content-Range");
      const range = parseContentRange(header);
      if (range && (range.start !== offset || range.total !== null && range.total !== this.total)) {
        fail(`the server sent "${header}" for ${request}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length !== end - offset) {
        fail(`the server sent ${bytes.length} bytes for ${request}`);
      }
      return bytes;
    }
    const blob = await response.blob();
    if (blob.size !== this.total) {
      fail(`the server sent ${blob.size} bytes for ${request}`);
    }
    this.blob = blob;
    return _UrlByteSource.slice(blob, offset, end);
  }
  static async slice(blob, start, end) {
    return new Uint8Array(await blob.slice(start, end).arrayBuffer());
  }
  close() {
  }
};
var fileByteSourceFactory = null;
function setFileByteSourceFactory(factory) {
  fileByteSourceFactory = factory;
}
function hasFileByteSourceFactory() {
  return fileByteSourceFactory !== null;
}
function createFileByteSource(path) {
  if (!fileByteSourceFactory) {
    throw new Error(
      `Reading "${path}" from a path requires the Node entry point (\`@talmolab/sleap-io.js\`) or a registered byte source (setFileByteSourceFactory). In the browser, pass a File/Blob or a RangeSource instead.`
    );
  }
  return fileByteSourceFactory(path);
}
function isByteSource(value) {
  return typeof value === "object" && value !== null && typeof value.read === "function" && typeof value.size === "function" && typeof value.close === "function";
}
async function openByteSource(input, opts = {}) {
  if (isByteSource(input)) return input;
  if (isRangeSource(input)) return new RangeByteSource(input);
  if (typeof Blob !== "undefined" && input instanceof Blob) {
    return new BlobByteSource(input);
  }
  const path = input;
  if (opts.isUrl) return UrlByteSource.open(path, opts.headers ?? {});
  return createFileByteSource(path);
}

// src/video/jpeg-encode.ts
var DEFAULT_JPEG_QUALITY = 95;
var ZIGZAG = [
  0,
  1,
  8,
  16,
  9,
  2,
  3,
  10,
  17,
  24,
  32,
  25,
  18,
  11,
  4,
  5,
  12,
  19,
  26,
  33,
  40,
  48,
  41,
  34,
  27,
  20,
  13,
  6,
  7,
  14,
  21,
  28,
  35,
  42,
  49,
  56,
  57,
  50,
  43,
  36,
  29,
  22,
  15,
  23,
  30,
  37,
  44,
  51,
  58,
  59,
  52,
  45,
  38,
  31,
  39,
  46,
  53,
  60,
  61,
  54,
  47,
  55,
  62,
  63
];
var LUMA_QUANT = [
  16,
  11,
  10,
  16,
  24,
  40,
  51,
  61,
  12,
  12,
  14,
  19,
  26,
  58,
  60,
  55,
  14,
  13,
  16,
  24,
  40,
  57,
  69,
  56,
  14,
  17,
  22,
  29,
  51,
  87,
  80,
  62,
  18,
  22,
  37,
  56,
  68,
  109,
  103,
  77,
  24,
  35,
  55,
  64,
  81,
  104,
  113,
  92,
  49,
  64,
  78,
  87,
  103,
  121,
  120,
  101,
  72,
  92,
  95,
  98,
  112,
  100,
  103,
  99
];
var CHROMA_QUANT = [
  17,
  18,
  24,
  47,
  99,
  99,
  99,
  99,
  18,
  21,
  26,
  66,
  99,
  99,
  99,
  99,
  24,
  26,
  56,
  99,
  99,
  99,
  99,
  99,
  47,
  66,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99,
  99
];
var LUMA_DC_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
var CHROMA_DC_BITS = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
var DC_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
var LUMA_AC_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125];
var LUMA_AC_VALS = [
  1,
  2,
  3,
  0,
  4,
  17,
  5,
  18,
  33,
  49,
  65,
  6,
  19,
  81,
  97,
  7,
  34,
  113,
  20,
  50,
  129,
  145,
  161,
  8,
  35,
  66,
  177,
  193,
  21,
  82,
  209,
  240,
  36,
  51,
  98,
  114,
  130,
  9,
  10,
  22,
  23,
  24,
  25,
  26,
  37,
  38,
  39,
  40,
  41,
  42,
  52,
  53,
  54,
  55,
  56,
  57,
  58,
  67,
  68,
  69,
  70,
  71,
  72,
  73,
  74,
  83,
  84,
  85,
  86,
  87,
  88,
  89,
  90,
  99,
  100,
  101,
  102,
  103,
  104,
  105,
  106,
  115,
  116,
  117,
  118,
  119,
  120,
  121,
  122,
  131,
  132,
  133,
  134,
  135,
  136,
  137,
  138,
  146,
  147,
  148,
  149,
  150,
  151,
  152,
  153,
  154,
  162,
  163,
  164,
  165,
  166,
  167,
  168,
  169,
  170,
  178,
  179,
  180,
  181,
  182,
  183,
  184,
  185,
  186,
  194,
  195,
  196,
  197,
  198,
  199,
  200,
  201,
  202,
  210,
  211,
  212,
  213,
  214,
  215,
  216,
  217,
  218,
  225,
  226,
  227,
  228,
  229,
  230,
  231,
  232,
  233,
  234,
  241,
  242,
  243,
  244,
  245,
  246,
  247,
  248,
  249,
  250
];
var CHROMA_AC_BITS = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119];
var CHROMA_AC_VALS = [
  0,
  1,
  2,
  3,
  17,
  4,
  5,
  33,
  49,
  6,
  18,
  65,
  81,
  7,
  97,
  113,
  19,
  34,
  50,
  129,
  8,
  20,
  66,
  145,
  161,
  177,
  193,
  9,
  35,
  51,
  82,
  240,
  21,
  98,
  114,
  209,
  10,
  22,
  36,
  52,
  225,
  37,
  241,
  23,
  24,
  25,
  26,
  38,
  39,
  40,
  41,
  42,
  53,
  54,
  55,
  56,
  57,
  58,
  67,
  68,
  69,
  70,
  71,
  72,
  73,
  74,
  83,
  84,
  85,
  86,
  87,
  88,
  89,
  90,
  99,
  100,
  101,
  102,
  103,
  104,
  105,
  106,
  115,
  116,
  117,
  118,
  119,
  120,
  121,
  122,
  130,
  131,
  132,
  133,
  134,
  135,
  136,
  137,
  138,
  146,
  147,
  148,
  149,
  150,
  151,
  152,
  153,
  154,
  162,
  163,
  164,
  165,
  166,
  167,
  168,
  169,
  170,
  178,
  179,
  180,
  181,
  182,
  183,
  184,
  185,
  186,
  194,
  195,
  196,
  197,
  198,
  199,
  200,
  201,
  202,
  210,
  211,
  212,
  213,
  214,
  215,
  216,
  217,
  218,
  226,
  227,
  228,
  229,
  230,
  231,
  232,
  233,
  234,
  242,
  243,
  244,
  245,
  246,
  247,
  248,
  249,
  250
];
function huffmanTable(bits, vals) {
  const codes = new Int32Array(256);
  const lengths = new Uint8Array(256);
  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    for (let i = 0; i < bits[len - 1]; i++) {
      codes[vals[k]] = code++;
      lengths[vals[k++]] = len;
    }
    code <<= 1;
  }
  return [codes, lengths];
}
function scaledQuant(base, quality) {
  const q = Math.min(100, Math.max(1, Math.trunc(quality)));
  const scale = q < 50 ? Math.floor(5e3 / q) : 200 - q * 2;
  return Float64Array.from(
    base,
    (v) => Math.min(255, Math.max(1, Math.floor((v * scale + 50) / 100)))
  );
}
var DCT_BASIS = Float64Array.from({ length: 64 }, (_, i) => {
  const u = i >> 3;
  const x = i & 7;
  return 0.5 * (u === 0 ? Math.SQRT1_2 : 1) * Math.cos((2 * x + 1) * u * Math.PI / 16);
});
function encodeJpegPixels(pixels, width, height, channels, quality = null) {
  if (!(channels >= 1 && channels <= 4 && Number.isInteger(channels))) {
    throw new Error(
      `Cannot JPEG-encode a frame with ${channels} channels (expected 1-4).`
    );
  }
  if (!(width >= 1 && height >= 1 && width <= 65535 && height <= 65535)) {
    throw new Error(`Cannot JPEG-encode a ${width}x${height} frame.`);
  }
  if (pixels.length !== width * height * channels) {
    throw new Error(
      `Cannot JPEG-encode a ${width}x${height} frame with ${channels} channel(s): expected ${width * height * channels} bytes, got ${pixels.length}.`
    );
  }
  const q = quality ?? DEFAULT_JPEG_QUALITY;
  const colour = channels >= 3;
  const quants = colour ? [scaledQuant(LUMA_QUANT, q), scaledQuant(CHROMA_QUANT, q)] : [scaledQuant(LUMA_QUANT, q)];
  const dcTables = [huffmanTable(LUMA_DC_BITS, DC_VALS)];
  const acTables = [huffmanTable(LUMA_AC_BITS, LUMA_AC_VALS)];
  if (colour) {
    dcTables.push(huffmanTable(CHROMA_DC_BITS, DC_VALS));
    acTables.push(huffmanTable(CHROMA_AC_BITS, CHROMA_AC_VALS));
  }
  const mcu = colour ? 16 : 8;
  const pw = Math.ceil(width / mcu) * mcu;
  const ph = Math.ceil(height / mcu) * mcu;
  const lum = new Float64Array(pw * ph);
  const cw = pw >> 1;
  const cb = colour ? new Float64Array(cw * (ph >> 1)) : null;
  const cr = colour ? new Float64Array(cw * (ph >> 1)) : null;
  for (let y = 0; y < ph; y++) {
    const row = Math.min(y, height - 1) * width;
    for (let x = 0; x < pw; x++) {
      const i = (row + Math.min(x, width - 1)) * channels;
      if (!colour) {
        lum[y * pw + x] = pixels[i] - 128;
        continue;
      }
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      lum[y * pw + x] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
      const c = (y >> 1) * cw + (x >> 1);
      cb[c] += 0.25 * (-0.168736 * r - 0.331264 * g + 0.5 * b);
      cr[c] += 0.25 * (0.5 * r - 0.418688 * g - 0.081312 * b);
    }
  }
  let out = new Uint8Array(1024 + (width * height * channels >> 2));
  let pos = 0;
  const byte = (b) => {
    if (pos === out.length) {
      const grown = new Uint8Array(out.length * 2);
      grown.set(out);
      out = grown;
    }
    out[pos++] = b;
  };
  const segment = (marker, payload) => {
    byte(255);
    byte(marker);
    byte(payload.length + 2 >> 8);
    byte(payload.length + 2 & 255);
    for (const b of payload) byte(b);
  };
  byte(255);
  byte(216);
  segment(224, [74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const dqt = [];
  quants.forEach((table, t) => {
    dqt.push(t);
    for (const n of ZIGZAG) dqt.push(table[n]);
  });
  segment(219, dqt);
  const sof = [8, height >> 8, height & 255, width >> 8, width & 255];
  sof.push(colour ? 3 : 1, 1, colour ? 34 : 17, 0);
  if (colour) sof.push(2, 17, 1, 3, 17, 1);
  segment(192, sof);
  const dht = [0, ...LUMA_DC_BITS, ...DC_VALS];
  dht.push(16, ...LUMA_AC_BITS, ...LUMA_AC_VALS);
  if (colour) {
    dht.push(1, ...CHROMA_DC_BITS, ...DC_VALS);
    dht.push(17, ...CHROMA_AC_BITS, ...CHROMA_AC_VALS);
  }
  segment(196, dht);
  segment(
    218,
    colour ? [3, 1, 0, 2, 17, 3, 17, 0, 63, 0] : [1, 1, 0, 0, 63, 0]
  );
  let acc = 0;
  let nbits = 0;
  const put = (code, len) => {
    acc = acc << len | code;
    nbits += len;
    while (nbits >= 8) {
      const b = acc >> nbits - 8 & 255;
      byte(b);
      if (b === 255) byte(0);
      nbits -= 8;
    }
    acc &= (1 << nbits) - 1;
  };
  const block = new Float64Array(64);
  const tmp = new Float64Array(64);
  const coef = new Int32Array(64);
  const prevDc = [0, 0, 0];
  const encodeBlock = (plane, stride, bx, by, comp) => {
    const t = comp === 0 ? 0 : 1;
    const quant = quants[t];
    const [dcCodes, dcLengths] = dcTables[t];
    const [acCodes, acLengths] = acTables[t];
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        block[y * 8 + x] = plane[(by + y) * stride + bx + x];
      }
    }
    for (let y = 0; y < 8; y++) {
      for (let u = 0; u < 8; u++) {
        let s = 0;
        for (let x = 0; x < 8; x++)
          s += DCT_BASIS[u * 8 + x] * block[y * 8 + x];
        tmp[y * 8 + u] = s;
      }
    }
    for (let u = 0; u < 8; u++) {
      for (let v = 0; v < 8; v++) {
        let s = 0;
        for (let y = 0; y < 8; y++) s += DCT_BASIS[v * 8 + y] * tmp[y * 8 + u];
        coef[v * 8 + u] = Math.round(s / quant[v * 8 + u]);
      }
    }
    let value = coef[0] - prevDc[comp];
    prevDc[comp] = coef[0];
    let cat = 0;
    for (let a = Math.abs(value); a > 0; a >>= 1) cat++;
    put(dcCodes[cat], dcLengths[cat]);
    if (cat > 0) put(value < 0 ? value + (1 << cat) - 1 : value, cat);
    let run = 0;
    for (let k = 1; k < 64; k++) {
      value = coef[ZIGZAG[k]];
      if (value === 0) {
        run++;
        continue;
      }
      while (run > 15) {
        put(acCodes[240], acLengths[240]);
        run -= 16;
      }
      cat = 0;
      for (let a = Math.abs(value); a > 0; a >>= 1) cat++;
      const sym = run << 4 | cat;
      put(acCodes[sym], acLengths[sym]);
      put(value < 0 ? value + (1 << cat) - 1 : value, cat);
      run = 0;
    }
    if (run > 0) put(acCodes[0], acLengths[0]);
  };
  for (let my = 0; my < ph; my += mcu) {
    for (let mx = 0; mx < pw; mx += mcu) {
      if (!colour) {
        encodeBlock(lum, pw, mx, my, 0);
        continue;
      }
      encodeBlock(lum, pw, mx, my, 0);
      encodeBlock(lum, pw, mx + 8, my, 0);
      encodeBlock(lum, pw, mx, my + 8, 0);
      encodeBlock(lum, pw, mx + 8, my + 8, 0);
      encodeBlock(cb, cw, mx >> 1, my >> 1, 1);
      encodeBlock(cr, cw, mx >> 1, my >> 1, 2);
    }
  }
  if (nbits > 0) put((1 << 8 - nbits) - 1, 8 - nbits);
  byte(255);
  byte(217);
  return out.slice(0, pos);
}

// src/video/png-encode.ts
import { deflate } from "pako";
var COLOR_TYPE = { 1: 0, 2: 4, 3: 2, 4: 6 };
function encodePngPixels(pixels, width, height, channels, compressLevel = null) {
  const colorType = COLOR_TYPE[channels];
  if (colorType === void 0) {
    throw new Error(
      `Cannot PNG-encode a frame with ${channels} channels (expected 1\u20134).`
    );
  }
  const stride = width * channels;
  if (pixels.length !== stride * height) {
    throw new Error(
      `Cannot PNG-encode a ${width}x${height} frame with ${channels} channel(s): expected ${stride * height} bytes, got ${pixels.length}.`
    );
  }
  const raw = subFilterScanlines(pixels, width, height, channels);
  const compressed = deflate(
    raw,
    compressLevel == null ? { level: 1, strategy: Z_RLE } : {
      level: Math.min(9, Math.max(0, compressLevel))
    }
  );
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const signature = new Uint8Array([
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10
  ]);
  const chunks = [
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", new Uint8Array(0))
  ];
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}
var Z_RLE = 3;
function subFilterScanlines(pixels, width, height, channels) {
  const stride = width * channels;
  const out = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const o = y * (stride + 1);
    const r = y * stride;
    out[o] = 1;
    for (let i = 0; i < channels; i++) out[o + 1 + i] = pixels[r + i];
    for (let i = channels; i < stride; i++) {
      out[o + 1 + i] = pixels[r + i] - pixels[r + i - channels] & 255;
    }
  }
  return out;
}
function pngChunk(type, data) {
  const typeBytes = new Uint8Array([
    type.charCodeAt(0),
    type.charCodeAt(1),
    type.charCodeAt(2),
    type.charCodeAt(3)
  ]);
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  const crcInput = new Uint8Array(4 + data.length);
  crcInput.set(typeBytes, 0);
  crcInput.set(data, 4);
  dv.setUint32(8 + data.length, crc32(crcInput));
  return out;
}
var CRC_TABLE = null;
function crc32(bytes) {
  if (CRC_TABLE === null) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 3988292384 ^ c >>> 1 : c >>> 1;
      }
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 4294967295;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 255] ^ crc >>> 8;
  }
  return (crc ^ 4294967295) >>> 0;
}

// src/video/tiff/decode-image.ts
function expandPalette(data, n, stride, cmap, bits) {
  const size = 1 << bits;
  let maxv = 0;
  for (let i = 0; i < cmap.length; i++) if (cmap[i] > maxv) maxv = cmap[i];
  const shift = maxv > 255 ? 8 : 0;
  const out = new Uint8Array(n * 3);
  for (let p = 0; p < n; p++) {
    const idx = Math.min(data[p * stride], size - 1);
    out[p * 3] = cmap[idx] >> shift;
    out[p * 3 + 1] = cmap[size + idx] >> shift;
    out[p * 3 + 2] = cmap[2 * size + idx] >> shift;
  }
  return out;
}
function decodedPageToRaw(page, info) {
  if (info.photometric === 3 && info.colormap) {
    const out = expandPalette(
      page.data,
      page.width * page.height,
      page.samples,
      info.colormap,
      info.bitsPerSample
    );
    return makeRawFrame(out, page.width, page.height, 3, "uint8");
  }
  return makeRawFrame(
    page.data,
    page.width,
    page.height,
    page.samples,
    page.dtype
  );
}
function displayHints(info, raw) {
  return {
    rgb: raw.channels === 3 || raw.channels > 3 && (info.photometric === 2 || info.photometric === 3),
    invert: info.photometric === 0
  };
}
async function decodeTiffImage(bytes, pageIndex = 0) {
  const file = await TiffFile.open(new MemoryByteSource(bytes));
  try {
    const info = await file.page(pageIndex);
    if (!info) {
      throw new TiffFormatError(`TIFF has no page ${pageIndex}.`);
    }
    const page = await file.decodePage(info);
    const raw = decodedPageToRaw(page, info);
    return { raw, hints: displayHints(info, raw) };
  } finally {
    file.close();
  }
}
async function decodeTiffToImageData(bytes, range) {
  const { raw, hints } = await decodeTiffImage(bytes);
  const r = range ?? (raw.dtype === "uint8" ? [0, 255] : Number.isNaN(raw.min) ? [0, 1] : [raw.min, raw.max > raw.min ? raw.max : raw.min + 1]);
  return makeImageData(rawToRgba(raw, r, hints), raw.width, raw.height);
}

// src/video/image-decode.ts
function isBgrOrder(channelOrder) {
  return typeof channelOrder === "string" && channelOrder.toUpperCase() === "BGR";
}
function encodedChannelCount(bytes) {
  const png = bytes.length >= 26 && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71;
  if (png) {
    const colorType = bytes[25];
    if (colorType === 0) return 1;
    if (colorType === 2) return 3;
    if (colorType === 4) return 2;
    if (colorType === 6) return 4;
    if (colorType === 3) return pngHasChunk(bytes, "tRNS") ? 4 : 3;
    return null;
  }
  const jpeg = bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (!jpeg) return null;
  let i = 2;
  while (i + 4 <= bytes.length) {
    if (bytes[i] !== 255) return null;
    const marker = bytes[i + 1];
    if (marker === 255) {
      i += 1;
      continue;
    }
    const length = bytes[i + 2] << 8 | bytes[i + 3];
    const isSof = marker >= 192 && marker <= 207 && marker !== 196 && marker !== 200 && marker !== 204;
    if (isSof) return i + 9 < bytes.length ? bytes[i + 9] : null;
    if (marker === 218 || marker === 217) return null;
    i += 2 + length;
  }
  return null;
}
function pngHasChunk(bytes, type) {
  let i = 8;
  while (i + 8 <= bytes.length) {
    const length = (bytes[i] << 24 | bytes[i + 1] << 16 | bytes[i + 2] << 8 | bytes[i + 3]) >>> 0;
    const name = String.fromCharCode(
      bytes[i + 4],
      bytes[i + 5],
      bytes[i + 6],
      bytes[i + 7]
    );
    if (name === type) return true;
    if (name === "IDAT" || name === "IEND") return false;
    i += 12 + length;
  }
  return false;
}
function needsRedBlueSwap(bytes, channelOrder) {
  return isBgrOrder(channelOrder) && encodedChannelCount(bytes) === 3;
}
function swapRedBlue(data, channels) {
  if (channels < 3) return;
  for (let i = 0; i + 2 < data.length; i += channels) {
    const r = data[i];
    data[i] = data[i + 2];
    data[i + 2] = r;
  }
}
async function rasterizeBitmap(bitmap) {
  if (typeof OffscreenCanvas !== "undefined") {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Failed to get 2D context to rasterize a frame");
    }
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  }
  try {
    const sc = await import("skia-canvas");
    const Canvas = sc.Canvas;
    const canvas = new Canvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  } catch (err) {
    throw new Error(
      `Rasterizing a frame returned as an ImageBitmap requires an image rasterizer (a browser with OffscreenCanvas, or the optional \`skia-canvas\` package on Node). Original error: ${err.message}`
    );
  }
}
function isImageBitmapLike(value) {
  if (typeof ImageBitmap !== "undefined" && value instanceof ImageBitmap) {
    return true;
  }
  const v = value;
  return v != null && typeof v.width === "number" && typeof v.height === "number" && typeof v.close === "function" && v.data === void 0;
}
function isImageDataLike(value) {
  const v = value;
  return v != null && typeof v.width === "number" && typeof v.height === "number" && (v.data instanceof Uint8ClampedArray || v.data instanceof Uint8Array);
}
async function encodeImageDataToPng(img) {
  const { data, width, height } = img;
  const explicit = "channels" in img ? img.channels : void 0;
  const pixels = width * height;
  if (explicit === void 0 && data.length === pixels * 4) {
    const rgb = new Uint8Array(pixels * 3);
    for (let p = 0, i = 0, o = 0; p < pixels; p++, i += 4, o += 3) {
      rgb[o] = data[i];
      rgb[o + 1] = data[i + 1];
      rgb[o + 2] = data[i + 2];
    }
    return encodePngPixels(rgb, width, height, 3);
  }
  return encodePngPixels(data, width, height, explicit ?? data.length / pixels);
}
async function encodeBitmapToPng(bitmap) {
  return encodeImageDataToPng(await rasterizeBitmap(bitmap));
}
function isEncodedBytes(bytes) {
  if (bytes.length < 4) return false;
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const png = bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71;
  return jpeg || png;
}
async function toReadableFrame(frame, rawShape, channelOrder) {
  if (isImageBitmapLike(frame)) {
    return rasterizeBitmap(frame);
  }
  if (isImageDataLike(frame)) {
    return frame;
  }
  const bytes = frame instanceof ArrayBuffer ? new Uint8Array(frame) : frame;
  if (isEncodedBytes(bytes) || isTiffBytes(bytes)) {
    return decodeEncoded(bytes, channelOrder);
  }
  if (!rawShape) {
    throw new Error(
      "toReadableFrame received raw pixel bytes but no shape was given to interpret them. Provide the producing backend's resolved shape."
    );
  }
  const [, height, width, channels] = rawShape;
  return { data: bytes, width, height, channels };
}
async function decodeEncoded(bytes, channelOrder) {
  if (isTiffBytes(bytes)) return decodeTiffToImageData(bytes);
  const img = await decodeEncodedPixels(bytes);
  if (needsRedBlueSwap(bytes, channelOrder)) swapRedBlue(img.data, 4);
  return img;
}
async function decodeEncodedPixels(bytes) {
  if (typeof createImageBitmap !== "undefined" && typeof OffscreenCanvas !== "undefined") {
    const safe = new Uint8Array(bytes);
    const bitmap = await createImageBitmap(new Blob([safe.buffer]));
    return rasterizeBitmap(bitmap);
  }
  try {
    const sc = await import("skia-canvas");
    const src = typeof Buffer !== "undefined" ? Buffer.from(bytes) : bytes;
    const img = await sc.loadImage(src);
    const Canvas = sc.Canvas;
    const canvas = new Canvas(img.width, img.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, img.width, img.height);
  } catch (err) {
    throw new Error(
      `Decoding undecoded JPEG/PNG image bytes requires an image decoder (a browser, or the optional \`skia-canvas\` package on Node). Original error: ${err.message}`
    );
  }
}
function isBrowserWindow() {
  return typeof window !== "undefined" && typeof document !== "undefined";
}
async function decodeEmbeddedImage(bytes, format, channelOrder) {
  if (!isBrowserWindow() || typeof createImageBitmap === "undefined") {
    return null;
  }
  const mime = format.toLowerCase() === "png" ? "image/png" : "image/jpeg";
  const safeBytes = new Uint8Array(bytes);
  const blob = new Blob([safeBytes.buffer], { type: mime });
  const bitmap = await createImageBitmap(blob);
  if (!isBgrOrder(channelOrder)) return bitmap;
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Failed to get a 2D context to decode a BGR frame");
  }
  ctx.drawImage(bitmap, 0, 0);
  const imageData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  swapRedBlue(imageData.data, 4);
  return imageData;
}
function decodeEmbeddedRaw(bytes, shape, channelOrder) {
  if (!isBrowserWindow() || !shape) return null;
  const [, height, width, channels] = shape;
  if (!height || !width || !channels) return null;
  const expectedLength = height * width * channels;
  if (bytes.length < expectedLength) return null;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const useBgr = isBgrOrder(channelOrder);
  for (let i = 0; i < width * height; i += 1) {
    const base = i * channels;
    const r = bytes[base + (useBgr ? 2 : 0)] ?? 0;
    const g = bytes[base + 1] ?? 0;
    const b = bytes[base + (useBgr ? 0 : 2)] ?? 0;
    const a = channels === 4 ? bytes[base + 3] ?? 255 : 255;
    const out = i * 4;
    rgba[out] = r;
    rgba[out + 1] = g;
    rgba[out + 2] = b;
    rgba[out + 3] = a;
  }
  return new ImageData(rgba, width, height);
}

// src/model/preview.ts
var PREVIEW_FORMAT_VERSION = 1;
var DEFAULT_PREVIEW_MAX_SIZE = 768;
var DEFAULT_PREVIEW_QUALITY = 80;
var PreviewFrame = class {
  video;
  frameIdx;
  origWidth;
  origHeight;
  width;
  height;
  data;
  constructor(options) {
    this.video = options.video;
    this.frameIdx = Math.trunc(options.frameIdx);
    this.origWidth = Math.trunc(options.origWidth);
    this.origHeight = Math.trunc(options.origHeight);
    this.width = Math.trunc(options.width);
    this.height = Math.trunc(options.height);
    this.data = options.data;
  }
};
function downscaleArea(src, srcW, srcH, channels, dstW, dstH) {
  const dst = new Uint8Array(dstW * dstH * channels);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = dy * scaleY;
    const sy1 = Math.min(srcH, (dy + 1) * scaleY);
    const iy0 = Math.floor(sy0);
    const iy1 = Math.min(srcH - 1, Math.ceil(sy1) - 1);
    for (let dx = 0; dx < dstW; dx++) {
      const sx0 = dx * scaleX;
      const sx1 = Math.min(srcW, (dx + 1) * scaleX);
      const ix0 = Math.floor(sx0);
      const ix1 = Math.min(srcW - 1, Math.ceil(sx1) - 1);
      const dstBase = (dy * dstW + dx) * channels;
      for (let c = 0; c < channels; c++) {
        let sum = 0;
        let weightSum = 0;
        for (let sy = iy0; sy <= iy1; sy++) {
          const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
          if (wy <= 0) continue;
          const rowOff = sy * srcW * channels;
          for (let sx = ix0; sx <= ix1; sx++) {
            const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
            if (wx <= 0) continue;
            const w = wx * wy;
            sum += src[rowOff + sx * channels + c] * w;
            weightSum += w;
          }
        }
        dst[dstBase + c] = weightSum > 0 ? Math.min(255, Math.max(0, Math.round(sum / weightSum))) : 0;
      }
    }
  }
  return dst;
}
function normalizePreviewChannels(pixels, width, height, channels) {
  const n = width * height;
  if (channels === 1) {
    return {
      data: pixels instanceof Uint8Array ? pixels : new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
      channels: 1
    };
  }
  if (channels === 2) {
    const gray = new Uint8Array(n);
    for (let p = 0, i = 0; p < n; p++, i += 2) gray[p] = pixels[i];
    return { data: gray, channels: 1 };
  }
  let isGray = true;
  for (let p = 0, i = 0; p < n; p++, i += channels) {
    const r = pixels[i];
    if (pixels[i + 1] !== r || pixels[i + 2] !== r) {
      isGray = false;
      break;
    }
  }
  if (isGray) {
    const gray = new Uint8Array(n);
    for (let p = 0, i = 0; p < n; p++, i += channels) gray[p] = pixels[i];
    return { data: gray, channels: 1 };
  }
  if (channels === 3) {
    return {
      data: pixels instanceof Uint8Array ? pixels : new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
      channels: 3
    };
  }
  const rgb = new Uint8Array(n * 3);
  for (let p = 0, i = 0, o = 0; p < n; p++, i += channels, o += 3) {
    rgb[o] = pixels[i];
    rgb[o + 1] = pixels[i + 1];
    rgb[o + 2] = pixels[i + 2];
  }
  return { data: rgb, channels: 3 };
}
function encodePreviewJpeg(pixels, origWidth, origHeight, channels, options) {
  const maxSize = options?.maxSize ?? DEFAULT_PREVIEW_MAX_SIZE;
  const quality = Math.min(
    100,
    Math.max(1, Math.trunc(options?.quality ?? DEFAULT_PREVIEW_QUALITY))
  );
  const normalized = normalizePreviewChannels(
    pixels,
    origWidth,
    origHeight,
    channels
  );
  let width = origWidth;
  let height = origHeight;
  let data = normalized.data;
  const longEdge = Math.max(origWidth, origHeight);
  if (maxSize > 0 && longEdge > maxSize) {
    const scale = maxSize / longEdge;
    width = Math.max(1, Math.round(origWidth * scale));
    height = Math.max(1, Math.round(origHeight * scale));
    data = downscaleArea(
      data,
      origWidth,
      origHeight,
      normalized.channels,
      width,
      height
    );
  }
  const jpeg = encodeJpegPixels(
    data,
    width,
    height,
    normalized.channels,
    quality
  );
  return { width, height, data: jpeg };
}
function createPreviewFrameFromPixels(video, frameIdx, pixels, origWidth, origHeight, channels, options) {
  const encoded = encodePreviewJpeg(
    pixels,
    origWidth,
    origHeight,
    channels,
    options
  );
  return new PreviewFrame({
    video,
    frameIdx,
    origWidth,
    origHeight,
    width: encoded.width,
    height: encoded.height,
    data: encoded.data
  });
}
async function createPreviewFrameFromVideoFrame(video, frameIdx, frame, options) {
  const readable = await toReadableFrame(
    frame,
    options?.rawShape ?? video.shape ?? void 0,
    options?.channelOrder ?? video.backend?.embeddedChannelOrder
  );
  const { width, height, data } = readable;
  const explicitCh = "channels" in readable ? readable.channels : void 0;
  const channels = explicitCh ?? (data.length === width * height * 4 ? 4 : data.length / (width * height));
  return createPreviewFrameFromPixels(
    video,
    frameIdx,
    data,
    width,
    height,
    channels,
    options
  );
}

// src/model/camera.ts
function rodriguesTransformation(input) {
  if (input.length === 3 && Array.isArray(input[0]) === false) {
    const rvec = input;
    const theta2 = Math.hypot(rvec[0], rvec[1], rvec[2]);
    if (theta2 === 0) {
      return {
        matrix: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1]
        ],
        vector: rvec
      };
    }
    const axis = rvec.map((v) => v / theta2);
    const [x, y, z] = axis;
    const cos = Math.cos(theta2);
    const sin = Math.sin(theta2);
    const K = [
      [0, -z, y],
      [z, 0, -x],
      [-y, x, 0]
    ];
    const I = [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1]
    ];
    const KK = multiply3x3(K, K);
    const matrix2 = add3x3(add3x3(I, scale3x3(K, sin)), scale3x3(KK, 1 - cos));
    return { matrix: matrix2, vector: rvec };
  }
  const matrix = input;
  const trace = matrix[0][0] + matrix[1][1] + matrix[2][2];
  const cosTheta = Math.min(1, Math.max(-1, (trace - 1) / 2));
  const theta = Math.acos(cosTheta);
  if (theta === 0) {
    return { matrix, vector: [0, 0, 0] };
  }
  const rx = (matrix[2][1] - matrix[1][2]) / (2 * Math.sin(theta));
  const ry = (matrix[0][2] - matrix[2][0]) / (2 * Math.sin(theta));
  const rz = (matrix[1][0] - matrix[0][1]) / (2 * Math.sin(theta));
  return { matrix, vector: [rx * theta, ry * theta, rz * theta] };
}
function multiply3x3(a, b) {
  const result = Array.from({ length: 3 }, () => [0, 0, 0]);
  for (let i = 0; i < 3; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      result[i][j] = a[i][0] * b[0][j] + a[i][1] * b[1][j] + a[i][2] * b[2][j];
    }
  }
  return result;
}
function add3x3(a, b) {
  return a.map((row, i) => row.map((val, j) => val + b[i][j]));
}
function scale3x3(a, scale) {
  return a.map((row) => row.map((val) => val * scale));
}
var Camera = class {
  name;
  rvec;
  tvec;
  matrix;
  distortions;
  size;
  constructor(options) {
    this.name = options.name;
    this.rvec = options.rvec;
    this.tvec = options.tvec;
    this.matrix = options.matrix;
    this.distortions = options.distortions;
    this.size = options.size;
  }
};
var CameraGroup = class {
  cameras;
  metadata;
  constructor(options) {
    this.cameras = options?.cameras ?? [];
    this.metadata = options?.metadata ?? {};
  }
};
var InstanceGroup = class {
  score;
  identity;
  instance3d;
  metadata;
  _points;
  /**
   * The CONCRETE camera→instance map. Set for in-memory construction and for the
   * JS-inline read path (point-dict instances). `undefined` for a pure-ref group
   * read from a camcorder-format file until first access resolves the refs. Read
   * directly (not via the caching getter) by the write path.
   * @internal
   */
  _instanceByCamera;
  /**
   * Verbatim as-read index refs from `camcorder_to_lf_and_inst_idx_map`:
   * camera → [globalLabeledFrameIdx, instanceIdx]. Captured on read WITHOUT
   * materializing any frames, so an untouched group can be written back
   * losslessly (see hybrid write-back). `undefined` for in-memory groups.
   * @internal
   */
  _instanceRefsByCamera;
  constructor(options) {
    if (options.instanceByCamera !== void 0) {
      if (options.instanceByCamera instanceof Map) {
        this._instanceByCamera = options.instanceByCamera;
      } else {
        const map = /* @__PURE__ */ new Map();
        for (const [key, value] of Object.entries(options.instanceByCamera)) {
          map.set(key, value);
        }
        this._instanceByCamera = map;
      }
    }
    this._instanceRefsByCamera = options.instanceRefsByCamera;
    this.score = options.score;
    this.identity = options.identity;
    this.instance3d = options.instance3d;
    this._points = options.points;
    this.metadata = options.metadata ?? {};
  }
  get points() {
    if (this.instance3d?.points) return this.instance3d.points;
    return this._points;
  }
  set points(value) {
    if (this.instance3d?.points && value != null) {
      console.warn(
        "Setting points on an InstanceGroup that has an Instance3D \u2014 the getter will return instance3d.points, not this value. Set instance3d.points directly instead."
      );
    }
    this._points = value;
  }
  /**
   * Camera→Instance map. Concrete when the group was built in memory (or via the
   * JS-inline read path); otherwise resolved lazily from `_instanceRefsByCamera`
   * on first access via the injected `_frameResolver` and cached. In-place
   * `.set()`/`.delete()` mutations therefore act on the resolved concrete map.
   */
  get instanceByCamera() {
    if (this._instanceByCamera) return this._instanceByCamera;
    const refs = this._instanceRefsByCamera;
    const resolver = this._frameResolver;
    if (refs && resolver) {
      const map = /* @__PURE__ */ new Map();
      for (const [camera, [lfIdx, instIdx]] of refs) {
        const lf = resolver(lfIdx);
        const inst = lf?.instances[instIdx];
        if (inst) map.set(camera, inst);
      }
      this._instanceByCamera = map;
      return map;
    }
    return /* @__PURE__ */ new Map();
  }
  set instanceByCamera(value) {
    this._instanceByCamera = value;
  }
  get instances() {
    return Array.from(this.instanceByCamera.values());
  }
};
var FrameGroup = class {
  frameIdx;
  instanceGroups;
  metadata;
  /**
   * The CONCRETE camera→labeledFrame map. Set for in-memory construction;
   * `undefined` for a pure-ref group read from a camcorder-format file until
   * first access resolves the refs. Read directly (not via the caching getter)
   * by the write path.
   * @internal
   */
  _labeledFrameByCamera;
  /**
   * Verbatim as-read index refs from `labeled_frame_by_camera` (or reconstructed
   * from `camcorder_to_lf_and_inst_idx_map`): camera → globalLabeledFrameIdx.
   * Captured on read WITHOUT materializing any frames. `undefined` for in-memory
   * groups.
   * @internal
   */
  _labeledFrameRefsByCamera;
  constructor(options) {
    this.frameIdx = options.frameIdx;
    this.instanceGroups = options.instanceGroups;
    if (options.labeledFrameByCamera !== void 0) {
      if (options.labeledFrameByCamera instanceof Map) {
        this._labeledFrameByCamera = options.labeledFrameByCamera;
      } else {
        const map = /* @__PURE__ */ new Map();
        for (const [key, value] of Object.entries(
          options.labeledFrameByCamera
        )) {
          map.set(key, value);
        }
        this._labeledFrameByCamera = map;
      }
    }
    this._labeledFrameRefsByCamera = options.labeledFrameRefsByCamera;
    this.metadata = options.metadata ?? {};
  }
  /**
   * Camera→LabeledFrame map. Concrete when the group was built in memory;
   * otherwise resolved lazily from `_labeledFrameRefsByCamera` on first access
   * via the injected `_frameResolver` and cached.
   */
  get labeledFrameByCamera() {
    if (this._labeledFrameByCamera) return this._labeledFrameByCamera;
    const refs = this._labeledFrameRefsByCamera;
    const resolver = this._frameResolver;
    if (refs && resolver) {
      const map = /* @__PURE__ */ new Map();
      for (const [camera, lfIdx] of refs) {
        const lf = resolver(lfIdx);
        if (lf) map.set(camera, lf);
      }
      this._labeledFrameByCamera = map;
      return map;
    }
    return /* @__PURE__ */ new Map();
  }
  set labeledFrameByCamera(value) {
    this._labeledFrameByCamera = value;
  }
  /**
   * Cameras participating in this frame group. Reads keys from whichever backing
   * map exists WITHOUT resolving refs, so listing cameras never materializes a
   * frame (crucial for the lazy/zero-materialization write path).
   */
  get cameras() {
    return Array.from(
      (this._labeledFrameByCamera ?? this._labeledFrameRefsByCamera ?? /* @__PURE__ */ new Map()).keys()
    );
  }
  get labeledFrames() {
    return Array.from(this.labeledFrameByCamera.values());
  }
  getFrame(camera) {
    return this.labeledFrameByCamera.get(camera);
  }
};
var RecordingSession = class {
  cameraGroup;
  frameGroupByFrameIdx;
  videoByCamera;
  cameraByVideo;
  metadata;
  /**
   * @deprecated Transitional bridge, OPT-IN only. Pass `{ rawSessions: true }`
   * to a read entrypoint (`readSlp`/`readSlpLazy`/`readSlpStreaming`) to capture
   * it; it is `undefined` by default. The object model is now a faithful, lossless
   * projection of `sessions_json` (typed grouping via `InstanceGroup`/`FrameGroup`
   * refs), so consumers should read typed objects rather than this raw dict. It
   * will be removed once LUCID migrates off it. Capturing it deep-clones the whole
   * session payload, so leaving it off avoids doubling session memory in
   * `Labels.copy()`.
   *
   * The verbatim, as-read `sessions_json` dict for this session (when captured).
   *
   * This is a deep-cloned copy of the `JSON.parse` result of the session's
   * `sessions_json` entry, populated on read (eager, lazy, and streaming) ONLY
   * when `rawSessions` is requested. It lets 3D consumers (e.g. luc3d/LUCID) read
   * app-specific state — `calibration`, `camcorder_to_video_idx_map`,
   * `camcorder_to_lf_and_inst_idx_map`, `frame_group_dicts`, and any nested
   * `metadata.lucid` blob — without re-opening the HDF5, including keys
   * sleap-io.js does not itself model.
   *
   * Caveats:
   * - It is a READ-TIME SNAPSHOT: it is deep-cloned from the parsed dict and
   *   holds NO shared references with the object model, so mutating `rawJson`
   *   never affects the model (or what is written to disk) and mutating the
   *   model never affects `rawJson`.
   * - It is NEVER itself re-written to disk. The object model is the single
   *   source of truth on write; `rawJson` is a pure in-memory read surface.
   * - `undefined` for sessions constructed in-memory (never read from disk).
   */
  rawJson;
  constructor(options) {
    this.cameraGroup = options?.cameraGroup ?? new CameraGroup();
    this.frameGroupByFrameIdx = options?.frameGroupByFrameIdx ?? /* @__PURE__ */ new Map();
    this.videoByCamera = options?.videoByCamera ?? /* @__PURE__ */ new Map();
    this.cameraByVideo = options?.cameraByVideo ?? /* @__PURE__ */ new Map();
    this.metadata = options?.metadata ?? {};
    this.rawJson = options?.rawJson;
  }
  get frameGroups() {
    return this.frameGroupByFrameIdx;
  }
  get videos() {
    return Array.from(this.videoByCamera.values());
  }
  get cameras() {
    return Array.from(this.videoByCamera.keys());
  }
  addVideo(video, camera) {
    if (!this.cameraGroup.cameras.includes(camera)) {
      this.cameraGroup.cameras.push(camera);
    }
    this.videoByCamera.set(camera, video);
    this.cameraByVideo.set(video, camera);
  }
  getCamera(video) {
    return this.cameraByVideo.get(video);
  }
  getVideo(camera) {
    return this.videoByCamera.get(camera);
  }
};
function injectSessionFrameResolver(labels) {
  const resolver = (i) => labels.frameAt(i);
  const install = (target) => {
    Object.defineProperty(target, "_frameResolver", {
      value: resolver,
      writable: true,
      enumerable: false,
      configurable: true
    });
  };
  for (const session of labels.sessions) {
    for (const frameGroup of session.frameGroupByFrameIdx.values()) {
      install(frameGroup);
      for (const instanceGroup of frameGroup.instanceGroups) {
        install(instanceGroup);
      }
    }
  }
}
function cloneInstanceGroup(ig, remapCam, instanceMap) {
  let instanceByCamera;
  let instanceRefsByCamera;
  if (ig._instanceRefsByCamera) {
    instanceRefsByCamera = /* @__PURE__ */ new Map();
    for (const [c, pair] of ig._instanceRefsByCamera)
      instanceRefsByCamera.set(remapCam(c), [pair[0], pair[1]]);
  } else if (ig._instanceByCamera) {
    instanceByCamera = /* @__PURE__ */ new Map();
    for (const [c, inst] of ig._instanceByCamera)
      instanceByCamera.set(remapCam(c), instanceMap?.get(inst) ?? inst);
  }
  const points = ig.instance3d || !ig.points ? void 0 : ig.points.map((p) => [...p]);
  const copy = new InstanceGroup({
    instanceByCamera,
    instanceRefsByCamera,
    score: ig.score,
    points,
    identity: ig.identity,
    instance3d: ig.instance3d,
    metadata: structuredClone(ig.metadata)
  });
  copySourceMark(ig, copy);
  return copy;
}
function cloneRecordingSession(session, opts = {}) {
  const { videoMap, frameMap, instanceMap } = opts;
  const cameraMap = /* @__PURE__ */ new Map();
  const newCameras = session.cameraGroup.cameras.map((cam) => {
    const nc = new Camera({
      name: cam.name,
      rvec: [...cam.rvec],
      tvec: [...cam.tvec],
      matrix: cam.matrix?.map((r) => [...r]),
      distortions: cam.distortions ? [...cam.distortions] : void 0,
      size: cam.size ? [cam.size[0], cam.size[1]] : void 0
    });
    cameraMap.set(cam, nc);
    return nc;
  });
  const remapCam = (c) => cameraMap.get(c) ?? c;
  const cameraGroup = new CameraGroup({
    cameras: newCameras,
    metadata: structuredClone(session.cameraGroup.metadata)
  });
  const videoByCamera = /* @__PURE__ */ new Map();
  const cameraByVideo = /* @__PURE__ */ new Map();
  for (const [cam, vid] of session.videoByCamera) {
    const nc = remapCam(cam);
    const nv = videoMap?.get(vid) ?? vid;
    videoByCamera.set(nc, nv);
    cameraByVideo.set(nv, nc);
  }
  const frameGroupByFrameIdx = /* @__PURE__ */ new Map();
  for (const [fidx, fg] of session.frameGroupByFrameIdx) {
    const instanceGroups = fg.instanceGroups.map(
      (ig) => cloneInstanceGroup(ig, remapCam, instanceMap)
    );
    let labeledFrameByCamera;
    let labeledFrameRefsByCamera;
    if (fg._labeledFrameRefsByCamera) {
      labeledFrameRefsByCamera = /* @__PURE__ */ new Map();
      for (const [c, i] of fg._labeledFrameRefsByCamera)
        labeledFrameRefsByCamera.set(remapCam(c), i);
    } else if (fg._labeledFrameByCamera) {
      labeledFrameByCamera = /* @__PURE__ */ new Map();
      for (const [c, lf] of fg._labeledFrameByCamera)
        labeledFrameByCamera.set(remapCam(c), frameMap?.get(lf) ?? lf);
    }
    const copy = new FrameGroup({
      frameIdx: fg.frameIdx,
      instanceGroups,
      labeledFrameByCamera,
      labeledFrameRefsByCamera,
      metadata: structuredClone(fg.metadata)
    });
    copySourceMark(fg, copy);
    frameGroupByFrameIdx.set(fidx, copy);
  }
  return new RecordingSession({
    cameraGroup,
    frameGroupByFrameIdx,
    videoByCamera,
    cameraByVideo,
    metadata: structuredClone(session.metadata),
    rawJson: session.rawJson ? structuredClone(session.rawJson) : void 0
  });
}
function makeCameraFromDict(data) {
  return new Camera({
    name: data.name,
    rvec: data.rotation ?? [0, 0, 0],
    tvec: data.translation ?? [0, 0, 0],
    matrix: data.matrix,
    distortions: data.distortions,
    size: data.size
  });
}

// src/codecs/slp/format-check.ts
var SLP_FORMAT_ID_LIMIT = 4;
var SLP_SUPPORTED_FEATURES = /* @__PURE__ */ new Set([
  // The skeletons are stored in the `/skeletons_json` dataset, not in the
  // `/metadata` JSON.
  "skeletons_json"
]);
var SlpFormatError = class extends Error {
  labelsPath;
  formatId;
  unsupportedFeatures;
  constructor(options) {
    super(options.message);
    this.name = "SlpFormatError";
    this.labelsPath = options.labelsPath;
    this.formatId = options.formatId;
    this.unsupportedFeatures = options.unsupportedFeatures ?? [];
    Object.setPrototypeOf(this, new.target.prototype);
  }
};
var SlpTableError = class extends SlpFormatError {
  constructor(labelsPath, detail, formatId) {
    const path = isUrl(labelsPath) ? redactUrl(labelsPath) : labelsPath;
    super({
      message: `The SLEAP labels file '${path}' ${detail}`,
      labelsPath: path,
      formatId
    });
    this.name = "SlpTableError";
  }
};
function attrValue(attr) {
  if (attr !== null && typeof attr === "object" && !Array.isArray(attr) && !ArrayBuffer.isView(attr) && "value" in attr) {
    return attr.value;
  }
  return attr;
}
function featureName(entry) {
  const text = entry instanceof Uint8Array ? new TextDecoder().decode(entry) : String(entry);
  return text.replace(/\u0000+$/, "").trim();
}
function requiredFeatures(attr) {
  const value = attrValue(attr);
  if (value === void 0 || value === null) return [];
  const entries = Array.isArray(value) || ArrayBuffer.isView(value) && !(value instanceof Uint8Array) ? Array.from(value) : [value];
  return entries.map(featureName).filter((name) => name.length > 0);
}
function formatLabel(formatId) {
  return Number.isInteger(formatId) ? formatId.toFixed(1) : String(formatId);
}
function checkSlpFormat(source, metadataAttrs) {
  const attrs = metadataAttrs ?? {};
  const labelsPath = isUrl(source) ? redactUrl(source) : source;
  const rawFormatId = attrValue(attrs.format_id);
  const formatId = rawFormatId === void 0 || rawFormatId === null ? null : Number(rawFormatId);
  if (formatId !== null && formatId >= SLP_FORMAT_ID_LIMIT) {
    const readers = "It was written by a newer tool than this version of sleap-io.js knows. Open it with the tool that wrote it, or upgrade sleap-io.js.";
    throw new SlpFormatError({
      message: `The SLEAP labels file '${labelsPath}' is in SLP format ${formatLabel(formatId)}, which this version of sleap-io.js cannot read (it reads formats below ${formatLabel(SLP_FORMAT_ID_LIMIT)}). ` + readers,
      labelsPath,
      formatId
    });
  }
  const unsupported = [...new Set(requiredFeatures(attrs.required_features))].filter((name) => !SLP_SUPPORTED_FEATURES.has(name)).sort();
  if (unsupported.length > 0) {
    throw new SlpFormatError({
      message: `The SLEAP labels file '${labelsPath}'` + (formatId !== null && !Number.isNaN(formatId) ? ` (SLP format ${formatLabel(formatId)})` : "") + ` requires SLP features that this version of sleap-io.js does not support (${unsupported.join(", ")}). Open it with the tool that wrote it, such as a recent Python sleap-io, or upgrade sleap-io.js.`,
      labelsPath,
      formatId,
      unsupportedFeatures: unsupported
    });
  }
}
var FILTER_NAMES = {
  307: "bzip2",
  32e3: "LZF",
  32001: "Blosc",
  32004: "LZ4",
  32008: "Bitshuffle",
  32013: "ZFP",
  32015: "Zstandard",
  32017: "SZ",
  32026: "Blosc2"
};
var BUILTIN_HDF5_FILTERS = /* @__PURE__ */ new Set([
  1,
  2,
  3,
  4,
  5,
  6
]);
function hdfFilterName(id, stored) {
  return FILTER_NAMES[id] ?? (stored?.trim() || `HDF5 filter ${id}`);
}
var RESAVE_HINT = 'Re-save the file with Python sleap-io using compression="gzip" (or no compression) to open it here.';
var SlpReadError = class extends SlpFormatError {
  datasetPath;
  attribute;
  filter;
  filterMissing;
  variableLength;
  constructor(options) {
    const raw = options.labelsPath ?? "";
    const labelsPath = isUrl(raw) ? redactUrl(raw) : raw;
    const attribute = options.attribute ?? null;
    const filter = options.filter ?? null;
    const filterMissing = !!filter && options.filterMissing === true;
    const variableLength = options.variableLength === true;
    super({
      message: readErrorMessage(
        labelsPath,
        options.datasetPath,
        attribute,
        filter,
        filterMissing,
        variableLength
      ),
      labelsPath,
      formatId: options.formatId ?? null
    });
    this.name = "SlpReadError";
    this.datasetPath = options.datasetPath;
    this.attribute = attribute;
    this.filter = filter;
    this.filterMissing = filterMissing;
    this.variableLength = variableLength;
  }
};
function readErrorMessage(labelsPath, datasetPath, attribute, filter, filterMissing, variableLength) {
  const where = attribute ? `the attribute '${attribute}' of '${datasetPath}'` : `'${datasetPath}'`;
  const prefix = labelsPath ? `The SLEAP labels file '${labelsPath}' can't be read: ` : "Can't read an HDF5 file: ";
  if (filter && filterMissing) {
    return `${prefix}${where} uses ${filter.name} compression (HDF5 filter ${filter.id}), which sleap-io.js can't read. ${RESAVE_HINT}`;
  }
  if (filter && variableLength) {
    return `${prefix}reading ${where} failed. It holds variable-length values compressed with ${filter.name}, which needs h5wasm 0.11 or newer (or the file is damaged). ${RESAVE_HINT}`;
  }
  if (filter) {
    return `${prefix}reading ${where} failed. It uses ${filter.name} compression: the file may be damaged, or the ${filter.name} filter failed to load. ` + RESAVE_HINT;
  }
  return `${prefix}reading ${where} failed. The file may be damaged or truncated, or a remote read failed.`;
}
function isSlpReadError(err) {
  return err instanceof SlpReadError || typeof err === "object" && err !== null && err.name === "SlpReadError";
}
function rethrowReadError(err) {
  if (isSlpReadError(err)) throw err;
}
function withLabelsPath(err, labelsPath, formatId = null) {
  if (!(err instanceof SlpReadError) || err.labelsPath) return err;
  const named = new SlpReadError({
    datasetPath: err.datasetPath,
    attribute: err.attribute,
    filter: err.filter,
    filterMissing: err.filterMissing,
    variableLength: err.variableLength,
    labelsPath,
    formatId
  });
  named.stack = err.stack;
  return named;
}

// src/codecs/slp/columnar.ts
var VIDEO_IS_INDEX = /* @__PURE__ */ Symbol.for(
  "sleap-io.slp.videoIsIndex"
);
var COLUMNAR_TABLE = /* @__PURE__ */ Symbol.for(
  "sleap-io.slp.columnarTable"
);
var REQUIRED_COLUMNS = {
  frames: ["video", "frame_idx", "instance_id_start", "instance_id_end"],
  instances: [
    "instance_type",
    "frame_id",
    "skeleton",
    "point_id_start",
    "point_id_end"
  ],
  points: ["x", "y"],
  pred_points: ["x", "y"]
};
var OPTIONAL_COLUMNS = {
  frames: { is_negative: 0 },
  instances: {
    track: -1,
    from_predicted: -1,
    score: Number.NaN,
    tracking_score: Number.NaN
  },
  points: { visible: 0, verified: 0, labeled: 1 },
  pred_points: { visible: 0, verified: 0, labeled: 1, score: Number.NaN }
};
var KNOWN_COLUMNS = {
  frames: [
    ...REQUIRED_COLUMNS.frames,
    ...Object.keys(OPTIONAL_COLUMNS.frames),
    "frame_id"
  ],
  instances: [
    ...REQUIRED_COLUMNS.instances,
    ...Object.keys(OPTIONAL_COLUMNS.instances),
    "instance_id"
  ],
  points: [...REQUIRED_COLUMNS.points, ...Object.keys(OPTIONAL_COLUMNS.points)],
  pred_points: [
    ...REQUIRED_COLUMNS.pred_points,
    ...Object.keys(OPTIONAL_COLUMNS.pred_points)
  ]
};
var METADATA_SUBGROUP = "metadata";
function isKnownPoseColumn(table, name) {
  return KNOWN_COLUMNS[table].includes(name);
}
var KNOWN_BBOX_COLUMNS = [
  "x1",
  "y1",
  "x2",
  "y2",
  "angle",
  "video",
  "frame_idx",
  "track",
  "instance",
  "is_predicted",
  "score",
  "tracking_score",
  "category",
  "name",
  "source"
];
function unknownColumns(table, children) {
  const known = table === "bboxes" ? KNOWN_BBOX_COLUMNS : KNOWN_COLUMNS[table];
  return children.filter((name) => name !== METADATA_SUBGROUP && !known.includes(name)).map((name) => `${table}/${name}`);
}
function numberColumn(values) {
  if (!values) return new Float64Array(0);
  if (values instanceof Float64Array) return values;
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i += 1) out[i] = Number(values[i]);
  return out;
}
function poseTableFromColumns(table, columns, labelsPath) {
  const present = Object.keys(columns).filter((k) => columns[k] !== void 0);
  const missing = REQUIRED_COLUMNS[table].filter((c) => !present.includes(c));
  if (missing.length > 0) {
    throw new SlpTableError(
      labelsPath,
      `has a /${table} table without the required column(s) ${missing.join(", ")}.`,
      3
    );
  }
  const out = {};
  let rows = -1;
  let first = "";
  for (const name of present) {
    const values = numberColumn(columns[name]);
    if (rows === -1) {
      rows = values.length;
      first = name;
    }
    if (values.length !== rows) {
      throw new SlpTableError(
        labelsPath,
        `has /${table} columns of different lengths (${first}: ${rows} values, ${name}: ${values.length}).`,
        3
      );
    }
    out[name] = values;
  }
  rows = Math.max(rows, 0);
  const rowIds = () => Float64Array.from({ length: rows }, (_, i) => i);
  for (const [name, value] of Object.entries(OPTIONAL_COLUMNS[table])) {
    out[name] ??= new Float64Array(rows).fill(value);
  }
  const marks2 = out;
  marks2[COLUMNAR_TABLE] = true;
  if (table === "frames") {
    out.frame_id = rowIds();
    marks2[VIDEO_IS_INDEX] = true;
  } else if (table === "instances") {
    out.instance_id = rowIds();
  } else {
    out.complete = out.verified;
    const labeled = out.labeled;
    const visible = out.visible;
    for (let i = 0; i < rows; i += 1) {
      if (visible[i]) labeled[i] = 1;
    }
  }
  return out;
}
function isColumnarTable(table) {
  return !!table && !!table[COLUMNAR_TABLE];
}
function skipsInstanceRow(instances, row) {
  if (!isColumnarTable(instances)) return false;
  const type = Number(instances.instance_type?.[row]);
  return type !== 0 && type !== 1;
}
function hasSkippedInstanceRows(instances) {
  if (!isColumnarTable(instances)) return false;
  const types = instances.instance_type ?? [];
  for (let i = 0; i < types.length; i += 1) {
    if (types[i] !== 0 && types[i] !== 1) return true;
  }
  return false;
}
function countUnlabeledPoints(points) {
  const labeled = points?.labeled;
  if (!labeled) return 0;
  const visible = points?.visible ?? [];
  let count = 0;
  for (let i = 0; i < labeled.length; i += 1) {
    if (!Number(labeled[i]) && !Number(visible[i])) count += 1;
  }
  return count;
}
function checkPoseTables(options) {
  const { frames, instances, nPoints, nPredPoints, nVideos } = options;
  const col2 = (t, name) => t[name] ?? [];
  const start = col2(frames, "instance_id_start");
  const end = col2(frames, "instance_id_end");
  const video = col2(frames, "video");
  const nFrames = start.length;
  const nInstances = col2(instances, "instance_type").length;
  const problems = [];
  let rangesOk = true;
  for (let i = 0; i < nFrames; i += 1) {
    if (end[i] < start[i] || start[i] < 0 || i > 0 && start[i] < end[i - 1]) {
      rangesOk = false;
      break;
    }
  }
  if (!rangesOk) problems.push("/frames instance ranges decrease or overlap");
  const last = nFrames > 0 ? Number(end[nFrames - 1]) : 0;
  if (last !== nInstances) {
    problems.push(
      `/frames instance ranges end at ${last}, not at the instance count (${nInstances})`
    );
  }
  if (rangesOk) {
    const owner = new Float64Array(nInstances).fill(-1);
    for (let f = 0; f < nFrames; f += 1) {
      for (let i = start[f]; i < end[f] && i < nInstances; i += 1) {
        owner[i] = f;
      }
    }
    const frameId = col2(instances, "frame_id");
    for (let i = 0; i < nInstances; i += 1) {
      if (Number(frameId[i]) !== owner[i]) {
        problems.push("/instances frame_id disagrees with the /frames ranges");
        break;
      }
    }
  }
  const type = col2(instances, "instance_type");
  const pStart = col2(instances, "point_id_start");
  const pEnd = col2(instances, "point_id_end");
  for (const [instanceType, n, table] of [
    [0, nPoints, "points"],
    [1, nPredPoints, "pred_points"]
  ]) {
    if (n === null) continue;
    for (let i = 0; i < nInstances; i += 1) {
      if (Number(type[i]) !== instanceType) continue;
      if (pStart[i] < 0 || pEnd[i] < pStart[i] || pEnd[i] > n) {
        problems.push(
          `/instances point ranges fall outside /${table} (${n} rows)`
        );
        break;
      }
    }
  }
  const fromPredicted = col2(instances, "from_predicted");
  for (let i = 0; i < fromPredicted.length; i += 1) {
    if (fromPredicted[i] < -1 || fromPredicted[i] >= nInstances) {
      problems.push("/instances from_predicted is not an instance row");
      break;
    }
  }
  for (let i = 0; i < video.length; i += 1) {
    if (video[i] < 0 || video[i] >= nVideos) {
      problems.push(`/frames video is not one of the ${nVideos} videos`);
      break;
    }
  }
  if (problems.length > 0) {
    throw new SlpTableError(
      options.labelsPath,
      `has inconsistent pose tables: ${problems.join("; ")}.`,
      3
    );
  }
}
function negativeFrameKeysFromFrames(frames) {
  const keys = /* @__PURE__ */ new Set();
  const flags = frames.is_negative ?? [];
  for (let i = 0; i < flags.length; i += 1) {
    if (flags[i]) keys.add(`${frames.video[i]}:${frames.frame_idx[i]}`);
  }
  return keys;
}

// src/codecs/slp/columnar-tables.ts
var FORMAT3_TABLES = [
  "rois",
  "masks",
  "masks/score_maps",
  "label_images",
  "label_images/objects",
  "label_images/score_maps",
  "identity/links",
  "categories/links",
  "session_data/frame_groups",
  "session_data/instance_groups",
  "session_data/instance_group_members"
];
var SPATIAL = ["scale_x", "scale_y", "offset_x", "offset_y"];
var SPATIAL_DEFAULTS = { scale_x: 1, scale_y: 1, offset_x: 0, offset_y: 0 };
var SCORE_MAP_COLUMNS = [
  "data_start",
  "data_end",
  "height",
  "width",
  ...SPATIAL
];
var TABLE_SPECS = {
  rois: {
    numbers: [
      "annotation_type",
      "video",
      "frame_idx",
      "track",
      "instance",
      "is_predicted",
      "score",
      "tracking_score",
      "wkb_start",
      "wkb_end"
    ],
    strings: ["name", "category", "source"],
    defaults: {
      annotation_type: 0,
      instance: -1,
      is_predicted: 0,
      score: Number.NaN,
      tracking_score: Number.NaN,
      name: "",
      category: "",
      source: ""
    },
    buffer: "wkb"
  },
  masks: {
    numbers: [
      "height",
      "width",
      "annotation_type",
      "video",
      "frame_idx",
      "track",
      "instance",
      "from_predicted",
      "is_predicted",
      "score",
      "tracking_score",
      "rle_start",
      "rle_end",
      ...SPATIAL
    ],
    strings: ["name", "category", "source"],
    defaults: {
      annotation_type: 2,
      instance: -1,
      from_predicted: -1,
      is_predicted: 0,
      score: Number.NaN,
      tracking_score: Number.NaN,
      ...SPATIAL_DEFAULTS,
      name: "",
      category: "",
      source: ""
    },
    buffer: "rle"
  },
  "masks/score_maps": {
    numbers: ["mask_idx", ...SCORE_MAP_COLUMNS],
    strings: [],
    defaults: SPATIAL_DEFAULTS,
    buffer: "data"
  },
  label_images: {
    numbers: [
      "video",
      "frame_idx",
      "height",
      "width",
      "n_objects",
      "objects_start",
      "data_start",
      "data_end",
      "is_predicted",
      "score",
      ...SPATIAL
    ],
    strings: ["source"],
    defaults: {
      is_predicted: 0,
      score: Number.NaN,
      ...SPATIAL_DEFAULTS,
      source: ""
    },
    buffer: "data"
  },
  "label_images/objects": {
    numbers: ["label_id", "track", "instance", "score", "tracking_score"],
    strings: ["name", "category"],
    defaults: {
      score: Number.NaN,
      tracking_score: Number.NaN,
      name: "",
      category: ""
    }
  },
  "label_images/score_maps": {
    numbers: ["li_idx", ...SCORE_MAP_COLUMNS],
    strings: [],
    defaults: SPATIAL_DEFAULTS,
    buffer: "data"
  },
  "identity/links": {
    numbers: ["owner_type", "owner_id", "identity_idx", "identity_score"],
    strings: [],
    defaults: {}
  },
  "categories/links": {
    numbers: ["owner_type", "owner_id", "category_idx", "category_score"],
    strings: [],
    defaults: {}
  },
  "session_data/frame_groups": {
    numbers: ["frame_idx", "ig_start", "ig_end"],
    strings: [],
    defaults: {}
  },
  "session_data/instance_groups": {
    numbers: [
      "identity_idx",
      "score",
      "instance_3d_score",
      "pts3d_start",
      "pts3d_end",
      "pts3d_predicted",
      "member_start",
      "member_end"
    ],
    strings: [],
    defaults: {}
  },
  "session_data/instance_group_members": {
    numbers: ["camera", "lf", "inst"],
    strings: [],
    defaults: {}
  }
};
function isKnownTableColumn(table, name) {
  const spec = TABLE_SPECS[table];
  return spec.numbers.includes(name) || spec.strings.includes(name);
}
function unknownTableColumns(table, datasets) {
  const buffer = TABLE_SPECS[table].buffer;
  return datasets.filter((name) => name !== buffer && !isKnownTableColumn(table, name)).map((name) => `${table}/${name}`);
}
var KNOWN_SUBTABLES = {
  masks: ["score_maps"],
  label_images: ["objects", "score_maps"]
};
function unknownTableGroups(table, groups) {
  const known = KNOWN_SUBTABLES[table] ?? [];
  return groups.filter((name) => !known.includes(name)).map((name) => `${table}/${name}`);
}
function decodeString(value) {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return new TextDecoder().decode(value);
  return value === null || value === void 0 ? "" : String(value);
}
function tableFromColumns(table, columns, labelsPath, unknownLengths = {}) {
  const spec = TABLE_SPECS[table];
  const present = Object.keys(columns).filter((k) => columns[k] !== void 0);
  const missing = [...spec.numbers, ...spec.strings].filter(
    (c) => !(c in spec.defaults) && !present.includes(c)
  );
  if (missing.length > 0) {
    throw new SlpTableError(
      labelsPath,
      `has a /${table} table without the required column(s) ${missing.join(", ")}.`,
      3
    );
  }
  const out = {};
  let rows = -1;
  let first = "";
  for (const name of present) {
    const raw = columns[name];
    const values = spec.strings.includes(name) ? Array.from(raw, decodeString) : numberColumn(raw);
    if (rows === -1) {
      rows = values.length;
      first = name;
    }
    if (values.length !== rows) {
      throw new SlpTableError(
        labelsPath,
        `has /${table} columns of different lengths (${first}: ${rows} values, ${name}: ${values.length}).`,
        3
      );
    }
    out[name] = values;
  }
  for (const [name, length] of Object.entries(unknownLengths)) {
    if (rows !== -1 && length !== rows) {
      throw new SlpTableError(
        labelsPath,
        `has /${table} columns of different lengths (${first}: ${rows} values, ${name}: ${length}).`,
        3
      );
    }
  }
  rows = Math.max(rows, 0);
  for (const [name, value] of Object.entries(spec.defaults)) {
    if (out[name] !== void 0) continue;
    out[name] = typeof value === "string" ? new Array(rows).fill(value) : new Float64Array(rows).fill(value);
  }
  out[COLUMNAR_TABLE] = true;
  return out;
}
function tableRows(table) {
  if (!table) return 0;
  for (const column of Object.values(table)) {
    if (column && typeof column.length === "number") return column.length;
  }
  return 0;
}
var col = (table, name) => table[name] ?? [];
function spanOutOfRange(start, end, n) {
  for (let i = 0; i < start.length; i += 1) {
    if (start[i] < 0 || end[i] < start[i] || end[i] > n) return true;
  }
  return false;
}
function indexOutOfRange(values, n, optional = true) {
  const lowest = optional ? -1 : 0;
  for (let i = 0; i < values.length; i += 1) {
    if (values[i] < lowest || values[i] >= n) return true;
  }
  return false;
}
function annotationProblems(table, rows, counts, withVideo) {
  const problems = [];
  const targets = [
    ["track", counts.nTracks, "tracks"],
    ["instance", counts.nInstances, "instances"]
  ];
  if (withVideo) targets.unshift(["video", counts.nVideos, "videos"]);
  for (const [column, n, what] of targets) {
    if (indexOutOfRange(col(rows, column), n)) {
      problems.push(`/${table} ${column} is not one of the ${n} ${what}`);
    }
  }
  return problems;
}
function reportTableProblems(labelsPath, problems) {
  if (problems.length === 0) return;
  throw new SlpTableError(
    labelsPath,
    `has inconsistent tables: ${problems.join("; ")}.`,
    3
  );
}
function roiProblems(rows, nBytes, counts) {
  const problems = annotationProblems("rois", rows, counts, true);
  if (spanOutOfRange(col(rows, "wkb_start"), col(rows, "wkb_end"), nBytes)) {
    problems.push(`/rois wkb ranges fall outside the buffer (${nBytes})`);
  }
  return problems;
}
function maskProblems(rows, nBytes, counts) {
  const problems = annotationProblems("masks", rows, counts, true);
  if (indexOutOfRange(col(rows, "from_predicted"), tableRows(rows))) {
    problems.push("/masks from_predicted is not a mask row");
  }
  if (spanOutOfRange(col(rows, "rle_start"), col(rows, "rle_end"), nBytes)) {
    problems.push(`/masks rle ranges fall outside the buffer (${nBytes})`);
  }
  return problems;
}
function scoreMapProblems(table, rows, nOwners, nBytes) {
  const index = table === "masks/score_maps" ? "mask_idx" : "li_idx";
  const owner = table === "masks/score_maps" ? "masks" : "label_images";
  const problems = [];
  if (indexOutOfRange(col(rows, index), nOwners, false)) {
    problems.push(`/${table} ${index} is not one of the ${nOwners} /${owner}`);
  }
  if (spanOutOfRange(col(rows, "data_start"), col(rows, "data_end"), nBytes)) {
    problems.push(`/${table} ranges fall outside the buffer (${nBytes})`);
  }
  return problems;
}
function labelImageProblems(rows, objects, data, counts) {
  const problems = [];
  if (indexOutOfRange(col(rows, "video"), counts.nVideos)) {
    problems.push(
      `/label_images video is not one of the ${counts.nVideos} videos`
    );
  }
  const start = col(rows, "objects_start");
  const count = col(rows, "n_objects");
  const nObjects = tableRows(objects);
  for (let i = 0; i < start.length; i += 1) {
    const end = start[i] + count[i];
    if (start[i] < 0 || end < start[i] || end > nObjects) {
      problems.push(
        `/label_images object ranges fall outside /label_images/objects (${nObjects} rows)`
      );
      break;
    }
  }
  const n = tableRows(rows);
  if (data === null) {
    problems.push("/label_images has no pixel data");
  } else if (data.length === 3) {
    if (data[0] < n) {
      problems.push(
        `/label_images has ${n} rows but ${data[0]} frames of data`
      );
    }
  } else if (spanOutOfRange(col(rows, "data_start"), col(rows, "data_end"), data[0] ?? 0)) {
    problems.push(
      `/label_images data ranges fall outside the buffer (${data[0] ?? 0})`
    );
  }
  return [
    ...problems,
    ...annotationProblems("label_images/objects", objects, counts, false)
  ];
}
function linkProblems(table, rows, nCatalog) {
  const index = table === "identity/links" ? "identity_idx" : "category_idx";
  if (nCatalog === null || !indexOutOfRange(col(rows, index), nCatalog, false)) {
    return [];
  }
  return [`/${table} ${index} is not one of the ${nCatalog} catalog entries`];
}
function sessionProblems(options) {
  const { frameGroups, instanceGroups: groups, members } = options;
  const problems = [];
  const nGroups = tableRows(groups);
  const nMembers = tableRows(members);
  if (spanOutOfRange(
    col(frameGroups, "ig_start"),
    col(frameGroups, "ig_end"),
    nGroups
  )) {
    problems.push(
      `/session_data/frame_groups ranges fall outside instance_groups (${nGroups} rows)`
    );
  }
  if (spanOutOfRange(
    col(groups, "member_start"),
    col(groups, "member_end"),
    nMembers
  )) {
    problems.push(
      `/session_data/instance_groups ranges fall outside instance_group_members (${nMembers} rows)`
    );
  }
  const start = col(groups, "pts3d_start");
  const end = col(groups, "pts3d_end");
  const predicted = col(groups, "pts3d_predicted");
  for (const [isPredicted, name, n] of [
    [false, "points_3d", options.nPoints3d],
    [true, "pred_points_3d", options.nPredPoints3d]
  ]) {
    for (let i = 0; i < start.length; i += 1) {
      if (start[i] < 0 || !!predicted[i] !== isPredicted) continue;
      if (end[i] < start[i] || end[i] > n) {
        problems.push(
          `/session_data/instance_groups 3D ranges fall outside ${name} (${n} rows)`
        );
        break;
      }
    }
  }
  if (indexOutOfRange(col(groups, "identity_idx"), options.nIdentities)) {
    problems.push(
      `/session_data/instance_groups identity_idx is not one of the ${options.nIdentities} identities`
    );
  }
  if (options.nFrames !== null && indexOutOfRange(col(members, "lf"), options.nFrames, false)) {
    problems.push(
      `/session_data/instance_group_members lf is not one of the ${options.nFrames} frames`
    );
  }
  const camera = col(members, "camera");
  const inst = col(members, "inst");
  for (let i = 0; i < camera.length; i += 1) {
    if (camera[i] < 0 || inst[i] < 0) {
      problems.push(
        "/session_data/instance_group_members has negative indices"
      );
      break;
    }
  }
  return problems;
}

// src/codecs/slp/column-carry.ts
var ColumnCarry = class {
  tables;
  constructor(tables) {
    this.tables = new Map(tables ?? []);
  }
  /** Whether any table has columns to carry. */
  get size() {
    return this.tables.size;
  }
  /** The table names, as paths like `/points`. */
  tablePaths() {
    return [...this.tables.keys()].map((name) => `/${name}`);
  }
};
function permuteColumns(columns, order) {
  const out = {};
  for (const [name, column] of Object.entries(columns)) {
    const values = column.values;
    const width = (column.shape ?? [0]).slice(1).reduce((a, b) => a * b, 1);
    const picked = order.flatMap(
      (row) => Array.from({ length: width }, (_, k) => values[row * width + k])
    );
    out[name] = {
      ...column.shape ? { shape: column.shape } : {},
      dtype: column.dtype,
      values: column.dtype === "S" ? picked : typeof picked[0] === "bigint" ? BigInt64Array.from(picked) : Float64Array.from(picked)
    };
  }
  return out;
}
function sameOwner(a, b) {
  return a === b || typeof a === "number" && typeof b === "number" && a === b;
}
function sameKey(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameOwner(a[i], b[i])) return false;
  }
  return true;
}
function columnList(table) {
  return Object.keys(table.columns).join(", ");
}
var CarrySession = class {
  carry;
  consumed = /* @__PURE__ */ new Set();
  constructor(carry) {
    this.carry = carry && carry.size > 0 ? carry : null;
  }
  /**
   * The carried columns of `table` when `keys` (one per row being written,
   * in order) are the owners the columns were read with; otherwise none, with
   * a warning when there were columns to write.
   */
  columnsFor(table, keys) {
    const carried = this.carry?.tables.get(table);
    if (!carried) return {};
    this.consumed.add(table);
    const owners = carried.owners;
    if (owners !== null && owners.length === keys.length && owners.every((owner, i) => sameKey(owner, keys[i]))) {
      return { ...carried.columns };
    }
    const byValue = owners !== null && table.endsWith("/links");
    if (byValue && owners.length === keys.length) {
      const rowOf = /* @__PURE__ */ new Map();
      owners.forEach((owner, i) => {
        rowOf.set(JSON.stringify(owner), i);
      });
      const order = keys.map((key) => rowOf.get(JSON.stringify(key)));
      if (rowOf.size === owners.length && order.every((row) => row !== void 0)) {
        return permuteColumns(carried.columns, order);
      }
    }
    warnDropped(table, carried, "changed");
    return {};
  }
  /**
   * Warn about carried columns of tables the save wrote no rows for (every
   * record of the table is gone, so its unknown columns are dropped).
   */
  finish() {
    if (!this.carry) return;
    for (const [table, carried] of this.carry.tables) {
      if (!this.consumed.has(table)) warnDropped(table, carried, "changed");
    }
  }
};
function warnDropped(table, carried, reason) {
  const why = reason === "legacy" ? "the SLP 2.x layout cannot store them" : "its records changed since the file was loaded, so its rows no longer line up";
  console.warn(
    `Unknown column(s) ${columnList(carried)} of /${table} were not saved: ${why}.`
  );
}
function warnDroppedCarry(carry) {
  if (!carry) return;
  for (const [table, carried] of carry.tables) {
    warnDropped(table, carried, "legacy");
  }
}

// src/codecs/slp/carry-read.ts
var POSE_TABLES = [
  "frames",
  "instances",
  "points",
  "pred_points"
];
var CARRIED_TABLES = [
  ...POSE_TABLES,
  "bboxes",
  ...FORMAT3_TABLES
];
var METADATA_TABLES = [
  "instances",
  "frames",
  "bboxes",
  "points",
  "pred_points"
];
function isUnknownColumn(table, name) {
  if (name === METADATA_SUBGROUP) return false;
  if (POSE_TABLES.includes(table)) {
    return !isKnownPoseColumn(table, name);
  }
  if (table === "bboxes") return !KNOWN_BBOX_COLUMNS.includes(name);
  const spec = TABLE_SPECS[table];
  if (!spec) return false;
  return name !== spec.buffer && !isKnownTableColumn(table, name);
}
function carriedDtype(info) {
  if (!info || !Array.isArray(info.shape) || info.shape.length < 1) {
    return null;
  }
  const size = info.size ?? 8;
  switch (info.type) {
    case 0: {
      const chars = { 1: "b", 2: "h", 4: "i", 8: "q" };
      const c = chars[size];
      return c ? `<${info.signed === false ? c.toUpperCase() : c}` : null;
    }
    case 1:
      return size === 4 ? "<f" : size === 8 ? "<d" : null;
    case 3:
      return info.shape.length === 1 ? "S" : null;
    case 8:
      return size === 1 ? "<B" : null;
    default:
      return null;
  }
}
function isCarriable(info) {
  return carriedDtype(info) !== null;
}
function carriedColumn(info, values) {
  const dtype = carriedDtype(info);
  if (dtype === null || values === null || values === void 0) return null;
  const shape = info?.shape ?? [];
  if (dtype === "S") {
    const list = Array.from(
      values,
      (v) => v instanceof Uint8Array ? new TextDecoder().decode(v).replace(/\0+$/, "") : String(v ?? "")
    );
    return { values: list, dtype };
  }
  if (typeof values !== "object" || !("length" in values)) {
    return null;
  }
  return {
    values,
    dtype,
    ...shape.length > 1 ? { shape: [...shape] } : {}
  };
}
function unreadTableMembers(table, members) {
  const own = POSE_TABLES.includes(table) || table === "bboxes";
  const out = [];
  for (const m of members) {
    if (m.group) {
      if (own && m.name !== METADATA_SUBGROUP) out.push(`${table}/${m.name}`);
    } else if (isUnknownColumn(table, m.name) && !isCarriable(m.info)) {
      out.push(`${table}/${m.name}`);
    }
  }
  return out;
}
function unreadMetadataMembers(table, members, read) {
  return members.filter((key) => !read.includes(key)).map((key) => `${table}/${METADATA_SUBGROUP}/${key}`);
}
function keysOf(owners) {
  if (owners.some((o) => o === void 0)) return null;
  return owners.map((o) => [o]);
}
function pointOwnerKeys(spans, rows) {
  spans.sort((a, b) => a[0] - b[0]);
  let position = 0;
  for (const [start, end, owner] of spans) {
    if (start !== position || owner === void 0) return null;
    position = end;
  }
  return position === rows ? spans.map(([, , owner, points]) => [owner, points]) : null;
}
function sessionCarryOwners(sessions, table) {
  const frameGroups = [];
  const instanceGroups = [];
  for (const session of sessions) {
    for (const fg of session.frameGroups.values()) {
      if (fg.instanceGroups.length === 0) continue;
      frameGroups.push(fg);
      for (const ig of fg.instanceGroups) {
        instanceGroups.push([ig, session.cameraGroup.cameras]);
      }
    }
  }
  if (frameGroups.length !== table.nFrameGroups || instanceGroups.length !== table.memberStart.length) {
    return void 0;
  }
  const members = [];
  instanceGroups.forEach(([ig, cameras], k) => {
    for (let r = Number(table.memberStart[k]); r < Number(table.memberEnd[k]); r++) {
      members.push([ig, cameras[Number(table.camera[r])]]);
    }
  });
  return {
    frameGroups,
    instanceGroups: instanceGroups.map(([ig]) => ig),
    members
  };
}
function buildColumnCarry(unknown, owners, tables = CARRIED_TABLES) {
  const entries = [];
  for (const table of tables) {
    const columns = unknown[table];
    if (!columns || Object.keys(columns).length === 0) continue;
    entries.push([table, { owners: ownerKeys(table, owners), columns }]);
  }
  return entries.length > 0 ? new ColumnCarry(entries) : null;
}
function ownerKeys(table, o) {
  switch (table) {
    case "frames":
      return o.frames ? keysOf(o.frames) : null;
    case "instances":
      return o.instances ? keysOf(o.instances) : null;
    case "points":
    case "pred_points": {
      if (!o.instances || !o.instanceRows) return null;
      const want = table === "points" ? 0 : 1;
      const spans = [];
      const { type, start, end } = o.instanceRows;
      for (let i = 0; i < type.length; i++) {
        if (Number(type[i]) !== want) continue;
        const owner = o.instances[i];
        spans.push([
          Number(start[i]),
          Number(end[i]),
          owner,
          owner && o.pointsOf ? o.pointsOf(owner) : void 0
        ]);
      }
      return pointOwnerKeys(
        spans,
        (table === "points" ? o.nPoints : o.nPredPoints) ?? 0
      );
    }
    case "rois":
      return o.rois ? keysOf(o.rois) : null;
    case "bboxes":
      return o.bboxes ? keysOf(o.bboxes) : null;
    case "masks":
      return o.masks ? keysOf(o.masks) : null;
    case "masks/score_maps":
      return o.masks && o.maskScoreMapOwners ? keysOf(Array.from(o.maskScoreMapOwners, (i) => o.masks?.[Number(i)])) : null;
    case "label_images":
      return o.labelImages ? keysOf(o.labelImages) : null;
    case "label_images/objects":
      return o.labelImageObjects ? keysOf(o.labelImageObjects) : null;
    case "label_images/score_maps":
      return o.labelImages && o.labelImageScoreMapOwners ? keysOf(
        Array.from(
          o.labelImageScoreMapOwners,
          (i) => o.labelImages?.[Number(i)]
        )
      ) : null;
    case "identity/links":
      return o.identityLinks ? o.identityLinks.map((k) => [...k]) : null;
    case "categories/links":
      return o.categoryLinks ? o.categoryLinks.map((k) => [...k]) : null;
    case "session_data/frame_groups":
      return o.sessions ? keysOf(o.sessions.frameGroups) : null;
    case "session_data/instance_groups":
      return o.sessions ? keysOf(o.sessions.instanceGroups) : null;
    case "session_data/instance_group_members":
      return o.sessions?.members.every((k) => k[1] !== void 0) ? o.sessions.members.map((k) => [...k]) : null;
    default:
      return null;
  }
}

// src/model/instance3d.ts
var Instance3D = class {
  points;
  skeleton;
  score;
  metadata;
  constructor(options) {
    this.points = options.points;
    this.skeleton = options.skeleton;
    this.score = options.score;
    this.metadata = options?.metadata ?? {};
  }
  get nVisible() {
    if (!this.points) return 0;
    return this.points.filter((p) => !p.some(Number.isNaN)).length;
  }
  get isEmpty() {
    return this.nVisible === 0;
  }
};
var PredictedInstance3D = class extends Instance3D {
  pointScores;
  constructor(options) {
    super(options);
    this.pointScores = options.pointScores;
  }
};

// src/codecs/slp/format3.ts
var LOSSLESS_FORMAT3_ASKS = true;
var METADATA_TABLE_NAMES = [
  "instances",
  "frames",
  "bboxes",
  "points",
  "pred_points"
];
var METADATA_TABLE_WORDS = {
  instances: "instance",
  frames: "frame",
  bboxes: "bounding box",
  points: "point",
  pred_points: "predicted point"
};
function formatLabel2(formatId) {
  return Number.isInteger(formatId) ? formatId.toFixed(1) : String(formatId);
}
function safePath(source) {
  return isUrl(source) ? redactUrl(source) : source;
}
function describeDrops(summary) {
  const drops = [];
  if (summary.unlabeledPoints > 0) {
    drops.push(
      `${summary.unlabeledPoints} unlabelled point(s) (saved as hidden points with no location)`
    );
  }
  for (const table of METADATA_TABLE_NAMES) {
    const keys = summary.metadataKeys[table];
    if (keys.length > 0) {
      drops.push(
        `${METADATA_TABLE_WORDS[table]} metadata (${keys.join(", ")})`
      );
    }
  }
  if (summary.unknownColumns.length > 0) {
    drops.push(`unknown columns (${summary.unknownColumns.join(", ")})`);
  }
  if (summary.unreadTables.length > 0) {
    drops.push(
      `what this version does not read (${summary.unreadTables.join(", ")})`
    );
  }
  return drops;
}
var SlpFormat3ChoiceError = class extends SlpFormatError {
  summary;
  constructor(labelsPath, summary) {
    const path = safePath(labelsPath);
    const drops = describeDrops(summary);
    const unread = summary.unreadTables;
    super({
      message: `The SLEAP labels file '${path}' is in SLP format ${formatLabel2(summary.formatId)}, which SLEAP and sleap-io < 0.10 cannot open.` + (unread.length > 0 ? ` It holds what this version does not read (${unread.join(", ")}), which a save in either layout would drop, so it is not opened without the format3 option.` : "") + " Saving it in the 2.x layout would " + (drops.length > 0 ? `drop ${drops.join("; ")}.` : "drop nothing.") + ` Open it with the option format3: "keep" to save it in format ${formatLabel2(summary.formatId)}, format3: "view" to load it read-only, or format3: "edit" to save it in the 2.x layout.`,
      labelsPath: path,
      formatId: summary.formatId
    });
    this.name = "SlpFormat3ChoiceError";
    this.summary = summary;
  }
};
var SlpViewOnlyError = class extends Error {
  sourceFormat;
  constructor(sourceFormat) {
    super(
      `These labels were loaded from '${sourceFormat.labelsPath}' (SLP format ${formatLabel2(sourceFormat.formatId)}) for viewing only (format3: "view"), so they cannot be saved. Load the file without format3 (or with format3: "keep") to save it in format ${formatLabel2(sourceFormat.formatId)}, or with format3: "edit" to save it in the 2.x layout` + (() => {
        const drops = describeDrops(sourceFormat.summary);
        return drops.length > 0 ? `, which drops ${drops.join("; ")}` : "";
      })() + "."
    );
    this.name = "SlpViewOnlyError";
    this.sourceFormat = sourceFormat;
    Object.setPrototypeOf(this, new.target.prototype);
  }
};
function freezeSummary(summary) {
  return Object.freeze({
    ...summary,
    metadataKeys: Object.freeze(
      Object.fromEntries(
        METADATA_TABLE_NAMES.map((table) => [
          table,
          Object.freeze([...summary.metadataKeys[table]])
        ])
      )
    ),
    unknownColumns: Object.freeze([
      ...summary.unknownColumns
    ]),
    unreadTables: Object.freeze([
      ...summary.unreadTables
    ])
  });
}
var READ_TOP_LEVEL = /* @__PURE__ */ new Set([
  "metadata",
  "skeletons_json",
  "videos_json",
  "tracks_json",
  "suggestions_json",
  "sessions_json",
  "session_data",
  "identity",
  "identities_json",
  "embeddings",
  "categories",
  "frames",
  "instances",
  "points",
  "pred_points",
  "negative_frames",
  "video_crops",
  "bboxes",
  "centroids",
  "rois",
  "roi_wkb",
  "roi_categories",
  "roi_names",
  "roi_sources",
  "masks",
  "mask_rle",
  "mask_categories",
  "mask_names",
  "mask_sources",
  "mask_score_map_index",
  "mask_score_maps",
  "label_images",
  "label_image_objects",
  "label_image_data",
  "label_image_sources",
  "label_image_obj_categories",
  "label_image_obj_names",
  "label_image_score_map_index",
  "label_image_score_maps",
  "preview"
]);
var READ_GROUP_MEMBERS = {
  identity: /* @__PURE__ */ new Set(["name", "meta_owner", "meta_key", "meta_val", "links"]),
  categories: /* @__PURE__ */ new Set(["name", "meta_owner", "meta_key", "meta_val", "links"]),
  embeddings: /* @__PURE__ */ new Set([
    "vectors",
    "owner_type",
    "owner_id",
    "category_vectors",
    "category_owner_type",
    "category_owner_id"
  ]),
  session_data: /* @__PURE__ */ new Set([
    "frame_groups",
    "instance_groups",
    "instance_group_members",
    "points_3d",
    "pred_points_3d",
    "frame_group_meta",
    "instance_group_meta"
  ])
};
var PARTLY_READ_GROUPS = Object.keys(READ_GROUP_MEMBERS);
function unreadMembers(options) {
  const out = [];
  for (const name of options.root) {
    if (READ_TOP_LEVEL.has(name) || /^video\d+$/.test(name)) continue;
    if (name === "provenance_json" && options.provenanceInMetadata) continue;
    out.push(name);
  }
  for (const [group, members] of Object.entries(options.groups)) {
    const read = READ_GROUP_MEMBERS[group];
    if (!read) continue;
    for (const name of members) {
      if (!read.has(name)) out.push(`${group}/${name}`);
    }
  }
  return out.sort();
}
function buildFormat3Summary(options) {
  const unlabeledPoints = options.unlabeledUserPoints + options.unlabeledPredictedPoints;
  const metadataKeys2 = Object.fromEntries(
    METADATA_TABLE_NAMES.map((table) => [
      table,
      [...options.metadataKeys[table]].sort()
    ])
  );
  return {
    formatId: options.formatId,
    unlabeledPoints,
    unlabeledUserPoints: options.unlabeledUserPoints,
    unlabeledPredictedPoints: options.unlabeledPredictedPoints,
    metadataKeys: metadataKeys2,
    unknownColumns: [...options.unknownColumns].sort(),
    unreadTables: [...options.unreadTables ?? []].sort(),
    lossless: unlabeledPoints === 0 && METADATA_TABLE_NAMES.every((t) => metadataKeys2[t].length === 0) && options.unknownColumns.length === 0 && (options.unreadTables ?? []).length === 0
  };
}
function chooseFormat3Access(labelsPath, summary, choice, metadataKinds) {
  checkFormat3Option(choice);
  let access;
  if (choice === void 0 && summary.unreadTables.length > 0) {
    throw new SlpFormat3ChoiceError(labelsPath, summary);
  }
  if (choice === "ask") {
    if (!(summary.lossless && !LOSSLESS_FORMAT3_ASKS)) {
      throw new SlpFormat3ChoiceError(labelsPath, summary);
    }
    access = "keep";
  } else {
    access = choice ?? "keep";
  }
  const kinds = metadataKinds && METADATA_TABLE_NAMES.some(
    (t) => Object.keys(metadataKinds[t] ?? {}).length > 0
  ) ? Object.freeze(
    Object.fromEntries(
      METADATA_TABLE_NAMES.map((t) => [
        t,
        Object.freeze({ ...metadataKinds[t] ?? {} })
      ])
    )
  ) : void 0;
  return Object.freeze({
    formatId: summary.formatId,
    access,
    summary: freezeSummary(summary),
    labelsPath: safePath(labelsPath),
    ...kinds ? { metadataKinds: kinds } : {}
  });
}
function checkFormat3Option(choice) {
  if (choice !== void 0 && choice !== "keep" && choice !== "view" && choice !== "edit" && choice !== "ask") {
    throw new TypeError(
      `format3 must be "keep", "view", "edit" or "ask", got ${JSON.stringify(choice)}.`
    );
  }
}
function isFormat3(formatId) {
  return formatId >= 3;
}
function metadataKindFromH5(meta, kindAttr) {
  if (!meta || !Array.isArray(meta.shape) || meta.shape.length !== 1) {
    return null;
  }
  switch (meta.type) {
    case 0:
      return kindAttrValue(kindAttr) === "bool" ? "bool" : "int";
    case 1:
      return "float";
    case 3:
      return "str";
    case 8: {
      const names = Object.keys(meta.enum_type?.members ?? {}).sort();
      return names.length === 2 && names[0] === "FALSE" && names[1] === "TRUE" ? "bool" : "int";
    }
    default:
      return null;
  }
}
function kindAttrValue(value) {
  if (value === null || value === void 0) return null;
  if (typeof value === "string") return value.replace(/\0+$/, "");
  if (value instanceof Uint8Array) {
    return new TextDecoder().decode(value).replace(/\0+$/, "");
  }
  if (typeof value === "object" && "value" in value) {
    return kindAttrValue(value.value);
  }
  return null;
}
function checkMetadataColumns(table, columns, rows, labelsPath) {
  for (const [key, column] of Object.entries(columns)) {
    if (column.values.length !== rows || column.present !== null && column.present.length !== rows) {
      throw new SlpTableError(
        labelsPath,
        `has /${table}/metadata/${key} without one row per record (${rows}).`,
        3
      );
    }
  }
}
function metadataColumn(kind, values, present) {
  if (kind === null || values === null || values === void 0) return null;
  if (typeof values !== "object" || !("length" in values)) {
    return null;
  }
  return {
    kind,
    values,
    present: present === null || present === void 0 ? null : present
  };
}
function metadataKindsOf(columns) {
  const out = {};
  for (const [key, column] of Object.entries(columns ?? {})) {
    out[key] = column.kind;
  }
  return out;
}
function metadataKeysByTable(columns) {
  return Object.fromEntries(
    METADATA_TABLE_NAMES.map((t) => [t, metadataKeys(columns[t])])
  );
}
function metadataKindsByTable(columns) {
  return Object.fromEntries(
    METADATA_TABLE_NAMES.map((t) => [t, metadataKindsOf(columns[t])])
  );
}

// src/codecs/slp/jsfive.ts
import * as hdf5 from "jsfive";

// src/codecs/slp/lzf.ts
var LzfDecodeError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "LzfDecodeError";
  }
};
function lzfDecompress(input, size) {
  let out = new Uint8Array(Math.max(size, 1));
  let op = 0;
  let ip = 0;
  const need = (n) => {
    if (op + n <= out.length) return;
    const grown = new Uint8Array(Math.max(out.length * 2, op + n));
    grown.set(out);
    out = grown;
  };
  while (ip < input.length) {
    const ctrl = input[ip++];
    if (ctrl < 32) {
      const n = ctrl + 1;
      if (ip + n > input.length) throw new LzfDecodeError("truncated literal");
      need(n);
      out.set(input.subarray(ip, ip + n), op);
      ip += n;
      op += n;
    } else {
      let len = ctrl >> 5;
      if (len === 7) {
        if (ip >= input.length) throw new LzfDecodeError("truncated length");
        len += input[ip++];
      }
      if (ip >= input.length) throw new LzfDecodeError("truncated reference");
      let ref = op - ((ctrl & 31) << 8) - 1 - input[ip++];
      if (ref < 0) throw new LzfDecodeError("reference before the start");
      len += 2;
      need(len);
      for (let i = 0; i < len; i += 1) out[op++] = out[ref++];
    }
  }
  return out.subarray(0, op);
}
function lzfFilter(buf, _itemsize, clientData) {
  const expected = Number(clientData?.[2] ?? 0);
  const out = lzfDecompress(
    new Uint8Array(buf),
    expected || buf.byteLength * 4
  );
  if (out.length < expected) {
    throw new LzfDecodeError(
      `chunk decoded to ${out.length} of ${expected} bytes`
    );
  }
  return out.slice().buffer;
}

// src/codecs/slp/jsfive.ts
var LZF_FILTER_ID = 32e3;
function registerLzf() {
  const filters = hdf5.Filters;
  if (filters && !filters.has(LZF_FILTER_ID)) {
    filters.set(LZF_FILTER_ID, lzfFilter);
  }
}
function openJsfiveFile(source, filename) {
  let buffer;
  if (source instanceof Uint8Array) {
    const slice = source.buffer.slice(
      source.byteOffset,
      source.byteOffset + source.byteLength
    );
    buffer = slice;
  } else {
    buffer = source;
  }
  registerLzf();
  const file = new hdf5.File(buffer, filename ?? "data.slp");
  return {
    get: (path) => {
      try {
        const item = file.get(path);
        if (!item) return null;
        return item;
      } catch {
        return null;
      }
    },
    keys: file.keys,
    close: () => {
    }
  };
}
function isDataset(item) {
  if (!item) return false;
  return "value" in item || "shape" in item;
}
function isGroup(item) {
  if (!item) return false;
  return "keys" in item && !("value" in item);
}
function getAttrs(item) {
  if (!item) return {};
  return item.attrs ?? {};
}
function getShape(item) {
  if (!item || !isDataset(item)) return [];
  return item.shape ?? [];
}
function getValue(item) {
  if (!item || !isDataset(item)) return null;
  try {
    return item.value;
  } catch (e) {
    const readError = jsfiveReadError(item, e);
    if (readError) throw readError;
    return null;
  }
}
function jsfiveReadError(item, e) {
  const datasetPath = String(item.name ?? "");
  if (e instanceof LzfDecodeError) {
    return new SlpReadError({
      datasetPath,
      filter: { id: LZF_FILTER_ID, name: hdfFilterName(LZF_FILTER_ID) }
    });
  }
  const match = /Filter with id:\s*(\d+) not supported/.exec(String(e));
  if (!match) return null;
  const id = Number(match[1]);
  return new SlpReadError({
    datasetPath,
    filter: { id, name: hdfFilterName(id) },
    filterMissing: true
  });
}

// src/codecs/slp/preview.ts
function checkPreviewOption(preview) {
  if (preview === void 0 || preview === "auto") {
    return { mode: "auto", count: 1 };
  }
  if (typeof preview === "boolean") {
    return preview ? { mode: "explicit", count: 1 } : { mode: "off", count: 0 };
  }
  if (typeof preview === "number") {
    if (!Number.isInteger(preview) || preview < 0) {
      throw new Error(
        `preview count must be a non-negative integer, got ${preview}.`
      );
    }
    return preview === 0 ? { mode: "off", count: 0 } : { mode: "explicit", count: preview };
  }
  throw new Error(
    `preview must be "auto", a boolean, or a non-negative integer, got ${JSON.stringify(preview)}.`
  );
}
function toNumberArray(raw) {
  if (!raw || typeof raw !== "object" || !("length" in raw)) return [];
  return Array.from(raw, (v) => Number(v));
}
function toByteArray(raw) {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    const view = raw;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  if (Array.isArray(raw)) return Uint8Array.from(raw);
  return new Uint8Array(0);
}
function buildPreviewEntries(vidIdxs, frameIdxs, origWidths, origHeights, widths, heights, starts, ends, blob) {
  const n = Math.min(
    vidIdxs.length,
    frameIdxs.length,
    origWidths.length,
    origHeights.length,
    widths.length,
    heights.length,
    starts.length,
    ends.length
  );
  const out = [];
  for (let i = 0; i < n; i++) {
    const videoIdx = vidIdxs[i];
    const s = starts[i];
    const e = ends[i];
    if (videoIdx < 0 || s < 0 || e <= s || e > blob.byteLength) continue;
    out.push({
      videoIdx,
      frameIdx: frameIdxs[i],
      origWidth: origWidths[i],
      origHeight: origHeights[i],
      width: widths[i],
      height: heights[i],
      data: blob.slice(s, e)
    });
  }
  return out;
}
var REQUIRED_PREVIEW_DATASETS = [
  "video",
  "frame_idx",
  "orig_width",
  "orig_height",
  "width",
  "height",
  "data_start",
  "data_end",
  "data"
];
function readPreviewH5(file, videos) {
  const rootKeys = file.keys?.() ?? [];
  if (!rootKeys.includes("preview")) return [];
  const grp = file.get("preview");
  if (!grp || typeof grp.keys !== "function") return [];
  const keys = grp.keys();
  if (!REQUIRED_PREVIEW_DATASETS.every((k) => keys.includes(k))) return [];
  const getCol = (name) => grp.get(name)?.value;
  const entries = buildPreviewEntries(
    toNumberArray(getCol("video")),
    toNumberArray(getCol("frame_idx")),
    toNumberArray(getCol("orig_width")),
    toNumberArray(getCol("orig_height")),
    toNumberArray(getCol("width")),
    toNumberArray(getCol("height")),
    toNumberArray(getCol("data_start")),
    toNumberArray(getCol("data_end")),
    toByteArray(getCol("data"))
  );
  const out = [];
  for (const e of entries) {
    if (e.videoIdx >= 0 && e.videoIdx < videos.length) {
      out.push(
        new PreviewFrame({
          video: videos[e.videoIdx],
          frameIdx: e.frameIdx,
          origWidth: e.origWidth,
          origHeight: e.origHeight,
          width: e.width,
          height: e.height,
          data: e.data
        })
      );
    }
  }
  return out;
}
async function readPreviewStreaming(file, videos) {
  try {
    if (!file.keys().includes("preview")) return [];
    const [vid, fidx, ow, oh, w, h, starts, ends, blob] = await Promise.all(
      REQUIRED_PREVIEW_DATASETS.map(
        (k) => file.getDatasetValue(`preview/${k}`)
      )
    );
    const entries = buildPreviewEntries(
      toNumberArray(vid.value),
      toNumberArray(fidx.value),
      toNumberArray(ow.value),
      toNumberArray(oh.value),
      toNumberArray(w.value),
      toNumberArray(h.value),
      toNumberArray(starts.value),
      toNumberArray(ends.value),
      toByteArray(blob.value)
    );
    const out = [];
    for (const e of entries) {
      if (e.videoIdx >= 0 && e.videoIdx < videos.length) {
        out.push(
          new PreviewFrame({
            video: videos[e.videoIdx],
            frameIdx: e.frameIdx,
            origWidth: e.origWidth,
            origHeight: e.origHeight,
            width: e.width,
            height: e.height,
            data: e.data
          })
        );
      }
    }
    return out;
  } catch (e) {
    rethrowReadError(e);
    return [];
  }
}
function readPreviewJsfive(file) {
  if (!file.keys.includes("preview")) return [];
  const grp = file.get("preview");
  if (!isGroup(grp)) return [];
  const keys = grp.keys;
  if (!REQUIRED_PREVIEW_DATASETS.every((k) => keys.includes(k))) return [];
  const getCol = (name) => getValue(file.get(`preview/${name}`));
  return buildPreviewEntries(
    toNumberArray(getCol("video")),
    toNumberArray(getCol("frame_idx")),
    toNumberArray(getCol("orig_width")),
    toNumberArray(getCol("orig_height")),
    toNumberArray(getCol("width")),
    toNumberArray(getCol("height")),
    toNumberArray(getCol("data_start")),
    toNumberArray(getCol("data_end")),
    toByteArray(getCol("data"))
  );
}
function writePreviewH5(file, previewFrames, videos) {
  if (!previewFrames.length || !videos.length) return;
  const valid = [];
  for (const pf of previewFrames) {
    const videoIdx = videos.indexOf(pf.video);
    if (videoIdx < 0 || !pf.data || pf.data.byteLength === 0) continue;
    valid.push({ videoIdx, pf });
  }
  if (!valid.length) return;
  const n = valid.length;
  const vidIdxs = new BigInt64Array(n);
  const frameIdxs = new BigInt64Array(n);
  const origWidths = new Int32Array(n);
  const origHeights = new Int32Array(n);
  const widths = new Int32Array(n);
  const heights = new Int32Array(n);
  const starts = new BigInt64Array(n);
  const ends = new BigInt64Array(n);
  let totalBytes = 0;
  for (const { pf } of valid) totalBytes += pf.data.byteLength;
  const blob = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < n; i++) {
    const { videoIdx, pf } = valid[i];
    vidIdxs[i] = BigInt(videoIdx);
    frameIdxs[i] = BigInt(Math.trunc(pf.frameIdx));
    origWidths[i] = Math.trunc(pf.origWidth);
    origHeights[i] = Math.trunc(pf.origHeight);
    widths[i] = Math.trunc(pf.width);
    heights[i] = Math.trunc(pf.height);
    starts[i] = BigInt(offset);
    blob.set(pf.data, offset);
    offset += pf.data.byteLength;
    ends[i] = BigInt(offset);
  }
  const grp = file.create_group("preview");
  grp.create_attribute(
    "format_version",
    BigInt64Array.from([BigInt(PREVIEW_FORMAT_VERSION)]),
    [],
    "<q"
  );
  file.create_dataset({
    name: "preview/video",
    data: vidIdxs,
    shape: [n],
    dtype: "<q"
  });
  file.create_dataset({
    name: "preview/frame_idx",
    data: frameIdxs,
    shape: [n],
    dtype: "<q"
  });
  file.create_dataset({
    name: "preview/orig_width",
    data: origWidths,
    shape: [n],
    dtype: "<i"
  });
  file.create_dataset({
    name: "preview/orig_height",
    data: origHeights,
    shape: [n],
    dtype: "<i"
  });
  file.create_dataset({
    name: "preview/width",
    data: widths,
    shape: [n],
    dtype: "<i"
  });
  file.create_dataset({
    name: "preview/height",
    data: heights,
    shape: [n],
    dtype: "<i"
  });
  file.create_dataset({
    name: "preview/data_start",
    data: starts,
    shape: [n],
    dtype: "<q"
  });
  file.create_dataset({
    name: "preview/data_end",
    data: ends,
    shape: [n],
    dtype: "<q"
  });
  file.create_dataset({
    name: "preview/data",
    data: blob,
    shape: [totalBytes],
    dtype: "<B"
  });
}
function selectPreviewCandidates(labels, videos, eligibleVidIdxs, targetCount, excludeKeys) {
  if (targetCount <= 0 || eligibleVidIdxs.size === 0) return [];
  const tier0 = [];
  const tier1 = [];
  const tier2 = [];
  const seen = new Set(excludeKeys);
  const add = (tier, vIdx, fIdx) => {
    const key = `${vIdx}:${fIdx}`;
    if (!seen.has(key)) {
      seen.add(key);
      tier.push([vIdx, fIdx]);
    }
  };
  if (labels.isLazy && labels._lazyDataStore) {
    const store = labels._lazyDataStore;
    const fVids = store.framesData.video ?? [];
    const fIdxs = store.framesData.frame_idx ?? [];
    const starts = store.framesData.instance_id_start ?? [];
    const ends = store.framesData.instance_id_end ?? [];
    const instTypes = store.instancesData.instance_type ?? [];
    const annKeys = /* @__PURE__ */ new Set();
    for (const m of [
      store._bboxByFrame,
      store._maskByFrame,
      store._centroidByFrame,
      store._roiByFrame,
      store._labelImageByFrame
    ]) {
      for (const k of m.keys()) annKeys.add(k);
    }
    const rows = [];
    const nRows = Math.min(fVids.length, fIdxs.length);
    for (let i = 0; i < nRows; i++) {
      const vIdx = Number(fVids[i]);
      const fIdx = Number(fIdxs[i]);
      if (eligibleVidIdxs.has(vIdx) && fIdx >= 0) {
        rows.push([vIdx, fIdx, Number(starts[i] ?? 0), Number(ends[i] ?? 0)]);
      }
    }
    rows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const [vIdx, fIdx, iStart, iEnd] of rows) {
      if (iEnd > iStart) {
        let hasUser = false;
        for (let k = iStart; k < iEnd && k < instTypes.length; k++) {
          if (Number(instTypes[k]) === 0) {
            hasUser = true;
            break;
          }
        }
        add(hasUser ? tier0 : tier1, vIdx, fIdx);
      } else if (annKeys.has(`${vIdx}:${fIdx}`)) {
        add(tier1, vIdx, fIdx);
      } else {
        add(tier2, vIdx, fIdx);
      }
    }
    for (const key of [...annKeys].sort()) {
      const [vs, fs] = key.split(":");
      const vIdx = Number(vs);
      const fIdx = Number(fs);
      if (eligibleVidIdxs.has(vIdx) && fIdx >= 0) add(tier1, vIdx, fIdx);
    }
  } else {
    const videoIndex = /* @__PURE__ */ new Map();
    videos.forEach((v, i) => {
      videoIndex.set(v, i);
    });
    const frameRows = [];
    for (const lf of labels.labeledFrames) {
      const vIdx = videoIndex.get(lf.video) ?? -1;
      if (eligibleVidIdxs.has(vIdx) && lf.frameIdx >= 0) {
        frameRows.push([vIdx, lf.frameIdx, lf]);
      }
    }
    frameRows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const [vIdx, fIdx, lf] of frameRows) {
      if (lf.userInstances.length > 0) {
        add(tier0, vIdx, fIdx);
      } else if (lf.instances.length > 0 || lf.bboxes.length > 0 || lf.masks.length > 0 || lf.centroids.length > 0 || lf.rois.length > 0 || lf.labelImages.length > 0) {
        add(tier1, vIdx, fIdx);
      } else {
        add(tier2, vIdx, fIdx);
      }
    }
  }
  const tier3 = [];
  for (const vIdx of [...eligibleVidIdxs].sort((a, b) => a - b)) {
    add(tier3, vIdx, 0);
  }
  const selected = [];
  for (const tier of [tier0, tier1, tier2, tier3]) {
    const remaining = targetCount - selected.length;
    if (remaining <= 0) break;
    if (!tier.length) continue;
    if (tier.length <= remaining) {
      selected.push(...tier);
    } else if (remaining === 1) {
      selected.push(tier[0]);
    } else {
      const used = /* @__PURE__ */ new Set();
      for (let i = 0; i < remaining; i++) {
        const idx = Math.floor(i * (tier.length - 1) / (remaining - 1));
        if (!used.has(idx)) {
          used.add(idx);
          selected.push(tier[idx]);
        }
      }
      for (let idx = 0; idx < tier.length && selected.length < targetCount; idx++) {
        if (!used.has(idx)) selected.push(tier[idx]);
      }
    }
  }
  return selected.slice(0, targetCount);
}
async function resolvePreviewFrames(labels, options = {}) {
  const { mode, count } = checkPreviewOption(options.preview);
  const targetVideos = options.targetVideos ?? labels.videos;
  const readVideos = options.readVideos ?? labels.videos;
  if (mode === "off" || count <= 0 || targetVideos.length === 0) {
    return [];
  }
  if (mode === "auto" && options.doEmbed) {
    return [];
  }
  const targetVideoIndex = /* @__PURE__ */ new Map();
  targetVideos.forEach((v, i) => {
    targetVideoIndex.set(v, i);
  });
  const labelVideoIndex = /* @__PURE__ */ new Map();
  labels.videos.forEach((v, i) => {
    labelVideoIndex.set(v, i);
  });
  const existing = [];
  const existingKeys = /* @__PURE__ */ new Set();
  for (const pf of labels.previewFrames ?? []) {
    if (!pf.data || pf.data.byteLength === 0) continue;
    let vIdx = targetVideoIndex.get(pf.video) ?? -1;
    if (vIdx < 0) {
      const origIdx = labelVideoIndex.get(pf.video) ?? -1;
      if (origIdx >= 0 && origIdx < targetVideos.length) vIdx = origIdx;
    }
    if (vIdx < 0) continue;
    const key = `${vIdx}:${pf.frameIdx}`;
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    const targetVideo = targetVideos[vIdx];
    existing.push(
      pf.video === targetVideo ? pf : new PreviewFrame({
        video: targetVideo,
        frameIdx: pf.frameIdx,
        origWidth: pf.origWidth,
        origHeight: pf.origHeight,
        width: pf.width,
        height: pf.height,
        data: pf.data
      })
    );
  }
  if (mode === "auto" && existing.length > 0) {
    return existing;
  }
  if (existing.length >= count) {
    return existing.slice(0, count);
  }
  const eligibleVidIdxs = /* @__PURE__ */ new Set();
  for (let i = 0; i < targetVideos.length; i++) {
    const readVid = readVideos[i] ?? targetVideos[i];
    if (!readVid) continue;
    if (mode === "auto") {
      if (readVid.backend && !readVid.hasEmbeddedImages) {
        eligibleVidIdxs.add(i);
      }
    } else {
      if (readVid.backend || targetVideos[i]?.backend) {
        eligibleVidIdxs.add(i);
      }
    }
  }
  if (eligibleVidIdxs.size === 0) {
    return existing;
  }
  const needed = count - existing.length;
  const candidates = selectPreviewCandidates(
    labels,
    labels.videos,
    eligibleVidIdxs,
    Math.max(needed, needed + 3),
    existingKeys
  );
  const result = [...existing];
  const maxSize = options.maxSize ?? DEFAULT_PREVIEW_MAX_SIZE;
  const quality = options.quality ?? DEFAULT_PREVIEW_QUALITY;
  for (const [vIdx, fIdx] of candidates) {
    if (result.length >= count) break;
    const targetVideo = targetVideos[vIdx];
    const readVid = (readVideos[vIdx]?.backend ? readVideos[vIdx] : targetVideo) ?? targetVideo;
    if (!readVid?.backend) continue;
    try {
      const frame = await readVid.backend.getFrame(fIdx, {
        prefetch: false,
        scrub: true
      });
      if (!frame) continue;
      const pf = await createPreviewFrameFromVideoFrame(
        targetVideo,
        fIdx,
        frame,
        {
          maxSize,
          quality,
          channelOrder: readVid.backend.embeddedChannelOrder,
          rawShape: readVid.shape ?? readVid.backend.shape ?? void 0
        }
      );
      result.push(pf);
    } catch {
    }
  }
  return result;
}

// src/codecs/slp/parsers.ts
var textDecoder = new TextDecoder();
function parseJsonAttr(attr) {
  if (!attr) return null;
  const value = attr.value ?? attr;
  if (typeof value === "string") return JSON.parse(value);
  if (value instanceof Uint8Array) return JSON.parse(textDecoder.decode(value));
  if (value && typeof value === "object" && "buffer" in value) {
    return JSON.parse(
      textDecoder.decode(
        new Uint8Array(value.buffer)
      )
    );
  }
  if (value && typeof value === "object") {
    return value;
  }
  return JSON.parse(String(value));
}
function hasMetadataJsonAttr(attr) {
  if (attr === void 0 || attr === null) return false;
  const value = attr.value ?? attr;
  if (typeof value === "string") return value.length > 0;
  if (value instanceof Uint8Array) return value.length > 0;
  if (value && typeof value === "object" && "buffer" in value) {
    return new Uint8Array(value.buffer).length > 0;
  }
  return true;
}
function missingMetadataJsonError(labelsPath) {
  return new Error(
    `The SLEAP labels file '${labelsPath}' is missing its required metadata JSON blob (the 'metadata' HDF5 group has no readable 'json' attribute) and is likely corrupt. If you have a working .slp file with the same skeleton, you can copy the attribute into a BACKUP COPY of the corrupt file with h5py (back up first):
    import h5py
    with h5py.File('working.slp', 'r') as src, h5py.File('corrupt_copy.slp', 'a') as dst:
        dst['metadata'].attrs['json'] = src['metadata'].attrs['json']
Only do this if the skeletons match exactly, otherwise the loaded data will be wrong.`
  );
}
function parseMetadataJson(attr, labelsPath) {
  if (!hasMetadataJsonAttr(attr)) {
    throw missingMetadataJsonError(labelsPath);
  }
  return parseJsonAttr(attr);
}
function trimHdf5String(str) {
  return str.trim().replace(/\0+$/, "");
}
function attrToString(attr) {
  if (attr === void 0 || attr === null) return void 0;
  if (typeof attr === "string") return trimHdf5String(attr);
  if (attr instanceof Uint8Array)
    return trimHdf5String(textDecoder.decode(attr));
  if (typeof attr === "object" && "value" in attr) {
    const v = attr.value;
    if (typeof v === "string") return trimHdf5String(v);
    if (v instanceof Uint8Array) return trimHdf5String(textDecoder.decode(v));
  }
  return void 0;
}
function attrToNumber(attr) {
  if (attr === void 0 || attr === null) return void 0;
  let raw = attr;
  if (typeof attr === "object" && "value" in attr) {
    raw = attr.value;
  }
  if (typeof raw !== "number" && typeof raw !== "bigint" && typeof raw !== "string") {
    return void 0;
  }
  const num = typeof raw === "bigint" ? Number(raw) : Number(raw);
  return Number.isFinite(num) ? num : void 0;
}
function datasetValueToString(value) {
  const norm = (s) => {
    const t = trimHdf5String(s);
    return t.length ? t : void 0;
  };
  if (value === void 0 || value === null) return void 0;
  if (typeof value === "string") return norm(value);
  if (value instanceof Uint8Array) return norm(textDecoder.decode(value));
  if (value instanceof ArrayBuffer) {
    return norm(textDecoder.decode(new Uint8Array(value)));
  }
  if (ArrayBuffer.isView(value)) {
    const view = value;
    return norm(
      textDecoder.decode(
        new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
      )
    );
  }
  if (Array.isArray(value)) {
    return value.length ? datasetValueToString(value[0]) : void 0;
  }
  if (typeof value === "object") {
    const obj = value;
    if (obj.buffer instanceof ArrayBuffer) {
      return norm(textDecoder.decode(new Uint8Array(obj.buffer)));
    }
    if ("value" in obj && obj.value !== value) {
      return datasetValueToString(obj.value);
    }
  }
  return void 0;
}
function parseJsonEntry(entry) {
  if (typeof entry === "string") return JSON.parse(trimHdf5String(entry));
  if (entry instanceof Uint8Array)
    return JSON.parse(trimHdf5String(textDecoder.decode(entry)));
  if (entry && typeof entry === "object" && "buffer" in entry) {
    return JSON.parse(
      trimHdf5String(
        textDecoder.decode(
          new Uint8Array(entry.buffer)
        )
      )
    );
  }
  return entry;
}
function decodeEntryText(entry) {
  if (typeof entry === "string") return trimHdf5String(entry);
  if (entry instanceof Uint8Array)
    return trimHdf5String(textDecoder.decode(entry));
  if (entry && typeof entry === "object" && "buffer" in entry)
    return trimHdf5String(
      textDecoder.decode(
        new Uint8Array(entry.buffer)
      )
    );
  return void 0;
}
function sessionsReadError(nEntries, entry, cause) {
  const text = decodeEntryText(entry);
  const blank = text === "" || text === void 0;
  const plural = nEntries === 1 ? "entry" : "entries";
  const why = blank ? "an entry read back empty \u2014 the variable-length string likely exceeds the h5wasm read limit (~0.45 GB), so calibration, frame grouping, and 3D cannot be recovered from this reader" : `an entry could not be parsed as JSON${cause ? ` (${String(cause?.message ?? cause)})` : ""}`;
  return new Error(
    `Failed to read sessions: sessions_json is present (${nEntries} ${plural}) but ${why}. Refusing to load a sessions-less (2D-only) view of a file that contains session data, to avoid silently overwriting it on the next save.`
  );
}
function resolveEdgeType(edgeType, cache, state) {
  if (!edgeType || typeof edgeType !== "object") return 1;
  const et = edgeType;
  if (et["py/reduce"]) {
    const reduce = et["py/reduce"];
    const tuple = reduce[1]?.["py/tuple"];
    const typeId = tuple?.[0] ?? 1;
    cache.set(state.nextId, typeId);
    state.nextId += 1;
    return typeId;
  }
  if (et["py/tuple"]) {
    const tuple = et["py/tuple"];
    const typeId = tuple[0] ?? 1;
    cache.set(state.nextId, typeId);
    state.nextId += 1;
    return typeId;
  }
  if (et["py/id"]) {
    const pyId = et["py/id"];
    return cache.get(pyId) ?? pyId;
  }
  return 1;
}
function parseSkeletons(metadataJson) {
  if (!metadataJson || typeof metadataJson !== "object") return [];
  const meta = metadataJson;
  const nodeNames = (meta.nodes ?? []).map(
    (node) => typeof node === "object" ? node.name ?? "" : String(node)
  );
  const skeletonEntries = meta.skeletons ?? [];
  const skeletons = [];
  for (const entry of skeletonEntries) {
    const edges = [];
    const symmetries = [];
    const typeCache = /* @__PURE__ */ new Map();
    const typeState = { nextId: 1 };
    const graphSrc = entry.nx_graph && typeof entry.nx_graph === "object" ? entry.nx_graph : entry;
    const entryNodes = graphSrc.nodes ?? [];
    const skeletonNodeIds = entryNodes.map(
      (node) => Number(typeof node === "object" ? node.id ?? 0 : node)
    );
    const nodeOrder = skeletonNodeIds.length ? skeletonNodeIds : nodeNames.map((_, index) => index);
    const nodes = nodeOrder.map((nodeId) => nodeNames[nodeId]).filter((name) => name !== void 0).map((name) => new Node(name));
    const nodeIndexById = /* @__PURE__ */ new Map();
    nodeOrder.forEach((nodeId, index) => {
      nodeIndexById.set(Number(nodeId), index);
    });
    const links = graphSrc.links ?? [];
    for (const link of links) {
      const source = Number(link.source);
      const target = Number(link.target);
      const edgeType = resolveEdgeType(link.type, typeCache, typeState);
      if (edgeType === 2) {
        symmetries.push([source, target]);
      } else {
        edges.push([source, target]);
      }
    }
    const remapPair = (pair) => {
      const sourceIndex = nodeIndexById.get(pair[0]);
      const targetIndex = nodeIndexById.get(pair[1]);
      if (sourceIndex === void 0 || targetIndex === void 0) return null;
      return [sourceIndex, targetIndex];
    };
    const mappedEdges = edges.map(remapPair).filter((pair) => pair !== null);
    const seenSymmetries = /* @__PURE__ */ new Set();
    const mappedSymmetries = symmetries.map(remapPair).filter((pair) => pair !== null).filter(([a, b]) => {
      const key = a < b ? `${a}-${b}` : `${b}-${a}`;
      if (seenSymmetries.has(key)) return false;
      seenSymmetries.add(key);
      return true;
    });
    const graph = graphSrc.graph;
    const skeleton = new Skeleton({
      nodes,
      edges: mappedEdges,
      symmetries: mappedSymmetries,
      name: graph?.name ?? entry.name
    });
    skeletons.push(skeleton);
  }
  return skeletons;
}
var SKELETONS_JSON_DATASET = "skeletons_json";
function serializeSkeletonsJson(skeletons) {
  const entries = skeletons.map((skeleton) => {
    const entry = {};
    if (typeof skeleton.name === "string") entry.name = skeleton.name;
    entry.nodes = skeleton.nodeNames;
    entry.edges = skeleton.edgeIndices;
    entry.symmetries = skeleton.symmetries.map((symmetry) => {
      const [a, b] = Array.from(symmetry.nodes, (node) => skeleton.index(node));
      return a < b ? [a, b] : [b, a];
    });
    return entry;
  });
  return JSON.stringify(entries);
}
function parseSkeletonsJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("it is not valid JSON");
  }
  if (!Array.isArray(parsed)) throw new Error("it is not a JSON array");
  return parsed.map((raw, i) => {
    const where = `skeleton ${i}`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`${where} is not an object`);
    }
    const entry = raw;
    const name = entry.name;
    if (name !== void 0 && name !== null && typeof name !== "string") {
      throw new Error(`the name of ${where} is not a string`);
    }
    const nodes = entry.nodes;
    if (!Array.isArray(nodes) || !nodes.every((node) => typeof node === "string")) {
      throw new Error(`the nodes of ${where} are not a list of names`);
    }
    const pairs = (key) => {
      const list = entry[key] ?? [];
      const valid = Array.isArray(list) && list.every(
        (pair) => Array.isArray(pair) && pair.length === 2 && pair.every(
          (k) => Number.isInteger(k) && k >= 0 && k < nodes.length
        ) && (key === "edges" || pair[0] !== pair[1])
      );
      if (!valid) {
        throw new Error(
          `the ${key} of ${where} are not pairs of indices into its nodes`
        );
      }
      return list;
    };
    const edges = pairs("edges");
    const symmetries = pairs("symmetries");
    return new Skeleton({
      nodes,
      edges,
      symmetries,
      name: typeof name === "string" ? name : void 0
    });
  });
}
var asciiDecoderBytes = null;
function recodeAsciiCharset(text) {
  if (!/[^\u0000-\u007f]/.test(text)) return text;
  if (!asciiDecoderBytes) {
    const decoder = new TextDecoder("ascii");
    asciiDecoderBytes = /* @__PURE__ */ new Map();
    for (let b = 0; b < 256; b++) {
      asciiDecoderBytes.set(decoder.decode(Uint8Array.of(b)), b);
    }
  }
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const b = asciiDecoderBytes.get(text[i]);
    if (b === void 0) return text;
    bytes[i] = b;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return text;
  }
}
function readSkeletonsDataset(value, labelsPath, formatId, options) {
  const raw = datasetValueToString(value);
  const decoded = raw !== void 0 && options?.asciiCharset ? recodeAsciiCharset(raw) : raw;
  const text = decoded?.replace(/[\s\u0000]+$/, "");
  try {
    if (!text) throw new Error("it is empty");
    return parseSkeletonsJson(text);
  } catch (e) {
    throw new SlpTableError(
      labelsPath,
      `has an unreadable /${SKELETONS_JSON_DATASET} dataset: ${e.message}.`,
      formatId
    );
  }
}
function parseTracks(values) {
  const tracks = [];
  for (const entry of values) {
    let parsed = entry;
    if (typeof entry === "string") {
      try {
        parsed = JSON.parse(trimHdf5String(entry));
      } catch {
        parsed = trimHdf5String(entry);
      }
    } else if (entry instanceof Uint8Array) {
      try {
        parsed = JSON.parse(trimHdf5String(textDecoder.decode(entry)));
      } catch {
        parsed = trimHdf5String(textDecoder.decode(entry));
      }
    }
    if (Array.isArray(parsed)) {
      tracks.push(new Track(String(parsed[1] ?? parsed[0])));
    } else if (parsed && typeof parsed === "object" && "name" in parsed) {
      tracks.push(new Track(String(parsed.name)));
    } else {
      tracks.push(new Track(String(parsed)));
    }
  }
  return tracks;
}
function resolveVideoFilename(backendMeta, parsed) {
  const filenames = backendMeta.filenames;
  if (Array.isArray(filenames) && filenames.length > 0) {
    return filenames;
  }
  return backendMeta.filename ?? parsed.filename ?? "";
}
function parseVideosMetadata(values, labelsPath) {
  const videos = [];
  for (const entry of values) {
    if (!entry) continue;
    let parsed;
    if (typeof entry === "string") {
      parsed = JSON.parse(trimHdf5String(entry));
    } else if (entry instanceof Uint8Array) {
      parsed = JSON.parse(trimHdf5String(textDecoder.decode(entry)));
    } else {
      parsed = entry;
    }
    const backendMeta = parsed.backend ?? {};
    let filename = resolveVideoFilename(backendMeta, parsed);
    const dataset = backendMeta.dataset ?? null;
    let embedded = false;
    if (filename === ".") {
      embedded = true;
      filename = labelsPath ?? "embedded";
    }
    const shape = backendMeta.shape;
    videos.push({
      filename,
      dataset: dataset ?? void 0,
      format: backendMeta.format,
      width: shape?.[2],
      height: shape?.[1],
      channels: shape?.[3],
      frameCount: shape?.[0],
      fps: backendMeta.fps,
      channelOrder: backendMeta.channel_order,
      grayscale: backendMeta.grayscale,
      embedded,
      sourceVideo: parsed.source_video
    });
  }
  return videos;
}
function parseSuggestions(values) {
  const suggestions = [];
  for (const entry of values) {
    const parsed = parseJsonEntry(entry);
    suggestions.push({
      video: Number(parsed.video ?? 0),
      frameIdx: parsed.frame_idx ?? parsed.frameIdx ?? 0,
      metadata: parsed
    });
  }
  return suggestions;
}
var SESSION_STRUCTURE_KEYS = /* @__PURE__ */ new Set([
  "calibration",
  "camcorder_to_video_idx_map",
  "fg_start",
  "fg_end",
  "frame_group_dicts"
]);
function sessionMetadataFromJson(parsed) {
  const metadata = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (SESSION_STRUCTURE_KEYS.has(key) || key === "metadata") continue;
    metadata[key] = value;
  }
  const nested = parsed.metadata;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    Object.assign(metadata, nested);
  } else if (nested !== void 0) {
    metadata.metadata = nested;
  }
  return metadata;
}
function parseSessionsMetadata(values, sessionData, skeletons = []) {
  const sessions = [];
  for (const entry of values) {
    let parsed;
    try {
      parsed = parseJsonEntry(entry);
    } catch (err) {
      throw sessionsReadError(values.length, entry, err);
    }
    if (!parsed || typeof parsed !== "object") {
      throw sessionsReadError(values.length, entry);
    }
    const calibration = parsed.calibration ?? {};
    const cameras = [];
    const cameraObjs = [];
    for (const [key, data] of Object.entries(calibration)) {
      if (key === "metadata") continue;
      const cameraData = data;
      const rvec = cameraData.rotation ?? [0, 0, 0];
      const tvec = cameraData.translation ?? [
        0,
        0,
        0
      ];
      const name = cameraData.name ?? key;
      const matrix = cameraData.matrix;
      const distortions = cameraData.distortions;
      cameras.push({ name, rvec, tvec, matrix, distortions });
      cameraObjs.push(
        new Camera({
          name,
          rvec,
          tvec,
          matrix,
          distortions,
          size: normalizeCameraSize(cameraData.size)
        })
      );
    }
    const videosByCamera = {};
    const map = parsed.camcorder_to_video_idx_map ?? {};
    for (const [cameraKey, videoIdx] of Object.entries(map)) {
      videosByCamera[cameraKey] = Number(videoIdx);
    }
    let frameGroups;
    const fgStart = parsed.fg_start;
    if (fgStart != null && sessionData) {
      frameGroups = [
        ...reconstructColumnarFrameGroups(
          cameraObjs,
          skeletons,
          void 0,
          sessionData,
          Number(fgStart),
          Number(parsed.fg_end)
        ).values()
      ];
    }
    sessions.push({
      cameras,
      videosByCamera,
      metadata: sessionMetadataFromJson(parsed),
      ...frameGroups ? { frameGroups } : {}
    });
  }
  return sessions;
}
function normalizeCameraSize(raw) {
  return Array.isArray(raw) && raw.length === 2 ? [Number(raw[0]), Number(raw[1])] : void 0;
}
function resolveCameraKey(cameraKey, cameraMap, cameras) {
  let camera = cameraMap.get(cameraKey);
  if (!camera) {
    const idx = Number(cameraKey);
    if (!isNaN(idx) && idx >= 0 && idx < cameras.length) {
      camera = cameras[idx];
    }
  }
  return camera;
}
function coerceInline3dPoints(raw) {
  const width = raw.find((r) => r != null)?.length ?? 3;
  return raw.map(
    (row) => row == null ? new Array(width).fill(Number.NaN) : row.map((v) => v == null ? Number.NaN : Number(v))
  );
}
function coerceInline1d(raw) {
  return raw.map((v) => v == null ? Number.NaN : Number(v));
}
function reconstructInstance3D(record, skeletons) {
  const rawPoints = record.points;
  if (!Array.isArray(rawPoints)) return void 0;
  const pointsValue = coerceInline3dPoints(rawPoints);
  const skeleton = skeletons[0] ?? new Skeleton({ nodes: [] });
  const score = record.instance_3d_score;
  const rawScores = record.instance_3d_point_scores;
  const pointScores = Array.isArray(rawScores) ? coerceInline1d(rawScores) : void 0;
  if (pointScores) {
    return new PredictedInstance3D({
      points: pointsValue,
      skeleton,
      score,
      pointScores
    });
  }
  return new Instance3D({ points: pointsValue, skeleton, score });
}
function decodeMetaBlob(arr, idx) {
  if (!arr || idx >= arr.length) return {};
  const text = decodeEntryText(arr[idx]);
  if (!text) return {};
  return JSON.parse(text);
}
function reconstructColumnarFrameGroups(cameras, skeletons, identities, sessionData, fgStart, fgEnd) {
  const result = /* @__PURE__ */ new Map();
  const fg = sessionData.frameGroups;
  const ig = sessionData.instanceGroups;
  const mem = sessionData.members;
  const num = (col2, i) => Number(col2?.[i]);
  for (let f = fgStart; f < fgEnd; f++) {
    const frameIdx = num(fg.frame_idx, f);
    const igStart = num(fg.ig_start, f);
    const igEnd = num(fg.ig_end, f);
    const instanceGroups = [];
    let labeledFrameRefsByCamera;
    for (let g = igStart; g < igEnd; g++) {
      const memberStart = num(ig.member_start, g);
      const memberEnd = num(ig.member_end, g);
      let instanceRefsByCamera;
      for (let m = memberStart; m < memberEnd; m++) {
        const camera = cameras[num(mem.camera, m)];
        if (!camera) continue;
        const lf = num(mem.lf, m);
        const inst = num(mem.inst, m);
        if (!instanceRefsByCamera) instanceRefsByCamera = /* @__PURE__ */ new Map();
        instanceRefsByCamera.set(camera, [lf, inst]);
        if (!labeledFrameRefsByCamera) labeledFrameRefsByCamera = /* @__PURE__ */ new Map();
        labeledFrameRefsByCamera.set(camera, lf);
      }
      let instance3d;
      const pts3dStart = num(ig.pts3d_start, g);
      if (pts3dStart >= 0) {
        const pts3dEnd = num(ig.pts3d_end, g);
        const predicted = num(ig.pts3d_predicted, g) !== 0;
        const src = predicted ? sessionData.predPoints3d : sessionData.points3d;
        if (src) {
          const skeleton = skeletons[0] ?? new Skeleton({ nodes: [] });
          const i3dScore = num(ig.instance_3d_score, g);
          const score2 = Number.isNaN(i3dScore) ? void 0 : i3dScore;
          const points = [];
          const pointScores = [];
          const { flat, ncols } = src;
          for (let r = pts3dStart; r < pts3dEnd; r++) {
            const base = r * ncols;
            points.push([
              Number(flat[base]),
              Number(flat[base + 1]),
              Number(flat[base + 2])
            ]);
            if (predicted) pointScores.push(Number(flat[base + 3]));
          }
          instance3d = predicted ? new PredictedInstance3D({ points, skeleton, score: score2, pointScores }) : new Instance3D({ points, skeleton, score: score2 });
        }
      }
      const scoreRaw = num(ig.score, g);
      const score = Number.isNaN(scoreRaw) ? void 0 : scoreRaw;
      let identity;
      const identityIdx = num(ig.identity_idx, g);
      if (identityIdx >= 0 && identities) {
        if (identityIdx < identities.length) identity = identities[identityIdx];
        else
          console.warn(
            `identity_idx ${identityIdx} is out of bounds (${identities.length} identities available) \u2014 skipping identity for this instance group.`
          );
      }
      instanceGroups.push(
        new InstanceGroup({
          instanceRefsByCamera,
          score,
          instance3d,
          identity,
          metadata: decodeMetaBlob(sessionData.instanceGroupMeta, g)
        })
      );
    }
    result.set(
      frameIdx,
      new FrameGroup({
        frameIdx,
        instanceGroups,
        labeledFrameRefsByCamera,
        metadata: decodeMetaBlob(sessionData.frameGroupMeta, f)
      })
    );
  }
  return result;
}
function resolveIdentity(record, identities) {
  const identityIdx = record.identity_idx;
  if (identityIdx == null || !identities) return void 0;
  const idx = Number(identityIdx);
  if (idx >= 0 && idx < identities.length) {
    return identities[idx];
  }
  console.warn(
    `identity_idx ${idx} is out of bounds (${identities.length} identities available) \u2014 skipping identity for this instance group.`
  );
  return void 0;
}

// src/codecs/slp/streaming-coverage.ts
var STREAMING_UNREAD_TOP_LEVEL = [
  "rois",
  "roi_wkb",
  "roi_categories",
  "roi_names",
  "roi_sources",
  "masks",
  "mask_rle",
  "mask_categories",
  "mask_names",
  "mask_sources",
  "mask_score_map_index",
  "mask_score_maps",
  "label_images",
  "label_image_objects",
  "label_image_data",
  "label_image_sources",
  "label_image_obj_categories",
  "label_image_obj_names",
  "label_image_score_map_index",
  "label_image_score_maps"
];
var OWNER_INSTANCE = 0;
var OWNER_CENTROID = 2;
var OWNER_BBOX = 4;
var STREAMING_OWNER_TYPES = [
  OWNER_INSTANCE,
  OWNER_CENTROID,
  OWNER_BBOX
];
function streamingUnreadMembers(options) {
  const out = STREAMING_UNREAD_TOP_LEVEL.filter(
    (name) => options.root.includes(name)
  );
  for (const [path, types] of Object.entries(options.owners)) {
    if (types === null || types.some((t) => !STREAMING_OWNER_TYPES.includes(t))) {
      out.push(path);
    }
  }
  return out.sort();
}

export {
  metadataRecord,
  metadataKeys,
  metadataKeysOf,
  isMissingPointValue,
  mixMetadataKinds,
  pointMetadataKind,
  checkPointMetadata,
  copyPointMetadata,
  pointMetadataOf,
  remapPointMetadata,
  pointMetadataKeysOf,
  _registerCentroidFactory,
  _registerBboxFactory,
  Track,
  pointsEmpty,
  predictedPointsEmpty,
  clonePoint,
  pointsFromArray,
  predictedPointsFromArray,
  PointView,
  Instance,
  PredictedInstance,
  pointsFromDict,
  predictedPointsFromDict,
  Node,
  Edge,
  Symmetry,
  Skeleton,
  sourceMarkOf,
  markSource,
  copySourceMark,
  takeViewMark,
  sessionRecords,
  markSessionSource,
  markFrameSource,
  keepSourceMark,
  markFromSources,
  setSourceAccess,
  encodeJpegPixels,
  encodePngPixels,
  UnsupportedVideoFormatError,
  UnsupportedTiffError,
  TiffFormatError,
  allocPixels,
  pixelMinMax,
  makeRawFrame,
  makeImageData,
  rawToRgba,
  selectRawChannel,
  cropRawFrame,
  imageDataToRawFrame,
  MAX_PAGE_BYTES,
  MAX_ARRAY_BYTES,
  decodedSampleBytes,
  pageDataBytes,
  TiffFile,
  isTiffBytes,
  isRangeSource,
  BlobByteSource,
  MemoryByteSource,
  RangeByteSource,
  UrlByteSource,
  setFileByteSourceFactory,
  hasFileByteSourceFactory,
  createFileByteSource,
  openByteSource,
  expandPalette,
  decodedPageToRaw,
  displayHints,
  decodeTiffImage,
  encodedChannelCount,
  needsRedBlueSwap,
  isImageBitmapLike,
  isImageDataLike,
  encodeImageDataToPng,
  encodeBitmapToPng,
  isEncodedBytes,
  toReadableFrame,
  decodeEncoded,
  decodeEmbeddedImage,
  decodeEmbeddedRaw,
  PREVIEW_FORMAT_VERSION,
  DEFAULT_PREVIEW_MAX_SIZE,
  DEFAULT_PREVIEW_QUALITY,
  PreviewFrame,
  encodePreviewJpeg,
  createPreviewFrameFromPixels,
  createPreviewFrameFromVideoFrame,
  rodriguesTransformation,
  Camera,
  CameraGroup,
  InstanceGroup,
  FrameGroup,
  RecordingSession,
  injectSessionFrameResolver,
  cloneRecordingSession,
  makeCameraFromDict,
  ColumnCarry,
  CarrySession,
  warnDropped,
  warnDroppedCarry,
  SLP_FORMAT_ID_LIMIT,
  SLP_SUPPORTED_FEATURES,
  SlpFormatError,
  SlpTableError,
  checkSlpFormat,
  BUILTIN_HDF5_FILTERS,
  hdfFilterName,
  SlpReadError,
  rethrowReadError,
  withLabelsPath,
  VIDEO_IS_INDEX,
  METADATA_SUBGROUP,
  isKnownPoseColumn,
  unknownColumns,
  poseTableFromColumns,
  isColumnarTable,
  skipsInstanceRow,
  hasSkippedInstanceRows,
  countUnlabeledPoints,
  checkPoseTables,
  negativeFrameKeysFromFrames,
  FORMAT3_TABLES,
  TABLE_SPECS,
  isKnownTableColumn,
  unknownTableColumns,
  unknownTableGroups,
  tableFromColumns,
  tableRows,
  reportTableProblems,
  roiProblems,
  maskProblems,
  scoreMapProblems,
  labelImageProblems,
  linkProblems,
  sessionProblems,
  POSE_TABLES,
  CARRIED_TABLES,
  METADATA_TABLES,
  isUnknownColumn,
  isCarriable,
  carriedColumn,
  unreadTableMembers,
  unreadMetadataMembers,
  sessionCarryOwners,
  buildColumnCarry,
  Instance3D,
  PredictedInstance3D,
  LOSSLESS_FORMAT3_ASKS,
  METADATA_TABLE_NAMES,
  SlpFormat3ChoiceError,
  SlpViewOnlyError,
  PARTLY_READ_GROUPS,
  unreadMembers,
  buildFormat3Summary,
  chooseFormat3Access,
  checkFormat3Option,
  isFormat3,
  metadataKindFromH5,
  checkMetadataColumns,
  metadataColumn,
  metadataKeysByTable,
  metadataKindsByTable,
  openJsfiveFile,
  isDataset,
  isGroup,
  getAttrs,
  getShape,
  getValue,
  checkPreviewOption,
  readPreviewH5,
  readPreviewStreaming,
  readPreviewJsfive,
  writePreviewH5,
  resolvePreviewFrames,
  parseJsonAttr,
  missingMetadataJsonError,
  parseMetadataJson,
  attrToString,
  attrToNumber,
  datasetValueToString,
  parseJsonEntry,
  decodeEntryText,
  sessionsReadError,
  parseSkeletons,
  SKELETONS_JSON_DATASET,
  serializeSkeletonsJson,
  recodeAsciiCharset,
  readSkeletonsDataset,
  parseTracks,
  resolveVideoFilename,
  parseVideosMetadata,
  parseSuggestions,
  sessionMetadataFromJson,
  parseSessionsMetadata,
  normalizeCameraSize,
  resolveCameraKey,
  reconstructInstance3D,
  reconstructColumnarFrameGroups,
  resolveIdentity,
  OWNER_CENTROID,
  OWNER_BBOX,
  streamingUnreadMembers
};
