'use strict';

const { isFree, fmtPrice } = require('./catalog-models.js');

const MAX_VISIBLE = 20;
const NAME_WIDTH = 44;

const RESET   = '\x1b[0m';
const BOLD    = '\x1b[1m';
const DIM     = '\x1b[2m';
const CYAN    = '\x1b[36m';
const GREEN   = '\x1b[32m';
const YELLOW  = '\x1b[33m';
const REVERSE = '\x1b[7m';

const clearScreen = () => process.stdout.write('\x1b[2J\x1b[H');
const moveTo      = (row, col) => process.stdout.write(`\x1b[${row};${col}H`);
const clearLine   = () => process.stdout.write('\x1b[2K');
const hideCursor  = () => process.stdout.write('\x1b[?25l');
const showCursor  = () => process.stdout.write('\x1b[?25h');

function fmtContext(len) {
  if (!len) return '     ?    ';
  if (len >= 1_000_000) return `${(len / 1_000_000).toFixed(0)}M ctx  `;
  if (len >= 1_000)     return `${(len / 1_000).toFixed(0)}K ctx  `;
  return `${len} ctx  `;
}

function truncate(str, maxLen) {
  if (!str) return ''.padEnd(maxLen);
  if (str.length <= maxLen) return str.padEnd(maxLen);
  return str.slice(0, maxLen - 1) + '…';
}

function renderRow(model, isSelected, isCurrent, nameWidth) {
  const prefix = isSelected ? '▶ ' : '  ';
  const name   = truncate(model.id, nameWidth);
  const ctx    = fmtContext(model.context_length);
  const price  = fmtPrice(model).padEnd(14);
  const cur    = isCurrent ? ` ${YELLOW}★ current${RESET}` : '';

  if (isSelected) {
    return `${REVERSE}${prefix}${name}  ${ctx}  ${price}${RESET}${cur}`;
  }
  if (isFree(model)) {
    return `${prefix}${GREEN}${name}${RESET}  ${DIM}${ctx}${RESET}  ${GREEN}${price}${RESET}${cur}`;
  }
  return `${prefix}${name}  ${DIM}${ctx}${RESET}  ${price}${cur}`;
}

