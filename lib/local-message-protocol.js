'use strict';

// Shared shape and operation checks for the local Anthropic protocol
// boundary. Match the actual request-target path, not a string prefix or a
// URL-normalized lookalike. Queries (including Claude's ?beta=true) are legal.
function messagesOperation(method, target) {
  if (method !== 'POST' || typeof target !== 'string') return null;
  switch (target.split('?', 1)[0]) {
    case '/v1/messages': return 'messages';
    case '/v1/messages/count_tokens': return 'count_tokens';
    default: return null;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isIdentifier(value) {
  return typeof value === 'string' && value.length > 0 &&
    value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
}

function isRepresentableNumber(value) {
  return Number.isFinite(value)&&(!Number.isInteger(value)||Number.isSafeInteger(value));
}

// JSON.parse can produce Infinity or silently rounded integers. Never turn
// those values into a different executable tool argument during serialization.
// Traverse containers without depending on the engine's recursion limit.
function hasRepresentableNumbers(value) {
  const stack=[value],seen=new WeakSet();
  while (stack.length) {
    const item=stack.pop();
    if (typeof item==='number'&&!isRepresentableNumber(item)) return false;
    if (item&&typeof item==='object'&&!seen.has(item)) {
      seen.add(item);
      for (const child of Object.values(item)) {
        if (typeof child==='number'&&!isRepresentableNumber(child)) return false;
        if (child&&typeof child==='object') stack.push(child);
      }
    }
  }
  return true;
}

module.exports = {messagesOperation, isObject, isIdentifier, isRepresentableNumber, hasRepresentableNumbers};
