import base64
import os
from io import BytesIO
from pathlib import Path

import requests
import streamlit as st
from dotenv import load_dotenv
from groq import Groq
from gtts import gTTS
from gtts.tts import gTTSError

BASE = Path(__file__).parent
load_dotenv(BASE / ".env")
st.set_page_config(page_title="Gash AI", page_icon="🎙️", layout="wide")

# Hide Streamlit's own chrome: the Gash AI interface fills the whole window.
st.markdown(
    "<style>[data-testid=stHeader],[data-testid=stToolbar],[data-testid=stDecoration],footer{display:none!important}"
    ".block-container{padding:0!important;max-width:100%!important}html,body,.stApp{overflow:hidden;background:#0B0F14}</style>",
    unsafe_allow_html=True,
)

gash_ui = st.components.v2.component(
    "gash_ai_voice",
    html=(BASE / "streamlit.html").read_text(encoding="utf-8"),
    css=(BASE / "gash.css").read_text(encoding="utf-8"),
    js=(BASE / "gash.js").read_text(encoding="utf-8"),
)

GROQ_KEY = os.getenv("GROQ_API_KEY")
EL_KEY = os.getenv("ELEVENLABS_API_KEY")
EL_MODEL = os.getenv("ELEVENLABS_MODEL", "eleven_multilingual_v2")
EL_VOICE_ID = os.getenv("ELEVENLABS_VOICE_ID", "").strip()

PLACEHOLDER_VALUES = {
    "your_groq_key",
    "your_groq_api_key",
    "your_elevenlabs_key",
    "your_elevenlabs_api_key",
    "your_elevenlabs_voice_id",
    "placeholder",
}


def is_configured(value):
    """Ignore missing keys and values copied unchanged from .env.example."""
    return bool(value and value.strip().lower() not in PLACEHOLDER_VALUES)


def is_elevenlabs_api_key(value):
    return is_configured(value) and value.strip().startswith("sk_")


SYSTEM = (
    "You are Gash AI, a warm, quick and friendly voice assistant. Your answers are read aloud, "
    "so reply in 1-3 short spoken sentences of plain text. No markdown, lists, emojis or symbols "
    "unless the user asks for detail."
)

if not is_configured(GROQ_KEY):
    gash_ui(key="gash", data={"fatal": "GROQ_API_KEY was not found. Add it to your .env file and restart the app."},
            on_request_change=lambda: None)
    st.stop()

client = Groq(api_key=GROQ_KEY)


@st.cache_resource(show_spinner=False)
def load_voice():
    """Use a configured voice ID, or create a clone from project audio samples."""
    if not is_configured(EL_KEY):
        return None, "Add ELEVENLABS_API_KEY to .env to reply in your own voice."
    if not is_elevenlabs_api_key(EL_KEY):
        return None, "ELEVENLABS_API_KEY must be the secret key beginning with sk_, not an API key ID."
    saved = BASE / ".voice_id"
    saved_id = saved.read_text(encoding="utf-8").strip() if saved.exists() else ""
    vid = EL_VOICE_ID if is_configured(EL_VOICE_ID) else saved_id
    if vid:
        return vid, ""
    files = sorted(p for p in BASE.iterdir() if p.is_file() and p.suffix.lower() in {".mp3", ".wav", ".m4a"})
    if not files:
        return None, "Add voice recordings to the project folder to enable your cloned voice."
    try:
        r = requests.post(
            "https://api.elevenlabs.io/v1/voices/add",
            headers={"xi-api-key": EL_KEY},
            data={"name": "Gash AI voice", "remove_background_noise": "false"},
            files=[("files", (p.name, p.read_bytes())) for p in files],
            timeout=120,
        )
        r.raise_for_status()
        vid = r.json()["voice_id"]
        saved.write_text(vid, encoding="utf-8")
        return vid, ""
    except requests.HTTPError as e:
        status = e.response.status_code if e.response is not None else "unknown"
        return None, f"ElevenLabs rejected voice cloning (HTTP {status}). Check account access and audio samples."
    except requests.RequestException:
        return None, "Could not connect to ElevenLabs to clone the voice."
    except (OSError, KeyError, ValueError):
        return None, "ElevenLabs voice cloning failed because the sample or response could not be read."


