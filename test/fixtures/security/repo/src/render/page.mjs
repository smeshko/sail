// A harmless fixture for the security workflow's tests: the rejected candidate points here, and nothing imports it.

/** The markup of a page: its title is escaped before it is put in. */
export function page(title) {
  const safe = String(title).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
  return `<h1>${safe}</h1>`;
}
