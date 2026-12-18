/**
 * The category catalog as the SLP and analysis HDF5 readers and writers
 * handle it (see `Labels.categories`). Internal: not exported from the
 * package.
 */

import { Category } from "../../model/category.js";

/**
 * What a category is stored as: its name and its metadata, as strings and
 * whatever the order of the metadata keys. Two categories with the same key
 * are one catalog entry (see {@link collapseCategories}).
 */
function categoryKey(
  name: string,
  metadata?: Readonly<Record<string, string>> | null,
): string {
  const entries = Object.entries(metadata ?? {}).map(([key, value]) => [
    String(key),
    String(value),
  ]);
  if (!entries.length) return JSON.stringify([name]);
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return JSON.stringify([name, entries]);
}

/**
 * The categories of a catalog without the ones that repeat an earlier one:
 * the first category of every distinct name and metadata, in first-seen
 * order. Categories that differ in metadata stay separate, including ones
 * that share a name.
 *
 * This is the rule the writers store a catalog by and the readers load one
 * by, as Python sleap-io does. Files written before it can hold one entry per
 * detection (a file of N boxes of the category `"body"` held N entries named
 * `"body"`).
 */
export function collapseCategories(
  categories: readonly Category[],
): Category[] {
  const seen = new Set<string>();
  const out: Category[] = [];
  for (const category of categories) {
    const key = categoryKey(category.name, category.metadata);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(category);
  }
  return out;
}

/**
 * A signature of a category catalog as a save writes it (names and metadata,
 * in order, without repeated entries: see {@link collapseCategories}), to
 * tell whether it changed; `null` for an empty catalog.
 */
export function categoryCatalogSignature(
  categories: readonly Category[],
): string | null {
  return categories.length
    ? JSON.stringify(
        collapseCategories(categories).map((c) => [c.name, c.metadata]),
      )
    : null;
}

/**
 * The categories of a catalog read from a file: `names` in catalog order, and
 * entity-attribute-value metadata rows (`owners[i]` is the catalog index of
 * `keys[i]` = `values[i]`), as the SLP `/categories` group stores them. Rows
 * whose owner is not a catalog index are ignored.
 *
 * Entries that repeat an earlier one (the same name and metadata) are left
 * out, as {@link collapseCategories} does, so the result can be shorter than
 * `names`: a link's catalog index is an index into `names`, not into the
 * result.
 */
export function categoriesFromCatalog(
  names: readonly string[],
  metadata?: {
    owners: ArrayLike<number | bigint>;
    keys: readonly string[];
    values: readonly string[];
  } | null,
): Category[] {
  const byOwner = new Map<number, Record<string, string>>();
  if (metadata) {
    const n = Math.min(
      metadata.owners.length,
      metadata.keys.length,
      metadata.values.length,
    );
    for (let i = 0; i < n; i += 1) {
      const owner = Number(metadata.owners[i]);
      let entries = byOwner.get(owner);
      if (!entries) {
        entries = {};
        byOwner.set(owner, entries);
      }
      entries[metadata.keys[i]] = metadata.values[i];
    }
  }
  // Collapsed as it is read: a catalog can hold an entry per detection, and
  // making a `Category` for each of those only to drop it is slow.
  const seen = new Set<string>();
  const out: Category[] = [];
  names.forEach((name, i) => {
    const entries = byOwner.get(i);
    const key = categoryKey(name, entries);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(new Category({ name, metadata: entries }));
  });
  return out;
}

/**
 * The link keys of a file's `/categories/links` rows (`[owner type, owner id,
 * catalog index]`, see `linkKeysH5`) as a save of the labels read from the
 * file writes those rows: a detection names its category by a string, which a
 * save links to the first entry of that name in the written catalog (see
 * {@link categoryCatalogForWrite}), so a row that pointed at a repeated entry
 * is written pointing at the entry it collapsed to. Unknown link columns are
 * carried by these keys, which is why they have to follow.
 *
 * `names` is the file's catalog as stored, `categories` the catalog read from
 * it ({@link categoriesFromCatalog}). The keys are returned as they are when
 * no index changes.
 */
export function categoryLinkKeysAsWritten(
  keys: number[][] | undefined,
  names: readonly string[],
  categories: readonly Category[],
): number[][] | undefined {
  if (!keys) return keys;
  const first = new Map<string, number>();
  categories.forEach((category, i) => {
    if (!first.has(category.name)) first.set(category.name, i);
  });
  const written = names.map((name, i) => first.get(name) ?? i);
  if (written.every((index, i) => index === i)) return keys;
  return keys.map(([type, owner, index]) => [
    type,
    owner,
    written[index] ?? index,
  ]);
}

/**
 * The catalog a writer writes: the categories of `categories` in order, then
 * every other category string of `used` in first-seen order (empty strings
 * name no category). Categories that repeat an earlier one (the same name
 * and metadata) are written once, at the first one's place (see
 * {@link collapseCategories}). `index` maps a name to its first catalog
 * index, which links refer to. `metadata` holds the entity-attribute-value
 * rows, empty when no category has metadata.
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
  for (const category of collapseCategories(categories ?? [])) {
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
