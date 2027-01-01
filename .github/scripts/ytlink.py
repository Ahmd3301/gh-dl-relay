#!/usr/bin/env python3
"""ytlink - print direct YouTube links (video and audio) from YouTube's own
InnerTube player API.

Standard library only. Made for Termux: no pip packages, no yt-dlp needed for
the normal path.

Usage:
    python3 ytlink.py                     # asks for a link
    python3 ytlink.py https://youtu.be/ID # takes a link or a bare video id
    python3 ytlink.py ID --ytdlp          # force the yt-dlp fallback

The request this script sends is the same one BloodyTube's own client sends:
POST https://youtubei.googleapis.com/youtubei/v1/player with the VISIONOS
client context, a guest visitorData, and contentCheckOk/racyCheckOk. Format
selection follows the repo too: audio is the highest-bitrate audio format
(opus preferred), video is the best format at or below the height you pick.
"""

import json
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

WEB_UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
          "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
PLAYER_UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
             "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15")

PLAYER_URL = "https://youtubei.googleapis.com/youtubei/v1/player?prettyPrint=false"
GUEST_URL = "https://music.youtube.com/youtubei/v1/visitor_id?prettyPrint=false"

PLAYER_CLIENT = {
    "clientName": "VISIONOS",
    "clientVersion": "0.1",
    "deviceMake": "Apple",
    "deviceModel": "RealityDevice14,1",
    "osName": "visionOS",
    "osVersion": "1.3.21O771",
    "hl": "en",
    "gl": "US",
}

WEB_CLIENT = {
    "clientName": "WEB_REMIX",
    "clientVersion": "1.20261201.01.00",
    "hl": "en",
    "gl": "US",
}


def post_json(url, body, user_agent, origin=None, timeout=20):
    data = json.dumps(body).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "User-Agent": user_agent,
        "Accept": "*/*",
    }
    if origin:
        headers["Origin"] = origin
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "replace"))


def fetch_guest():
    """A visitorData token, fetched exactly the way the repo fetches it."""
    try:
        out = post_json(GUEST_URL, {"context": {"client": WEB_CLIENT}}, WEB_UA,
                        origin="https://music.youtube.com")
    except Exception:
        return ""
    return (out.get("responseContext") or {}).get("visitorData", "") or ""


def video_id(text):
    text = text.strip()
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", text):
        return text
    m = re.search(r"(?:v=|/shorts/|/live/|youtu\.be/|/embed/)([A-Za-z0-9_-]{11})", text)
    return m.group(1) if m else ""


def ask_player(vid, guest):
    client = dict(PLAYER_CLIENT)
    if guest:
        client["visitorData"] = guest
    body = {
        "context": {"client": client},
        "videoId": vid,
        "contentCheckOk": True,
        "racyCheckOk": True,
    }
    return post_json(PLAYER_URL, body, PLAYER_UA)


GUEST_TRIES = 4


def resolve(vid):
    """Ask the player API, retrying the way the repo does: a fresh guest
    session each time, with a growing pause. YouTube answers an occasional
    "Precondition check failed" (HTTP 400) or "try again later" for a guest
    that it does not like, and the next guest usually works."""
    last = "no answer"
    for attempt in range(GUEST_TRIES):
        if attempt:
            time.sleep(0.25 * (2 ** (attempt - 1)))
        guest = fetch_guest()
        try:
            data = ask_player(vid, guest)
        except urllib.error.HTTPError as exc:
            last = "HTTP %s" % exc.code
            if exc.code in (400, 403, 429) or exc.code >= 500:
                continue
            return None, last
        except Exception as exc:
            last = str(exc)
            continue
        status = data.get("playabilityStatus") or {}
        if status.get("status") == "OK":
            return data, None
        reason = status.get("reason") or ""
        last = "%s %s" % (status.get("status") or "?", reason)
        if "try again later" not in reason.lower():
            return None, last
    return None, last


def human_size(n):
    if not n:
        return "?"
    if n >= 10 * 1024 * 1024:
        return "%d MB" % round(n / 1048576.0)
    return "%.1f MB" % (n / 1048576.0)


