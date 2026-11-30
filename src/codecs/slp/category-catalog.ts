/**
 * The category catalog as the SLP and analysis HDF5 readers and writers
 * handle it (see `Labels.categories`). Internal: not exported from the
 * package.
 */

import { Category } from "../../model/category.js";

/**
 * A signature of a category catalog (names and metadata, in order), to tell
 * whether it changed; `null` for an empty catalog.
 */
export function categoryCatalogSignature(
  categories: readonly Category[],
): string | null {
  return categories.length
    ? JSON.stringify(categories.map((c) => [c.name, c.metadata]))
    : null;
}

/**
 * The categories of a catalog read from a file: `names` in catalog order, and
 * entity-attribute-value metadata rows (`owners[i]` is the catalog index of
 * `keys[i]` = `values[i]`), as the SLP `/categories` group stores them. Rows
 * whose owner is not a catalog index are ignored.
 */
export function categoriesFromCatalog(
  names: readonly string[],
  metadata?: {
    owners: ArrayLike<number | bigint>;
    keys: readonly string[];
    values: readonly string[];
  } | null,
): Category[] {
  const out = names.map((name) => new Category({ name }));
  if (!metadata) return out;
  const n = Math.min(
    metadata.owners.length,
    metadata.keys.length,
    metadata.values.length,
  );
  for (let i = 0; i < n; i += 1) {
    const owner = out[Number(metadata.owners[i])];
    if (owner) owner.metadata[metadata.keys[i]] = metadata.values[i];
  }
  return out;
}

/**
 * The catalog a writer writes: the categories of `categories` in order, then
 * every other category string of `used` in first-seen order (empty strings
 * name no category). `index` maps a name to its first catalog index, which
 * links refer to. `metadata` holds the entity-attribute-value rows, empty
 * when no category has metadata.
 */
export function categoryCatalogForWrite(
  categories: readonly Category[] | null | undefined,
  used: Iterable<string | null | undefined>,
): {
  names: string[];
  index: Map<string, number>;
  metadata: { owners: number[]; keys: string[]; values: string[] };
} {
  const names: string[] = [];
  const index = new Map<string, number>();
  const metadata = {
    owners: [] as number[],
    keys: [] as string[],
    values: [] as string[],
  };
  for (const category of categories ?? []) {
    const i = names.length;
    names.push(category.name);
    if (!index.has(category.name)) index.set(category.name, i);
    for (const [key, value] of Object.entries(category.metadata ?? {})) {
      metadata.owners.push(i);
      metadata.keys.push(String(key));
      metadata.values.push(String(value));
    }
  }
  for (const name of used) {
    if (!name || index.has(name)) continue;
    index.set(name, names.length);
    names.push(name);
  }
  return { names, index, metadata };
}
