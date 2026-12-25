"""Render each narration sentence to a wav and record its length. Kokoro 82M, run locally."""
import json, os, subprocess, sys
import soundfile as sf
from kokoro_onnx import Kokoro

out, tts = sys.argv[1], sys.argv[2]
spec = json.load(open(os.path.join(out, "scenes.filled.json")))
voice = os.environ.get("VOICE", spec["voice"])
k = Kokoro(os.path.join(tts, "kokoro-v1.0.onnx"), os.path.join(tts, "voices-v1.0.bin"))
durations, total = {}, 0
for s in spec["scenes"]:
    durations[s["id"]] = []
    for i, line in enumerate(s["say"]):
        lang = "en-gb" if voice[0] == "b" else "en-us"
        audio, rate = k.create(line, voice=voice, speed=spec["speed"], lang=lang)
        sf.write(os.path.join(out, f"{s['id']}-{i}.wav"), audio, rate)
        durations[s["id"]].append(round(len(audio) / rate, 3))
        total += len(audio) / rate
json.dump(durations, open(os.path.join(out, "durations.json"), "w"), indent=1)
print(f"{voice}: {total:.1f} s of speech")
