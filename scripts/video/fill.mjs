import fs from 'node:fs';
import { loadScenes, OUT } from './lib.mjs';
fs.writeFileSync(`${OUT}/scenes.filled.json`, JSON.stringify(loadScenes(), null, 1));
