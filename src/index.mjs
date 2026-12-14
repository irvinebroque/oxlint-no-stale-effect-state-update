import { propertyName } from './ast.mjs';
import {
  callable,
  contains,
  find,
  guarded,
  implies,
  isFunction,
  reaches,
  rule as createRule,
  same,
} from './flow.mjs';
import { binding, globalName, origin, unwrap } from './value-origin.mjs';
import { walk } from './walk.mjs';

function hook(source, call) {
  if (call?.type !== 'CallExpression') {
    return;
  }
  const fn = origin(source, call.callee);
  const spec = binding(source, fn.object ?? fn)?.defs[0]?.node;
  if (spec?.parent?.source?.value !== 'react') {
    return;
  }
  if (fn.object && spec.type === 'ImportSpecifier') {
    return;
  }
  return propertyName(fn) ?? spec.imported?.name;
}

function signalOption(source, options) {
  const opts = origin(source, options);
  if (opts?.type !== 'ObjectExpression') {
    return;
  }
  return opts.properties.findLast((item) => propertyName(item) === 'signal')?.value;
}

function stateSetter(source, node) {
  const id = origin(source, node);
  const decl = binding(source, id)?.defs[0]?.node;
  return (
    decl?.id?.type === 'ArrayPattern' &&
    decl.id.elements[1]?.name === id.name &&
    ['useState', 'useReducer'].includes(hook(source, decl.init))
  );
}

function parallelInputs(source, call) {
  if (
    call?.type !== 'CallExpression' ||
    propertyName(call.callee) !== 'all' ||
    globalName(source, call.callee.object) !== 'Promise'
  ) {
    return;
  }
  const list = origin(source, call.arguments[0]);
  if (list?.type === 'ArrayExpression') {
    return list.elements;
  }
}

function responseSource(source, receiver) {
  const variable = binding(source, receiver);
  const declarator = variable?.defs[0]?.node;
  const assignment = variable?.references.filter((ref) => ref.isWrite());
  if (assignment?.length === 1 && declarator?.type === 'VariableDeclarator') {
    const write = assignment[0];
    if (!write.init && reaches(write.identifier, receiver, source)) {
      receiver = origin(source, write.writeExpr);
    }
    if (declarator.id.type === 'ArrayPattern' && declarator.parent.kind === 'const') {
      const group = origin(source, declarator.init);
      const index = declarator.id.elements.findIndex((p) => p?.name === receiver.name);
      if (group?.type === 'AwaitExpression') {
        return parallelInputs(source, origin(source, group.argument))?.[index];
      }
    }
  }
  return receiver?.type === 'AwaitExpression' ? origin(source, receiver.argument) : undefined;
}

// The controller must reach the awaited operation. In a Promise.all group
// prove coverage of all members, including destructured fetch responses.
function cancelled(source, expression, controllers, callback, producer, depth = 0) {
  if (!controllers.length || depth > 8) {
    return false;
  }
  let call = origin(source, expression);
  if (call?.type !== 'CallExpression') {
    return false;
  }
  const inputs = parallelInputs(source, call);
  if (inputs) {
    return (
      inputs.length > 0 &&
      inputs.every((op) => cancelled(source, op, controllers, callback, producer, depth + 1))
    );
  }
  if (
    ['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text'].includes(propertyName(call.callee))
  ) {
    const receiver = origin(source, call.callee.object);
    const request = same(source, receiver, callback?.params[0])
      ? origin(source, producer)
      : responseSource(source, receiver);
    if (request?.type !== 'CallExpression' || globalName(source, request.callee) !== 'fetch') {
      return false;
    }
    call = request;
  }
  return call.arguments.some((arg) => {
    const value = origin(source, arg);
    const signal =
      value?.type === 'ObjectExpression' ? origin(source, signalOption(source, value)) : value;
    return (
      propertyName(signal ?? {}) === 'signal' &&
      controllers.some((c) => same(source, c, signal.object))
    );
  });
}

function currentSequence(source, test, positive, effect) {
  if (
    test.type !== 'BinaryExpression' ||
    !(positive ? ['===', '=='] : ['!==', '!=']).includes(test.operator)
  ) {
    return false;
  }
  return [
    [test.left, test.right],
    [test.right, test.left],
  ].some(([a, b]) => {
    const token = origin(source, a);
    return (
      token.type === 'UpdateExpression' &&
      token.prefix &&
      contains(effect, token) &&
      propertyName(unwrap(b)) === 'current' &&
      same(source, token.argument, b)
    );
  });
}

