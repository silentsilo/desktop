/** The paths the Explorer upload dialog holds, with `more` added once each. */
export function mergePaths(held: string[] | null, more: string[]): string[] {
  const out = [...(held ?? [])];
  for (const path of more) if (!out.includes(path)) out.push(path);
  return out;
}

/** What is left in the dialog once `done` went in; null when nothing is. */
export function withoutPaths(held: string[] | null, done: string[]): string[] | null {
  const left = (held ?? []).filter((path) => !done.includes(path));
  return left.length > 0 ? left : null;
}