def codec_name(mime):
    m = re.search(r'codecs="([^"]+)"', mime or "")
    if not m:
        return (mime or "?").split("/")[-1]
    return m.group(1).split(".")[0]


def audio_score(fmt):
    mime = fmt.get("mimeType", "")
    if not mime.startswith("audio/"):
        return 0
    bitrate = int(fmt.get("bitrate") or 0)
    return bitrate + (1000000 if "opus" in mime else 0)


def video_score(fmt, tallest=None):
    mime = fmt.get("mimeType", "")
    if not mime.startswith("video/"):
        return 0
    if not fmt.get("url"):
        return 0
    if '"avc1' in mime:
        codec = 2
    elif '"vp9' in mime or '"vp09.00' in mime:
        codec = 1
    else:
        codec = 0
    if codec == 0 or "vp9.2" in mime:
        return 0
    side = min(int(fmt.get("width") or 0), int(fmt.get("height") or 0))
    if side <= 0:
        return 0
    if tallest is not None and side > tallest:
        return 0
    fps = min(int(fmt.get("fps") or 0), 999)
    return (side * 1000 + fps) * 4 + codec


def best_video(formats, tallest):
    best = None
    best_score = 0
    for fmt in formats:
        score = video_score(fmt, tallest)
        if score > best_score:
            best_score = score
            best = fmt
    return best


def best_audio(formats):
    best = None
    best_score = 0
    for fmt in formats:
        score = audio_score(fmt)
        if score > best_score:
            best_score = score
            best = fmt
    return best


def build_options(streaming):
    """Combined video+audio entries first (the usual pick), then video-only
    entries (each still offers the best audio underneath), then the audio
    formats on their own, then any real muxed progressive format."""
    adaptive = streaming.get("adaptiveFormats") or []
    muxed = streaming.get("formats") or []
    options = []

    audios = [f for f in adaptive if audio_score(f) > 0]
    audios.sort(key=lambda f: int(f.get("bitrate") or 0), reverse=True)
    sound = best_audio(adaptive)

    heights = sorted({int(f.get("height") or 0) for f in adaptive
                      if video_score(f) > 0}, reverse=True)
    videos = []
    for height in heights:
        fmt = best_video(adaptive, height)
        if fmt:
            videos.append((height, fmt))

    for height, fmt in videos:
        size = int(fmt.get("contentLength") or 0)
        detail = "itag %s, %s, %s fps" % (
            fmt.get("itag"), codec_name(fmt.get("mimeType")),
            int(fmt.get("fps") or 0) or "-")
        if sound:
            kbps = int(sound.get("bitrate") or 0) // 1000
            options.append({
                "kind": "pair",
                "label": "Video %dp + Audio %dk" % (height, kbps),
                "size": size + int(sound.get("contentLength") or 0),
                "detail": "%s + itag %s %s" % (
                    detail, sound.get("itag"), codec_name(sound.get("mimeType"))),
                "format": fmt,
                "audio": sound,
            })
        options.append({
            "kind": "video",
            "label": "Video %dp" % height,
            "size": size,
            "detail": detail,
            "format": fmt,
            "audio": sound,
        })

    for fmt in audios:
        kbps = int(fmt.get("bitrate") or 0) // 1000
        options.append({
            "kind": "audio",
            "label": "Audio %dk" % kbps,
            "size": int(fmt.get("contentLength") or 0),
            "detail": "itag %s, %s" % (fmt.get("itag"), codec_name(fmt.get("mimeType"))),
            "format": fmt,
        })

    for fmt in muxed:
        if not fmt.get("url"):
            continue
        height = int(fmt.get("height") or 0)
        options.append({
            "kind": "muxed",
            "label": "Video %dp video+audio" % height if height else "Video video+audio",
            "size": int(fmt.get("contentLength") or 0),
            "detail": "itag %s, %s, one file" % (
                fmt.get("itag"), codec_name(fmt.get("mimeType"))),
            "format": fmt,
        })

    return options


