# Gash AI

## Run locally with Streamlit

1. Install dependencies with `pip install -r requirements.txt`.
2. Copy `.env.example` to `.env` and add your API credentials.
3. Run `streamlit run app.py` and allow microphone access.

For ElevenLabs, use the secret API key shown when creating a key (it starts with `sk_`), not the API key ID.
Keep `app.py`, `streamlit.html`, `gash.css`, `gash.js`, and your audio samples together in the project folder. If no `ELEVENLABS_VOICE_ID` is set, the app can clone audio samples from that folder on first launch and save the ID in `.voice_id`.
To use a voice already in your ElevenLabs account, set `ELEVENLABS_VOICE_ID` in `.env`; this takes priority over cloning. Both this setting and `ELEVENLABS_API_KEY` are required for ElevenLabs speech.
If you rely on cloning, ElevenLabs recommends about 60 s of clean audio; add more recordings to the project folder (and delete `.voice_id`) for a closer match.
Without an ElevenLabs key, the Streamlit app replies in a standard voice. Only clone voices you have the right to use.

## Deploy the PHP version to InfinityFree

Upload these root-level files into the site's `htdocs` directory: `index.html`, `gash.css`, `gash.js`, `api.php`, and `.htaccess`. The PHP frontend calls Groq and ElevenLabs from the server, so API credentials are not placed in browser JavaScript.

Copy `config.example.php` to `config.php` on the host and enter the Groq API key, ElevenLabs API key, and ElevenLabs voice ID there. Do not upload `.env` or commit `config.php`; the included `.htaccess` blocks direct access to both configuration files, and `.gitignore` excludes `config.php`.

The host needs PHP with the cURL extension and HTTPS enabled. The site uses ElevenLabs when configured; if its voice request fails or is not configured, the browser's built-in speech voice is used. Local Streamlit continues to use `app.py` and `streamlit.html`.
