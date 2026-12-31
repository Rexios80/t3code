#!/usr/bin/env node
const fs = require("node:fs");

const [basePath, oursPath, theirsPath] = process.argv.slice(2);
const isPlainObject = (value) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const deepEqual = (a, b) => {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  return false;
};

function formatInline(value) {
  if (Array.isArray(value)) return `[${value.map(formatInline).join(", ")}]`;
  if (isPlainObject(value)) {
    const entries = Object.entries(value).map(
      ([k, v]) => `${JSON.stringify(k)}: ${formatInline(v)}`,
    );
    return `{ ${entries.join(", ")} }`;
  }
  return JSON.stringify(value);
}

function indexRawEntries(rawText) {
  const lines = rawText.split("\n");
  const keyStarts = [];
  for (let i = 1; i < lines.length - 1; i += 1) {
    const match = /^  "([^"]+)": /.exec(lines[i]);
    if (match) keyStarts.push({ idx: i, key: match[1] });
  }
  const byKey = new Map();
  for (let k = 0; k < keyStarts.length; k += 1) {
    const start = keyStarts[k].idx;
    const end = k + 1 < keyStarts.length ? keyStarts[k + 1].idx : lines.length - 1;
    let last = end - 1;
    while (last >= start && (lines[last] === "" || lines[last] === "}")) last -= 1;
    byKey.set(keyStarts[k].key, lines.slice(start, last + 1).join("\n").replace(/,$/, ""));
  }
  return byKey;
}

let base;
let ours;
let theirs;
let oursRaw;
let theirsRaw;
try {
  base = JSON.parse(fs.readFileSync(basePath, "utf8"));
  oursRaw = fs.readFileSync(oursPath, "utf8");
  theirsRaw = fs.readFileSync(theirsPath, "utf8");
  ours = JSON.parse(oursRaw);
  theirs = JSON.parse(theirsRaw);
} catch {
  process.exit(1);
}

if (!isPlainObject(base) || !isPlainObject(ours) || !isPlainObject(theirs)) {
  process.exit(1);
}

const oursEntries = indexRawEntries(oursRaw);
const theirsEntries = indexRawEntries(theirsRaw);

const merged = { ...ours };
const rawSource = new Map();
for (const key of Object.keys(ours)) {
  if (oursEntries.has(key)) rawSource.set(key, oursEntries.get(key));
}

const allKeys = new Set([
  ...Object.keys(base),
  ...Object.keys(ours),
  ...Object.keys(theirs),
]);
const conflicts = [];

for (const key of allKeys) {
  const inBase = Object.hasOwn(base, key);
  const inOurs = Object.hasOwn(ours, key);
  const inTheirs = Object.hasOwn(theirs, key);

  const oursEqTheirs = inOurs === inTheirs && (!inOurs || deepEqual(ours[key], theirs[key]));
  if (oursEqTheirs) continue;

  const theirsEqBase = inTheirs === inBase && (!inTheirs || deepEqual(theirs[key], base[key]));
  if (theirsEqBase) continue;

  const oursEqBase = inOurs === inBase && (!inOurs || deepEqual(ours[key], base[key]));
  if (oursEqBase) {
    if (inTheirs) {
      merged[key] = theirs[key];
      if (theirsEntries.has(key)) rawSource.set(key, theirsEntries.get(key));
      else rawSource.delete(key);
    } else {
      delete merged[key];
      rawSource.delete(key);
    }
    continue;
  }

  conflicts.push(key);
}

if (conflicts.length > 0) {
  console.error(`i18n JSON merge conflict on key(s): ${conflicts.join(", ")}`);
  process.exit(1);
}

const entries = Object.entries(merged).map(
  ([key, value]) => rawSource.get(key) ?? `  ${JSON.stringify(key)}: ${formatInline(value)}`,
);
const output = `{\n${entries.join(",\n")}\n}\n`;
if (!deepEqual(JSON.parse(output), merged)) {
  console.error("i18n JSON merge failed round-trip verification");
  process.exit(1);
}
fs.writeFileSync(oursPath, output);
