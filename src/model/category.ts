/**
 * The category catalog of a set of labels, as Python sleap-io's
 * `Labels.categories` holds it.
 *
 * Detections in this library name their category with a plain string
 * (`instance.category`, `bbox.category`, ...). `Labels.categories` lists the
 * categories in catalog order with their metadata, which the strings cannot
 * carry: Python's `Category.metadata` (for example a color or a
 * supercategory), and categories no detection uses. The readers fill it from
 * the file; the writers write it first, then any other category a detection
 * names. A detection's string matches the first entry of that name, so a
 * detection linked to a later entry of the same name is written linked to
 * the first one.
 *
 * Categories with the same name and the same metadata are one catalog entry:
 * the writers write them once, and the readers leave out entries of a file
 * that repeat an earlier one (older files can hold an entry per detection).
 */

/** A category (class) of detections, with string metadata. */
export class Category {
  /** The name detections use for it (`instance.category`). */
  name: string;
  /** String-keyed, string-valued metadata, as in Python sleap-io. */
  metadata: Record<string, string>;

  constructor(options?: { name?: string; metadata?: Record<string, string> }) {
    this.name = options?.name ?? "";
    this.metadata = { ...(options?.metadata ?? {}) };
  }

  /** A copy, with its own metadata object. */
  copy(): Category {
    return new Category({ name: this.name, metadata: this.metadata });
  }
}
