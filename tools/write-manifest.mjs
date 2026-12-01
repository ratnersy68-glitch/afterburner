// Merge measured geometry (from Blender) with hand-authored metadata.
import { readFileSync, writeFileSync } from 'node:fs';
const dir = 'public/models';
const geo = JSON.parse(readFileSync('tools/geometry.json'));
const meta = JSON.parse(readFileSync('tools/aircraft-meta.json'));
const aircraft = Object.entries(meta.aircraft).map(([id, m]) => {
  const g = geo[id];
  const [span] = g.size;
  return {
    id, ...m, ...g,
    model: `models/aircraft/${id}.glb`,
    lod: `models/aircraft/${id}_lod.glb`,
    gun: [0.6, 0, -g.size[2] * 0.22],
    pylons: [[-span * 0.25, -0.7, 1], [span * 0.25, -0.7, 1]],
  };
});
writeFileSync(`${dir}/manifest.json`, JSON.stringify({
  units: 'metres; +x right, +y up, -z forward',
  weapons: { short: 'models/weapons/missile_short.glb', long: 'models/weapons/missile_long.glb' },
  credits: meta.credits, aircraft,
}, null, 2));
console.log(`manifest: ${aircraft.length} aircraft`);