function inspectEffect({ source, effect, cleanups, calls, report }) {
  const controllers = [];
  const changes = [];
  for (const cleanup of cleanups) {
    walk(cleanup, (n) => {
      if (isFunction(n)) {
        return false;
      }
      if (n.type === 'CallExpression' && propertyName(n.callee) === 'abort') {
        controllers.push(n.callee.object);
      }
      if (n.type === 'AssignmentExpression' && n.operator === '=') {
        changes.push(n);
      }
    });
  }
  const warn = (node) =>
    report(
      node,
      'This async result can update state after a newer effect takes over. Abort the pending request or check ownership before publishing.',
    );
  const callbacks = new Map();
  for (const call of calls) {
    const method = propertyName(call.callee);
    if (['then', 'finally', 'catch'].includes(method)) {
      for (const [index, arg] of call.arguments.entries()) {
        const callback = callable(source, arg);
        // Rejection and finally handlers still execute after abort.
        const producer = method === 'then' && index === 0 ? call.callee.object : null;
        if (callback) {
          callbacks.set(callback, producer);
        } else if (stateSetter(source, arg) && !cancelled(source, producer, controllers)) {
          warn(call);
        }
      }
    }
    const fn = callable(source, call.callee);
    if (fn?.async && contains(effect, fn)) {
      callbacks.set(fn, undefined);
    }
  }
  for (const [fn, producer] of callbacks) {
    const waits = [];
    walk(fn.body, (node) => {
      if (isFunction(node)) {
        return false;
      }
      if (node.type === 'AwaitExpression') {
        waits.push(node);
      }
      if (node.type !== 'CallExpression' || !stateSetter(source, node.callee)) {
        return;
      }
      const wait =
        waits.findLast((w) => reaches(w, node, source)) ??
        find(node, (n) => n.type === 'AwaitExpression');
      if (!wait && producer === undefined) {
        return;
      }
      if (
        guarded(node, (test, truth) =>
          implies(test, truth, (part, positive) => {
            const expr = origin(source, part);
            if (currentSequence(source, expr, positive, effect)) {
              return true;
            }
            if (!positive && propertyName(expr) === 'aborted') {
              const signal = origin(source, expr.object);
              if (
                propertyName(signal) === 'signal' &&
                controllers.some((c) => same(source, c, signal.object))
              ) {
                return true;
              }
            }
            return changes.some((change) => {
              if (same(source, expr, change.left)) {
                const value = origin(source, change.right);
                return value.type === 'Literal' && Boolean(value.value) !== positive;
              }
              if (
                expr.type !== 'BinaryExpression' ||
                !['===', '!==', '==', '!='].includes(expr.operator)
              ) {
                return false;
              }
              const value = origin(source, change.right);
              const other = same(source, expr.left, change.left)
                ? origin(source, expr.right)
                : same(source, expr.right, change.left)
                  ? origin(source, expr.left)
                  : null;
              return (
                other?.type === 'Literal' &&
                value.type === 'Literal' &&
                (positive === expr.operator.startsWith('=')) !== (value.value === other.value)
              );
            });
          }),
        )
      ) {
        return;
      }
      if (!cancelled(source, wait?.argument ?? producer, controllers, fn, producer)) {
        warn(node);
      }
    });
  }
}

export const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow async callbacks in React effects from calling state setters without an abort signal or ownership guard.',
    },
    schema: [],
  },
  ...createRule(/react/u, (source, report) => ({
    CallExpression(node) {
      if (!['useEffect', 'useLayoutEffect', 'useInsertionEffect'].includes(hook(source, node))) {
        return;
      }
      const effect = callable(source, node.arguments[0]);
      if (!effect || effect.body.type !== 'BlockStatement') {
        return;
      }
      const cleanups = [];
      const calls = [];
      walk(effect.body, (item) => {
        if (isFunction(item)) {
          return false;
        }
        if (item.type === 'ReturnStatement' && item.argument) {
          const cleanup = callable(source, item.argument);
          if (cleanup) {
            cleanups.push(cleanup.body);
          } else {
            cleanups.push(item.argument);
          }
        }
        if (item.type === 'CallExpression' || item.type === 'NewExpression') {
          calls.push(item);
        }
      });
      inspectEffect({ source, report, effect, cleanups, calls });
    },
  })),
};

export default {
  meta: { name: 'oxlint-no-stale-effect-state-update' },
  rules: { 'no-stale-effect-state-update': rule },
};