def transcribe(audio_bytes, mime):
    if not audio_bytes:
        raise ValueError("Empty audio recording")
    ext = "mp4" if "mp4" in mime else "ogg" if "ogg" in mime else "webm"
    t = client.audio.transcriptions.create(
        file=(f"recording.{ext}", audio_bytes), model="whisper-large-v3-turbo", response_format="json", temperature=0.0
    )
    return getattr(t, "text", "").strip()


def generate_ai_response(question, history):
    clean_history = []
    for item in history[-10:] if isinstance(history, list) else []:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        content = item.get("content")
        if role in {"user", "assistant"} and isinstance(content, str) and content.strip():
            clean_history.append({"role": role, "content": content.strip()})
    chat = client.chat.completions.create(
        messages=[{"role": "system", "content": SYSTEM}, *clean_history, {"role": "user", "content": question}],
        model="openai/gpt-oss-20b", temperature=0.3, max_tokens=300,
    )
    return (chat.choices[0].message.content or "").strip()


def convert_text_to_speech(text):
    """Return MP3 bytes, voice type, and an optional fallback notice."""
    if not text or not text.strip():
        return b"", "default", None

    vid, voice_note = load_voice()
    voice_error = voice_note if not vid else None
    if vid and is_configured(EL_KEY):
        try:
            r = requests.post(
                f"https://api.elevenlabs.io/v1/text-to-speech/{vid}?output_format=mp3_44100_128",
                headers={"xi-api-key": EL_KEY},
                json={"text": text, "model_id": EL_MODEL,
                      "voice_settings": {"stability": 0.45, "similarity_boost": 0.85, "style": 0.2, "use_speaker_boost": True}},
                timeout=60,
            )
            r.raise_for_status()
            if r.content:
                return r.content, "clone", None
            voice_error = "ElevenLabs returned empty audio; using the default voice."
        except requests.HTTPError as e:
            status = e.response.status_code if e.response is not None else "unknown"
            if status == 401:
                try:
                    detail = e.response.json().get("detail", {})
                    error_status = detail.get("status") if isinstance(detail, dict) else None
                except (ValueError, AttributeError):
                    error_status = None
                if error_status == "missing_permissions":
                    voice_error = "The ElevenLabs API key needs text-to-speech permission."
                else:
                    voice_error = "ElevenLabs rejected the API key or voice ID; check the secret key and voice access."
            else:
                voice_error = f"ElevenLabs returned HTTP {status}; using the default voice."
        except requests.RequestException:
            voice_error = "Could not connect to ElevenLabs; using the default voice."

    buf = BytesIO()
    gTTS(text=text.strip(), lang="en").write_to_fp(buf)
    return buf.getvalue(), "default", voice_error


def handle(req):
    if not isinstance(req, dict):
        return {"id": None, "user": "", "text": "", "audio": "", "voice": None, "voice_error": None, "error": "stt_failed"}
    out = {"id": req.get("id"), "user": "", "text": "", "audio": "", "voice": None, "voice_error": None, "error": None}
    try:
        encoded = req.get("audio")
        if not isinstance(encoded, str) or not encoded:
            raise ValueError("Missing audio")
        out["user"] = transcribe(base64.b64decode(encoded, validate=True), req.get("mime", ""))
    except Exception:
        out["error"] = "stt_failed"
        return out
    if not out["user"]:
        out["error"] = "no_speech"
        return out
    try:
        out["text"] = generate_ai_response(out["user"], req.get("history") or [])
    except Exception:
        out["error"] = "llm_failed"
        return out
    try:
        audio, out["voice"], out["voice_error"] = convert_text_to_speech(out["text"])
        out["audio"] = base64.b64encode(audio).decode()
    except gTTSError:
        out["voice_error"] = "Text-to-speech failed; showing the text reply instead."
    return out


voice_id, note = load_voice()
ui = gash_ui(
    key="gash",
    data={"voice": "clone" if voice_id else "default", "note": note, "reply": st.session_state.pop("reply", None)},
    on_request_change=lambda: None,
    height="stretch",
)
req = getattr(ui, "request", None)
if req and req.get("id") != st.session_state.get("handled"):
    st.session_state["handled"] = req["id"]
    st.session_state["reply"] = handle(req)
    st.rerun()