async function runOpenRouterTui(allModels, { getCurrentModel, setModel }) {
  const currentModel = getCurrentModel();
  let filter     = '';
  let freeOnly   = false;
  let cursor     = 0;
  let scrollTop  = 0;

  function getFiltered() {
    let list = allModels;
    if (freeOnly) list = list.filter(isFree);
    if (filter) {
      const q = filter.toLowerCase();
      list = list.filter((m) =>
        m.id.toLowerCase().includes(q) ||
        (m.name || '').toLowerCase().includes(q)
      );
    }
    return list;
  }

  function clampCursor(filtered) {
    if (filtered.length === 0) { cursor = 0; scrollTop = 0; return; }
    cursor = Math.max(0, Math.min(cursor, filtered.length - 1));
    if (cursor < scrollTop) scrollTop = cursor;
    if (cursor >= scrollTop + MAX_VISIBLE) scrollTop = cursor - MAX_VISIBLE + 1;
  }

  {
    const init = getFiltered();
    const idx = currentModel ? init.findIndex((m) => m.id === currentModel) : -1;
    if (idx >= 0) {
      cursor = idx;
      scrollTop = Math.max(0, idx - Math.floor(MAX_VISIBLE / 2));
    }
  }

  function render() {
    const cols = process.stdout.columns || 120;
    const filtered = getFiltered();
    clampCursor(filtered);

    clearScreen();
    moveTo(1, 1);
    process.stdout.write(`${BOLD}OpenRouter Model Picker${RESET}  ${DIM}(${filtered.length} models${freeOnly ? ', free only' : ''})${RESET}\n`);
    process.stdout.write(`${DIM}Filter:${RESET} ${CYAN}${filter}${RESET}${CYAN}▎${RESET}\n`);
    process.stdout.write(`${DIM}↑↓ navigate  Tab free-only  Enter select  Esc/q quit${RESET}\n`);
    process.stdout.write(`${'─'.repeat(Math.min(cols, 100))}\n`);

    const nameW = Math.min(NAME_WIDTH, Math.max(20, cols - 32));
    process.stdout.write(
      `${BOLD}  ${'Model ID'.padEnd(nameW)}  Context     Price (per 1M tokens)${RESET}\n`
    );
    process.stdout.write(`${'─'.repeat(Math.min(cols, 100))}\n`);

    const visible = filtered.slice(scrollTop, scrollTop + MAX_VISIBLE);
    for (let i = 0; i < visible.length; i++) {
      const m = visible[i];
      const absIdx = scrollTop + i;
      clearLine();
      process.stdout.write(renderRow(m, absIdx === cursor, m.id === currentModel, nameW) + '\n');
    }

    for (let i = visible.length; i < MAX_VISIBLE; i++) {
      clearLine();
      process.stdout.write('\n');
    }

    process.stdout.write(`${'─'.repeat(Math.min(cols, 100))}\n`);
    if (filtered.length > 0) {
      const sel = filtered[cursor];
      if (sel) {
        const desc = sel.description
          ? sel.description.replace(/\n/g, ' ').slice(0, cols - 2)
          : '';
        process.stdout.write(`${DIM}${desc}${RESET}\n`);
      }
    } else {
      process.stdout.write(`${DIM}No models match.${RESET}\n`);
    }
  }

  hideCursor();
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');

  let selected = null;
  let cleaned = false;
  let onData = null;

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    if (onData) process.stdin.removeListener('data', onData);
    process.removeListener('SIGWINCH', render);
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    process.removeListener('SIGHUP', onSigHup);
    process.removeListener('exit', onExit);
    try {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
    } catch (_) {}
    try { process.stdin.pause(); } catch (_) {}
    try {
      showCursor();
      clearScreen();
    } catch (_) {}
  }

  function onSigInt()  { cleanup(); process.exit(130); }
  function onSigTerm() { cleanup(); process.exit(143); }
  function onSigHup()  { cleanup(); process.exit(129); }
  function onExit()    { cleanup(); }

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  process.on('SIGHUP', onSigHup);
  process.on('exit', onExit);

  try {
    await new Promise((resolve) => {
      onData = (key) => {
        const filtered = getFiltered();

        if (key === '\x03') {
          cleanup();
          process.exit(0);
        }
        if (key === '\x1b' || key === 'q') {
          cleanup();
          process.stdout.write('Cancelled.\n');
          resolve();
          return;
        }
        if (key === '\r' || key === '\n') {
          if (filtered.length > 0 && filtered[cursor]) selected = filtered[cursor];
          cleanup();
          resolve();
          return;
        }
        if (key === '\x1b[A') {
          cursor = Math.max(0, cursor - 1);
          if (cursor < scrollTop) scrollTop = cursor;
          render();
          return;
        }
        if (key === '\x1b[D' || key === '\x1b[B') {
          if (key === '\x1b[B') {
            cursor = Math.min(Math.max(0, filtered.length - 1), cursor + 1);
            if (cursor >= scrollTop + MAX_VISIBLE) scrollTop = cursor - MAX_VISIBLE + 1;
          }
          render();
          return;
        }
        if (key === '\x1b[5~') {
          cursor = Math.max(0, cursor - MAX_VISIBLE);
          clampCursor(filtered);
          render();
          return;
        }
        if (key === '\x1b[6~') {
          cursor = Math.min(Math.max(0, filtered.length - 1), cursor + MAX_VISIBLE);
          clampCursor(filtered);
          render();
          return;
        }
        if (key === '\t') {
          freeOnly = !freeOnly;
          cursor = 0; scrollTop = 0;
          render();
          return;
        }
        if (key === '\x7f' || key === '\b') {
          filter = filter.slice(0, -1);
          cursor = 0; scrollTop = 0;
          render();
          return;
        }
        if (key.length === 1 && key >= ' ') {
          filter += key;
          cursor = 0; scrollTop = 0;
          render();
          return;
        }
        render();
      };

      process.stdin.on('data', onData);
      process.on('SIGWINCH', render);
      render();
    });
  } finally {
    cleanup();
  }

  if (selected) {
    setModel(selected.id, selected.context_length);
    process.stdout.write(`✓ OpenRouter model set to: ${selected.id}\n`);
  }
}

module.exports = { fmtContext, renderRow, runOpenRouterTui, truncate };
