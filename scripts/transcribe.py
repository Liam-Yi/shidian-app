"""Read the speech in a server-archived video with SenseVoice."""

import argparse
import json
import re
import subprocess
from pathlib import Path

import imageio_ffmpeg
import numpy as np
import sherpa_onnx

RATE = 16000
CHUNK_SECONDS = 24
MAX_SECONDS = 600


def sample_frames(ffmpeg: str, video: Path, duration: float) -> list:
    if duration <= 0:
        return []
    if duration < 70:
        times = [duration * i / 8 for i in range(8)]
    else:
        times = [0.15, 1.5, 4, 8, 15, 27, 42, 62, duration * 0.70, duration * 0.92]
    frames = []
    for i, seconds in enumerate(sorted(times), 1):
        filename = f"frame-{i:02d}.jpg"
        target = video.parent / filename
        try:
            result = subprocess.run(
                [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist",
                 "file,pipe", "-y", "-ss", str(seconds), "-f", "mov", "-i", str(video),
                 "-frames:v", "1", "-vf", "scale=1000:1000:force_original_aspect_ratio=decrease",
                 "-q:v", "4", "-threads", "1", str(target)],
                capture_output=True, timeout=8,
            )
            if result.returncode == 0 and target.is_file():
                frames.append({"filename": filename, "seconds": round(seconds, 2)})
        except subprocess.TimeoutExpired:
            continue
    return frames


def video_duration(ffmpeg: str, video: Path) -> float:
    probe = subprocess.run(
        [ffmpeg, "-nostdin", "-hide_banner", "-protocol_whitelist", "file,pipe",
         "-f", "mov", "-i", str(video)], capture_output=True, timeout=8, text=True,
    )
    duration = re.search(r"Duration: (\d+):(\d+):(\d+(?:\.\d+)?)", probe.stderr)
    if not duration:
        return 0
    hours, minutes, seconds = map(float, duration.groups())
    return hours * 3600 + minutes * 60 + seconds


def compatible_video(ffmpeg: str, video: Path) -> dict:
    target = video.parent / "vision-h264.mp4"
    temporary = video.parent / "vision-h264.partial.mp4"
    try:
        result = subprocess.run(
            [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist",
             "file,pipe", "-y", "-f", "mov", "-i", str(video), "-map", "0:v:0", "-map", "0:a:0?",
             "-vf", "fps=6,scale='min(720,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
             "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-threads", "2",
             "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", "-fs", str(75 * 1024**2), str(temporary)],
            capture_output=True, timeout=120,
        )
        if result.returncode or not temporary.is_file() or temporary.stat().st_size < 32:
            return {}
        temporary.replace(target)
        return {"file": {"filename": target.name, "mime": "video/mp4", "size": target.stat().st_size}}
    except subprocess.TimeoutExpired:
        return {}
    finally:
        temporary.unlink(missing_ok=True)


def transcribe(video: Path, model: Path) -> dict:
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    audio = subprocess.run(
        [ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist",
         "file,pipe", "-f", "mov", "-i", str(video), "-map", "0:a:0", "-t", str(MAX_SECONDS + 1),
         "-ac", "1", "-ar", str(RATE), "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1"],
        capture_output=True, timeout=60,
    )
    if audio.returncode:
        if b"matches no streams" in audio.stderr:
            return {"state": "no-audio", "text": "", "segments": []}
        raise RuntimeError("could not decode the video audio")
    waveform = np.frombuffer(audio.stdout, dtype="<i2")
    if not len(waveform):
        return {"state": "no-audio", "text": "", "segments": []}
    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(model / "model.int8.onnx"),
        tokens=str(model / "tokens.txt"),
        language="auto",
        use_itn=True,
        num_threads=4,
    )
    segments = []
    for offset in range(0, min(len(waveform), MAX_SECONDS * RATE), CHUNK_SECONDS * RATE):
        signal = waveform[offset:offset + CHUNK_SECONDS * RATE].astype(np.float32) / 32768
        if np.mean(signal ** 2) < 0.000001:
            continue
        stream = recognizer.create_stream()
        stream.accept_waveform(RATE, signal)
        recognizer.decode_stream(stream)
        result = stream.result
        text = result.text.strip()
        if text:
            timestamps = result.timestamps
            segments.append({
                "start": round(offset / RATE + (timestamps[0] if len(timestamps) else 0), 2),
                "end": round(offset / RATE + (timestamps[-1] if len(timestamps) else len(signal) / RATE), 2),
                "text": text,
            })
    duration = len(waveform) / RATE
    return {"state": "ready" if segments else "no-speech", "text": "\n".join(s["text"] for s in segments),
            "segments": segments, "duration": round(duration, 2), "truncated": duration > MAX_SECONDS}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("video", type=Path)
    parser.add_argument("model", type=Path)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--frames-only", action="store_true")
    modes.add_argument("--compatible-video", action="store_true")
    options = parser.parse_args()
    if options.frames_only:
        ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        result = {"frames": sample_frames(ffmpeg, options.video, video_duration(ffmpeg, options.video))}
    elif options.compatible_video:
        result = compatible_video(imageio_ffmpeg.get_ffmpeg_exe(), options.video)
    else:
        result = transcribe(options.video, options.model)
    print(json.dumps(result, ensure_ascii=False))
