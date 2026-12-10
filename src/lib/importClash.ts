/// The question asked before an import adds files under names the folder
/// already holds. A replaced file keeps what it held as an earlier version,
/// so replacing is the answer offered first; a skipped one is left out of
/// the import. No new name is made up for the incoming file.

/// The file name at the end of a path, either separator.
export function baseName(path: string): string {
  return path.replace(/^.*[/\\]/, "");
}

/// `paths` without the files the user chose to skip. Folders are never in
/// `skip`: they merge into a folder of the same name.
export function pathsToImport(paths: string[], skip: Iterable<string>): string[] {
  const skipped = new Set(skip);
  if (skipped.size === 0) return paths;
  return paths.filter((p) => !skipped.has(baseName(p)));
}

/// The names left unticked, which are the ones skipped.
export function skippedNames(names: string[], replace: ReadonlySet<string>): string[] {
  return names.filter((n) => !replace.has(n));
}
