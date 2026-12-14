const SKIP_KEYS = new Set(['parent', 'loc', 'range', 'tokens', 'comments', 'start', 'end', 'type']);
let visitorKeys;

export function setVisitorKeys(keys) {
  if (keys) {
    visitorKeys = keys;
  }
}

export function walk(node, visitor, parent) {
  if (!node || typeof node !== 'object' || typeof node.type !== 'string') {
    return;
  }
  if (visitor(node, parent) === false) {
    return;
  }
  const keys = visitorKeys?.[node.type];
  if (keys) {
    for (const key of keys) {
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (item) {
            walk(item, visitor, node);
          }
        }
      } else if (child) {
        walk(child, visitor, node);
      }
    }
    return;
  }
  for (const key of Object.keys(node)) {
    if (SKIP_KEYS.has(key)) {
      continue;
    }
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item === 'object' && typeof item.type === 'string') {
          walk(item, visitor, node);
        }
      }
    } else if (child && typeof child === 'object' && typeof child.type === 'string') {
      walk(child, visitor, node);
    }
  }
}
