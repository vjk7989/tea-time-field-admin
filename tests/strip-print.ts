/** Removes the admin-only `@media print { ... }` block (appended after a blank line at the end of globals.css). */
export function stripPrint(css: string): string {
  const at = css.indexOf("\n@media print");
  if (at < 0) return css;
  let depth = 0;
  for (let i = css.indexOf("{", at); i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(0, at) + css.slice(css[i + 1] === "\n" ? i + 2 : i + 1);
  }
  return css;
}
