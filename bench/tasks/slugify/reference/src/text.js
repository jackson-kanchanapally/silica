export function slugify(text, maxLength = 80) {
  if (typeof text !== "string") throw new TypeError("text must be a string");
  let s = text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  s = s.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (s.length > maxLength) s = s.slice(0, maxLength).replace(/-+$/, "");
  return s;
}
