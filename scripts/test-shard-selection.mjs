import fs from 'node:fs';
import path from 'node:path';

const SHARD_PATTERN = /^([1-9][0-9]*)\/([1-9][0-9]*)$/u;

export function parseShard(value) {
  const match = typeof value === 'string' ? SHARD_PATTERN.exec(value) : null;
  if (!match) throw new Error(`Invalid shard ${JSON.stringify(value)}: expected <index>/<total>`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (index > total) throw new Error(`Invalid shard ${value}: index exceeds total`);
  return Object.freeze({ index, total });
}

export function estimatedSeconds(root, file, { knownSeconds, baseSeconds, bytesPerSecond }) {
  const { size } = fs.statSync(path.join(root, file));
  return baseSeconds + size / bytesPerSecond + (knownSeconds[file] ?? 0);
}

export function balancedShards(files, total, weightOf, { together = [] } = {}) {
  if (!Number.isInteger(total) || total < 1) throw new Error(`Invalid shard total: ${total}`);
  if (new Set(files).size !== files.length) throw new Error('Duplicate file in shard input');
  const position = new Map(files.map((file, index) => [file, index]));
  const grouped = new Set();
  const units = [];
  for (const group of together) {
    const members = group.filter(file => position.has(file));
    for (const file of members) {
      if (grouped.has(file)) throw new Error(`File in more than one shard group: ${file}`);
      grouped.add(file);
    }
    if (members.length) units.push(members);
  }
  for (const file of files) if (!grouped.has(file)) units.push([file]);
  const weighted = units.map(members => ({
    members,
    weight: members.reduce((sum, file) => sum + weightOf(file), 0),
    first: Math.min(...members.map(file => position.get(file))),
  }));
  weighted.sort((a, b) => b.weight - a.weight || a.first - b.first);
  const loads = Array.from({ length: total }, () => 0);
  const assigned = Array.from({ length: total }, () => []);
  for (const unit of weighted) {
    let target = 0;
    for (let shard = 1; shard < total; shard += 1) if (loads[shard] < loads[target]) target = shard;
    loads[target] += unit.weight;
    assigned[target].push(...unit.members);
  }
  return assigned.map(members => members.sort((a, b) => position.get(a) - position.get(b)));
}

export function shardLoads(shards, weightOf) {
  return shards.map(members => members.reduce((sum, file) => sum + weightOf(file), 0));
}
