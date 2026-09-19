'use strict';

/**
 * A YAML subset: block maps, block sequences, flow maps/sequences, quoted and
 * plain scalars, comments and anchorless documents. That is the whole of what
 * a Clash subscription uses.
 *
 * If the optional `yaml` package is installed we hand off to it instead — see
 * `load()` below — so an upstream that emits anchors or multi-line scalars
 * still works. This exists so a fresh clone parses Clash with zero installs.
 */

function stripComment(line) {
  let out = '';
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') { out += c + (line[i + 1] || ''); i += 1; continue; }
      if (c === quote) quote = null;
      out += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; out += c; continue; }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) break;
    out += c;
  }
  return out;
}

function scalar(raw) {
  const s = String(raw).trim();
  if (s === '') return '';
  if (s === '~' || s === 'null') return null;
  if (s === 'true' || s === 'True') return true;
  if (s === 'false' || s === 'False') return false;
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d*\.\d+$/.test(s)) return Number(s);
  if (s.startsWith('"') && s.endsWith('"') && s.length > 1) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length > 1) return s.slice(1, -1).replace(/''/g, "'");
  if (s.startsWith('{') || s.startsWith('[')) return flow(s);
  return s;
}

/** Splits `a, b, {c: d}` at top level only. */
function splitFlow(body) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let cur = '';
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '{' || c === '[') depth += 1;
    if (c === '}' || c === ']') depth -= 1;
    if (c === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim() !== '') parts.push(cur);
  return parts;
}

function flow(text) {
  const s = text.trim();
  if (s.startsWith('[')) {
    return splitFlow(s.slice(1, -1)).map((p) => scalar(p));
  }
  const out = {};
  for (const part of splitFlow(s.slice(1, -1))) {
    const at = splitKey(part);
    if (at === -1) continue;
    out[String(scalar(part.slice(0, at)))] = scalar(part.slice(at + 1));
  }
  return out;
}

/** Index of the `:` that separates a key from its value, ignoring quotes/flow. */
function splitKey(line) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '{' || c === '[') depth += 1;
    if (c === '}' || c === ']') depth -= 1;
    if (c === ':' && depth === 0 && (i + 1 >= line.length || /[\s]/.test(line[i + 1]))) return i;
  }
  return -1;
}

function parse(text) {
  const lines = [];
  for (const raw of String(text).replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s*(---|\.\.\.)\s*$/.test(raw)) continue;
    const line = stripComment(raw);
    if (line.trim() === '') continue;
    lines.push({ indent: line.match(/^ */)[0].length, text: line.trim() });
  }
  let i = 0;

  function block(minIndent) {
    if (i >= lines.length || lines[i].indent < minIndent) return null;
    const indent = lines[i].indent;
    if (lines[i].text.startsWith('- ') || lines[i].text === '-') return seq(indent);
    return map(indent);
  }

  function seq(indent) {
    const out = [];
    while (i < lines.length && lines[i].indent === indent && /^-(\s|$)/.test(lines[i].text)) {
      const rest = lines[i].text.slice(1).trim();
      if (rest === '') {
        i += 1;
        out.push(block(indent + 1) ?? null);
      } else if (splitKey(rest) !== -1) {
        // `- key: value` opens an inline map whose siblings are indented past `-`.
        const at = splitKey(rest);
        const item = {};
        const key = String(scalar(rest.slice(0, at)));
        const value = rest.slice(at + 1).trim();
        const childIndent = indent + 2;
        i += 1;
        item[key] = value === '' ? (block(childIndent + 1) ?? null) : scalar(value);
        while (i < lines.length && lines[i].indent >= childIndent && !/^-(\s|$)/.test(lines[i].text)) {
          const k = splitKey(lines[i].text);
          if (k === -1) { i += 1; continue; }
          const ik = String(scalar(lines[i].text.slice(0, k)));
          const iv = lines[i].text.slice(k + 1).trim();
          const at2 = lines[i].indent;
          i += 1;
          item[ik] = iv === '' ? (block(at2 + 1) ?? null) : scalar(iv);
        }
        out.push(item);
      } else {
        out.push(scalar(rest));
        i += 1;
      }
    }
    return out;
  }

  function map(indent) {
    const out = {};
    while (i < lines.length && lines[i].indent === indent && !/^-(\s|$)/.test(lines[i].text)) {
      const at = splitKey(lines[i].text);
      if (at === -1) { i += 1; continue; }
      const key = String(scalar(lines[i].text.slice(0, at)));
      const value = lines[i].text.slice(at + 1).trim();
      i += 1;
      out[key] = value === '' ? (block(indent + 1) ?? null) : scalar(value);
    }
    return out;
  }

  const doc = block(0);
  return doc === null ? {} : doc;
}

/** Uses the real parser when it is installed, the subset above when it is not. */
function load(text) {
  try {
    // eslint-disable-next-line global-require
    return require('yaml').parse(String(text));
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') return parse(text);
    throw err;
  }
}

function quote(s) {
  const str = String(s);
  if (str === '') return "''";
  if (/^[A-Za-z0-9_.\-/]+$/.test(str) && !/^(true|false|null|yes|no|on|off)$/i.test(str) && !/^-?\d/.test(str)) {
    return str;
  }
  return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function emit(value, indent) {
  const pad = ' '.repeat(indent);
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}[]`;
    return value.map((v) => {
      if (v !== null && typeof v === 'object') {
        const inner = emit(v, indent + 2);
        return `${pad}- ${inner.slice(indent + 2)}`;
      }
      return `${pad}- ${scalarOut(v)}`;
    }).join('\n');
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined);
    if (keys.length === 0) return `${pad}{}`;
    return keys.map((k) => {
      const v = value[k];
      if (v !== null && typeof v === 'object' && (Array.isArray(v) ? v.length : Object.keys(v).length)) {
        return `${pad}${quote(k)}:\n${emit(v, indent + 2)}`;
      }
      if (v !== null && typeof v === 'object') return `${pad}${quote(k)}: ${Array.isArray(v) ? '[]' : '{}'}`;
      return `${pad}${quote(k)}: ${scalarOut(v)}`;
    }).join('\n');
  }
  return `${pad}${scalarOut(value)}`;
}

function scalarOut(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  return quote(v);
}

function stringify(value) {
  return `${emit(value, 0)}\n`;
}

module.exports = { parse, load, stringify };
