export function byId<T extends HTMLElement>(id: string, kind: new () => T): T {
  const node = document.getElementById(id);

  if (!(node instanceof kind)) throw new Error(`#${id} is not a ${kind.name}`);

  return node;
}

export function within<T extends Element>(parent: ParentNode, selector: string, kind: new () => T): T {
  const node = parent.querySelector(selector);

  if (!(node instanceof kind)) throw new Error(`${selector} is not a ${kind.name}`);

  return node;
}

/** JSON from server.py, whose types are in run.ts. */
export async function fetchJson<T>(url: string): Promise<T> {
  return (await fetch(url)).json();
}
