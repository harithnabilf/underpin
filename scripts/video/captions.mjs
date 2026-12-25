// Timeline + sentence lengths -> captions.srt, captions.ass and the ffmpeg audio graph.
import fs from 'node:fs';
import { OUT, ROOT } from './lib.mjs';

const { scenes } = JSON.parse(fs.readFileSync(`${OUT}/scenes.filled.json`, 'utf8'));
const durations = JSON.parse(fs.readFileSync(`${OUT}/durations.json`, 'utf8'));
const tl = JSON.parse(fs.readFileSync(`${OUT}/timeline.json`, 'utf8'));
const pad = (n, w = 2) => String(Math.floor(n)).padStart(w, '0');
const srt = (t) => `${pad(t / 3600)}:${pad(t / 60 % 60)}:${pad(t % 60)},${pad(t * 1000 % 1000, 3)}`;
const ass = (t) => `${Math.floor(t / 3600)}:${pad(t / 60 % 60)}:${pad(t % 60)}.${pad(t * 100 % 100)}`;

/** Two lines at most, split near the middle. */
function wrap(text, max = 88) {
  if (text.length <= max) return [text];
  const mid = text.length / 2;
  const cut = [...text.matchAll(/ /g)].map((m) => m.index).sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid))[0];
  return [text.slice(0, cut), text.slice(cut + 1)];
}

const cues = [];
for (const { id, start } of tl.scenes) {
  let t = start;
  scenes.find((s) => s.id === id).caption.forEach((caption, i) => {
    const len = durations[id][i];
    cues.push({ wav: `${OUT}/${id}-${i}.wav`, from: t, to: t + len + tl.gap - 0.02, lines: wrap(caption) });
    t += len + tl.gap;
  });
}
fs.writeFileSync(`${ROOT}/submission/captions.srt`, cues.map((c, i) => `${i + 1}\n${srt(c.from)} --> ${srt(c.to)}\n${c.lines.join('\n')}\n`).join('\n'));
fs.writeFileSync(`${OUT}/captions.ass`, `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 2

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Cap,Inter,36,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,40,40,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${cues.map((c) => `Dialogue: 0,${ass(c.from)},${ass(c.to)},Cap,,0,0,0,,{\\pos(960,1030)}${c.lines.join('\\N')}`).join('\n')}
`);
const graph = cues.map((c, i) => `[${i}:a]aresample=48000,adelay=${Math.round(c.from * 1000)}:all=1[a${i}]`).join(';\n');
fs.writeFileSync(`${OUT}/audio.graph`, `${graph};\n${cues.map((_, i) => `[a${i}]`).join('')}amix=inputs=${cues.length}:normalize=0,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,apad[a]`);
fs.writeFileSync(`${OUT}/audio.inputs`, cues.map((c) => c.wav).join('\n'));
fs.writeFileSync(`${OUT}/length`, tl.length.toFixed(3));
