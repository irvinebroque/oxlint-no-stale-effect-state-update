# oxlint-no-stale-effect-state-update

An Oxlint plugin that prevents async callbacks and promise handlers inside React effects from calling `useState` or `useReducer` setters without an abort signal or ownership guard.

## The Problem

When a component's props or state change while an async effect is still in flight (for example, switching tabs, typing in a search box, or navigating between items), React runs the previous effect's cleanup and starts a new effect. However, any in-flight `Promise` or `async` function continues running unless explicitly cancelled or guarded.

If the older request finishes *after* the newer request, its `.then()`, `.catch()`, `.finally()`, or post-`await` code overwrites component state with stale data:

- **Out-of-order UI corruption**: Selecting item A then item B quickly can render item A's details under item B's header because request A took 50 ms longer than request B.
- **Post-abort `.catch()` and `.finally()` overwrites**: Passing an `AbortController` signal to `fetch()` cancels the fulfillment path, but `.catch()` and `.finally()` *still run* after `controller.abort()`. Calling `setLoading(false)` or `setError(err)` unconditionally in `.finally()` or `.catch()` clears loading indicators or flashes errors for the *replacement* request.
- **Partial cancellation in `Promise.all()`**: Passing a signal to one `fetch()` in a `Promise.all([...])` batch while omitting it on another leaves the second request free to resolve after cleanup.

## Problematic Code

### Unguarded `.then()` and `async`/`await` state updates

```tsx
import { useEffect, useState } from 'react';

function ItemView({ id }: { id: string }) {
  const [data, setData] = useState(null);

  useEffect(() => {
    // A slower response for an older `id` can overwrite a newer result
    loadItem(id).then((result) => setData(result));
  }, [id]);

  useEffect(() => {
    // Passing the setter directly has the same race
    loadItem(id).then(setData);
  }, [id]);

  useEffect(() => {
    async function refresh() {
      const next = await loadItem(id);
      setData(next);
    }
    void refresh();
  }, [id]);
}
```

### Unprotected `.finally()` and `.catch()` even with `AbortController`

```tsx
useEffect(() => {
  const controller = new AbortController();

  // `.finally()` and `.catch()` still execute after `controller.abort()`
  loadItem(id, { signal: controller.signal })
    .catch(setError)
    .finally(() => setLoading(false));

  return () => controller.abort();
}, [id]);
```

### Aborting an unrelated operation or partially cancelling `Promise.all`

```tsx
useEffect(() => {
  const controller = new AbortController();
  trackMetrics({ signal: controller.signal });

  // `loadItem` does not receive `controller.signal`
  loadItem(id).then((result) => setData(result));
  return () => controller.abort();
}, [id]);

useEffect(() => {
  const controller = new AbortController();
  async function run() {
    // The second fetch is not linked to `controller.signal`
    const [a, b] = await Promise.all([
      fetch(urlA, { signal: controller.signal }),
      fetch(urlB),
    ]);
    const data = await Promise.all([a.text(), b.text()]);
    setData(data);
  }
  void run();
  return () => controller.abort();
}, [urlA, urlB]);
```

### Non-implying guards

```tsx
useEffect(() => {
  let active = true;
  loadItem(id).then((result) => {
    // `active || force` can still execute when `active` is false
    if (active || force) setData(result);
  });
  return () => {
    active = false;
  };
}, [id, force]);
```

## Safe Alternatives

### Cancel with an `AbortController` linked to every awaited request

```tsx
useEffect(() => {
  const controller = new AbortController();

  async function run() {
    const response = await fetch(`/api/items/${id}`, { signal: controller.signal });
    const json = await response.json();
    setData(json);
  }
  void run();

  return () => controller.abort();
}, [id]);
```

### Guard `.finally()` and `.catch()` with `!controller.signal.aborted`

```tsx
useEffect(() => {
  const controller = new AbortController();

  loadItem(id, { signal: controller.signal })
    .catch((err) => {
      if (!controller.signal.aborted) setError(err);
    })
    .finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });

  return () => controller.abort();
}, [id]);
```

### Track effect ownership with a cleanup flag or generation ref

```tsx
useEffect(() => {
  let active = true;

  async function refresh() {
    const next = await loadItem(id);
    if (!active) return;
    setData(next);
  }
  void refresh();

  return () => {
    active = false;
  };
}, [id]);
```

```tsx
const generation = useRef(0);

useEffect(() => {
  const seq = ++generation.current;
  loadItem(id).then((next) => {
    if (seq !== generation.current) return;
    setData(next);
  });
}, [id]);
```

## Usage

Install the plugin alongside `oxlint`:

```sh
npm install -D oxlint oxlint-no-stale-effect-state-update
```

Add it to your `.oxlintrc.json`:

```json
{
  "jsPlugins": ["oxlint-no-stale-effect-state-update"],
  "rules": {
    "oxlint-no-stale-effect-state-update/no-stale-effect-state-update": "error"
  }
}
```

You can also import the rule definition directly to compose it into a custom plugin:

```js
import { rule } from 'oxlint-no-stale-effect-state-update';

export default {
  meta: { name: 'my-plugin' },
  rules: {
    'no-stale-effect-state-update': rule,
  },
};
```

## Development

```sh
npm install
npm test
```

## License

MIT © Brendan Irvine-Broque — see [LICENSE](LICENSE).