def expiry_note(url, expires_in):
    m = re.search(r"[?&]expire=(\d+)", url or "")
    if m:
        when = time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(int(m.group(1))))
        return "This link is tied to your IP and expires at %s." % when
    if expires_in:
        return "This link is tied to your IP and expires in about %d hours." % (
            int(expires_in) // 3600)
    return "This link is tied to your IP and expires after a few hours."


def say(text=""):
    sys.stdout.write(text + "\n")
    sys.stdout.flush()


def run_ytdlp(watch_url, fmt_itag):
    exe = shutil.which("yt-dlp")
    if not exe:
        say("yt-dlp is not installed (pkg install python; pip install yt-dlp).")
        return ""
    args = [exe, "-g", "--no-playlist"]
    if fmt_itag:
        args += ["-f", str(fmt_itag)]
    args.append(watch_url)
    try:
        out = subprocess.run(args, capture_output=True, text=True, timeout=120)
    except Exception as exc:
        say("yt-dlp failed: %s" % exc)
        return ""
    if out.returncode != 0:
        say("yt-dlp failed: %s" % (out.stderr.strip().splitlines() or ["?"])[-1])
        return ""
    lines = [l.strip() for l in out.stdout.splitlines() if l.strip().startswith("http")]
    return lines[0] if lines else ""


def main(argv):
    force_ytdlp = "--ytdlp" in argv
    args = [a for a in argv if a != "--ytdlp"]

    raw = args[0] if args else ""
    if not raw:
        try:
            raw = input("Paste the YouTube link / اكتب لينك اليوتيوب: ")
        except EOFError:
            return 1
    vid = video_id(raw)
    if not vid:
        say("That does not look like a YouTube link.")
        return 1

    watch_url = "https://www.youtube.com/watch?v=" + vid

    if force_ytdlp:
        say("Resolving with yt-dlp (fallback path).")
        link = run_ytdlp(watch_url, "")
        if not link:
            return 1
        say("")
        say(link)
        say("")
        say("User-Agent: " + WEB_UA)
        say("yt-dlp links also expire after a few hours.")
        return 0

    data, problem = resolve(vid)
    if data is None:
        say("YouTube would not hand out this video: %s" % problem)
        say("(Try again in a minute, or run it with --ytdlp.)")
        return 1

    streaming = data.get("streamingData") or {}
    options = build_options(streaming)
    if not options:
        say("No direct formats came back for this video.")
        return 1

    title = (data.get("videoDetails") or {}).get("title") or vid
    say("")
    say(title)
    say("")
    lines = ["%2d. %s • %s" % (i, opt["label"], human_size(opt["size"]))
             for i, opt in enumerate(options, 1)]
    width = max(len(line) for line in lines) + 2
    for line, opt in zip(lines, options):
        say(line.ljust(width) + "(" + opt["detail"] + ")")
    say("")

    try:
        choice = input("Choose a number / اكتب الرقم: ").strip()
    except EOFError:
        return 1
    if not choice.isdigit() or not (1 <= int(choice) <= len(options)):
        say("Not one of the numbers above.")
        return 1

    opt = options[int(choice) - 1]
    url = opt["format"].get("url") or ""
    if not url:
        say("That format came back without a plain link.")
        return 1

    say("")
    if opt["kind"] == "pair":
        sound = opt["audio"]
        say("Video %s:" % opt["label"].split(" + ")[0].replace("Video ", ""))
        say(url)
        say("")
        say("Audio %dk (%s):" % (int(sound.get("bitrate") or 0) // 1000,
                                 codec_name(sound.get("mimeType"))))
        say(sound.get("url") or "")
    elif opt["kind"] == "video":
        say(url)
        sound = opt.get("audio")
        if sound and sound.get("url"):
            say("")
            say("Audio %dk (%s), so you have sound as well:" % (
                int(sound.get("bitrate") or 0) // 1000,
                codec_name(sound.get("mimeType"))))
            say(sound.get("url"))
    else:
        say(url)

    say("")
    say("User-Agent: " + PLAYER_UA)
    say(expiry_note(url, streaming.get("expiresInSeconds")))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
