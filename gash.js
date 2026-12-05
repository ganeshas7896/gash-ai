export default function (component) {
  const { parentElement: root, data, setTriggerValue } = component;
  const a = root.__gash || (root.__gash = make(root));
  a.send = setTriggerValue;
  a.update(data || {});
  // Re-invocations must not tear the app down; only destroy if truly unmounted.
  return () =>
    setTimeout(() => {
      if (!(root.host || root).isConnected) {
        a.stop();
        delete root.__gash;
      }
    }, 60);
}

export function mountStandalone(root, send) {
  const a = root.__gash || (root.__gash = make(root));
  a.send = send;
  a.update({ voice: "default", note: "" });
  return a;
}

function make(root) {
  if (!document.getElementById("gash-font")) {
    const l = document.createElement("link");
    l.id = "gash-font";
    l.rel = "stylesheet";
    l.href =
      "https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..700&display=swap";
    document.head.appendChild(l);
  }
  const $ = (s) => root.querySelector(s);
  const g = $(".g"),
    cv = $("#cv"),
    c = cv.getContext("2d"),
    mic = $("#mic"),
    st = $("#st"),
    cap = $("#cap"),
    you = $("#you"),
    chip = $("#chip"),
    toast = $("#toast");
  const app = { send: null };
  const LABEL = {
    idle: "Tap the mic to talk",
    listening: "Listening…",
    thinking: "Thinking…",
    speaking: "Speaking…",
  };
  const ERR = {
    no_speech: "I didn't catch that. Tap the mic and try again.",
    stt_failed:
      "I couldn't process your audio. Check your connection and try again.",
    llm_failed:
      "I couldn't come up with an answer just now. Try again in a moment.",
    invalid_request: "That recording could not be sent. Please try again.",
    server_error:
      "The server could not process your request. Check its configuration and try again.",
  };
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches
    ? 0.4
    : 1;
  let S = "idle",
    actx,
    anIn,
    anOut,
    outG,
    src,
    micSrc,
    stream,
    rec,
    chunks = [],
    heard = false,
    discard = false,
    vadT,
    revT,
    tmo,
    pend = null,
    seq = 0,
    hist = [],
    L = 0,
    tCol = null,
    cur = [61, 224, 197],
    B = new Array(16).fill(0),
    toastT,
    utterance = null;

  // ---- theme ----
  try {
    g.dataset.theme =
      localStorage.getItem("gash-theme") ||
      (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
  } catch (e) {}
  $("#th").onclick = () => {
    g.dataset.theme = g.dataset.theme === "dark" ? "light" : "dark";
    try {
      localStorage.setItem("gash-theme", g.dataset.theme);
    } catch (e) {}
  };
  const rgb = (v) => {
    const h = getComputedStyle(g).getPropertyValue(v).trim().replace("#", "");
    return [0, 2, 4].map((i) => parseInt(h.substr(i, 2), 16));
  };

  // ---- helpers ----
  const say = (m) => {
    toast.textContent = m;
    toast.classList.add("show");
    clearTimeout(toastT);
    toastT = setTimeout(() => toast.classList.remove("show"), 5000);
  };
  const setS = (s) => {
    S = s;
    g.dataset.s = s;
    st.textContent = LABEL[s];
    mic.setAttribute(
      "aria-label",
      {
        idle: "Start talking",
        listening: "Stop and send",
        thinking: "Cancel",
        speaking: "Stop Gash and talk",
      }[s],
    );
  };
  const audio = () => {
    if (!actx) {
      actx = new (window.AudioContext || window.webkitAudioContext)();
      anIn = actx.createAnalyser();
      anOut = actx.createAnalyser();
      anIn.fftSize = anOut.fftSize = 256;
      anIn.smoothingTimeConstant = anOut.smoothingTimeConstant = 0.7;
      outG = actx.createGain();
      outG.connect(anOut);
      anOut.connect(actx.destination);
    }
    if (actx.state === "suspended") actx.resume();
  };
  const rms = (an) => {
    const d = new Uint8Array(an.fftSize);
    an.getByteTimeDomainData(d);
    let s = 0;
    for (const v of d) s += ((v - 128) / 128) ** 2;
    return Math.sqrt(s / d.length);
  };

  // ---- listening ----
  async function listen() {
    try {
      audio();
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch (e) {
      return say(
        "Microphone is blocked. Allow mic access in your browser, then try again.",
      );
    }
    micSrc = actx.createMediaStreamSource(stream);
    micSrc.connect(anIn);
    const mime =
      ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"].find(
        (m) => MediaRecorder.isTypeSupported(m),
      ) || "";
    rec = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
    chunks = [];
    heard = false;
    discard = false;
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = finish;
    rec.start(200);
    setS("listening");
    const t0 = performance.now();
    let quiet = t0,
      floor = 0;
    vadT = setInterval(() => {
      const now = performance.now(),
        r = rms(anIn);
      if (now - t0 < 350) floor = Math.max(floor, r);
      if (r > Math.max(0.02, floor * 2.5)) {
        heard = true;
        quiet = now;
      }
      if (heard && now - quiet > 1400) endListen(false);
      else if (!heard && now - t0 > 8000) {
        endListen(true);
        say("I didn't hear anything. Tap the mic and try again.");
      } else if (now - t0 > 40000) endListen(false);
    }, 50);
  }
  function endListen(drop) {
    clearInterval(vadT);
    discard = drop;
    if (rec && rec.state !== "inactive") rec.stop();
    stream && stream.getTracks().forEach((t) => t.stop());
    micSrc && micSrc.disconnect();
  }
  function finish() {
    if (discard || !chunks.length) return setS("idle");
    const type = rec.mimeType || "audio/webm",
      fr = new FileReader();
    fr.onerror = () => {
      setS("idle");
      say("I couldn't read the recording. Please try again.");
    };
    fr.onload = () => {
      const encoded =
        typeof fr.result === "string" ? fr.result.split(",")[1] : "";
      if (!encoded) {
        setS("idle");
        return say("I couldn't read the recording. Please try again.");
      }
      submit({ audio: encoded, mime: type });
    };
    fr.readAsDataURL(new Blob(chunks, { type }));
  }
  function submit(p) {
    pend = "r" + Date.now().toString(36) + seq++;
    setS("thinking");
    if (typeof app.send !== "function") {
      pend = null;
      setS("idle");
      return say(ERR.server_error);
    }
    app.send("request", { id: pend, history: hist.slice(-10), ...p });
    tmo = setTimeout(() => {
      if (pend) {
        pend = null;
        setS("idle");
        say("That took too long. Please try again.");
      }
    }, 60000);
  }

  // ---- speaking ----
  function stopSpeak() {
    clearInterval(revT);
    if (src) {
      src.onended = null;
      try {
        src.stop();
      } catch (e) {}
      src = null;
    }
    if (utterance && "speechSynthesis" in window)
      window.speechSynthesis.cancel();
    utterance = null;
  }
  async function play(r) {
    you.textContent = r.user ? "You: " + r.user : "";
    if (!r.text) {
      setS("idle");
      return say(
        r.message || ERR[r.error] || "Something went wrong. Please try again.",
      );
    }
    hist.push(
      { role: "user", content: r.user },
      { role: "assistant", content: r.text },
    );
    if (!r.audio) {
      cap.textContent = r.text;
      if (
        "speechSynthesis" in window &&
        typeof SpeechSynthesisUtterance !== "undefined"
      ) {
        stopSpeak();
        const speech = new SpeechSynthesisUtterance(r.text);
        utterance = speech;
        speech.onend = speech.onerror = () => {
          if (utterance === speech) utterance = null;
          if (S === "speaking") setS("idle");
        };
        window.speechSynthesis.speak(speech);
        setS("speaking");
        return say(r.voice_error || "Using your browser's voice.");
      }
      setS("idle");
      return say(r.voice_error || "Voice reply unavailable, showing text.");
    }
    if (r.voice_error) say(r.voice_error);
    try {
      audio();
      const buf = await actx.decodeAudioData(
        Uint8Array.from(atob(r.audio), (x) => x.charCodeAt(0)).buffer,
      );
      stopSpeak();
      src = actx.createBufferSource();
      src.buffer = buf;
      src.connect(outG);
      const words = r.text.split(/\s+/),
        t0 = actx.currentTime;
      src.onended = () => {
        clearInterval(revT);
        cap.textContent = r.text;
        setS("idle");
      };
      src.start();
      setS("speaking");
      revT = setInterval(() => {
        const n = Math.ceil(
          words.length *
            Math.min(1, (actx.currentTime - t0) / (buf.duration * 0.95)),
        );
        cap.textContent = words.slice(0, n).join(" ");
        cap.scrollTop = cap.scrollHeight;
      }, 80);
    } catch (e) {
      cap.textContent = r.text;
      setS("idle");
      say("I couldn't play the voice reply.");
    }
  }

  // ---- controls ----
  mic.onclick = () => {
    if (g.dataset.fatal) return;
    if (S === "idle") listen();
    else if (S === "listening") {
      heard = true;
      endListen(false);
    } else if (S === "speaking") {
      stopSpeak();
      setS("idle");
      listen();
    } else if (S === "thinking") {
      pend = null;
      clearTimeout(tmo);
      setS("idle");
    }
  };
  const key = (e) => {
    const t = e.composedPath()[0];
    const interactive =
      t &&
      t.closest &&
      t.closest("button, a, input, textarea, select, [contenteditable=true]");
    if (e.code === "Space" && !e.repeat && !interactive) {
      e.preventDefault();
      mic.click();
    }
    if (e.code === "Escape") {
      if (S === "listening") (endListen(true), setS("idle"));
      else if (S === "speaking") (stopSpeak(), setS("idle"));
    }
  };
  document.addEventListener("keydown", key);

  // ---- data from Python ----
  app.update = (d) => {
    if (d.fatal) {
      g.dataset.fatal = 1;
      cap.textContent = d.fatal;
      st.textContent = "Setup needed";
    }
    chip.textContent =
      d.voice === "clone"
        ? "Your voice"
        : d.voice === "default"
          ? "Default voice"
          : "";
    chip.title = d.note || "";
    const r = d.reply;
    if (r && r.id === pend) {
      clearTimeout(tmo);
      pend = null;
      if (r.voice)
        chip.textContent = r.voice === "clone" ? "Your voice" : "Default voice";
      if (r.voice_error) chip.title = r.voice_error;
      play(r);
    }
  };

  // ---- the orb ----
  const LY = [
    { k: 3, s: 0.6, a: 0.16, al: 0.22 },
    { k: 5, s: -0.9, a: 0.12, al: 0.28 },
    { k: 2, s: 0.4, a: 0.07, al: 1 },
  ];
  let raf;
  function frame(t) {
    raf = requestAnimationFrame(frame);
    const dpr = devicePixelRatio || 1,
      w = cv.clientWidth,
      h = cv.clientHeight;
    if (!w || !h) return;
    if (cv.width !== Math.round(w * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    const dark = g.dataset.theme === "dark",
      R = Math.min(w, h) * 0.3,
      cx = w / 2,
      cy = h / 2;
    let tgt = 0.05 + 0.03 * Math.sin(t / 900);
    if (S === "listening" && anIn) tgt = Math.min(1, rms(anIn) * 5);
    if (S === "speaking" && anOut) tgt = Math.min(1, rms(anOut) * 4.5);
    if (S === "thinking") tgt = 0.2 + 0.05 * Math.sin(t / 200);
    L += (tgt - L) * 0.18;
    g.style.setProperty("--l", L.toFixed(3));
    const an = S === "listening" ? anIn : S === "speaking" ? anOut : null;
    if (an) {
      const f = new Uint8Array(an.frequencyBinCount);
      an.getByteFrequencyData(f);
      for (let i = 0; i < 16; i++) {
        let s = 0;
        for (let j = 0; j < 4; j++) s += f[2 + i * 4 + j];
        B[i] += (s / 1020 - B[i]) * 0.3;
      }
    } else for (let i = 0; i < 16; i++) B[i] *= 0.9;
    const A = rgb("--a"),
      Bc = rgb("--b"),
      mix =
        S === "thinking"
          ? 0.5 + 0.5 * Math.sin(t / 500)
          : S === "speaking"
            ? 1
            : 0;
    tCol = A.map((v, i) => v + (Bc[i] - v) * mix);
    cur = cur.map((v, i) => v + (tCol[i] - v) * 0.07);
    const col = (al) => `rgba(${cur.map(Math.round)},${al})`;
    c.globalCompositeOperation = dark ? "lighter" : "source-over";
    const halo = c.createRadialGradient(cx, cy, R * 0.5, cx, cy, R * (1.9 + L));
    halo.addColorStop(0, col((dark ? 0.2 : 0.16) + L * 0.25));
    halo.addColorStop(1, col(0));
    c.fillStyle = halo;
    c.fillRect(0, 0, w, h);
    const spin = S === "thinking" ? 3.2 : 1;
    LY.forEach((ly, li) => {
      const N = 96,
        pts = [];
      for (let i = 0; i < N; i++) {
        const th = (i / N) * Math.PI * 2,
          u = Math.abs(((th / (Math.PI * 2)) % 1) * 2 - 1),
          band = B[Math.min(15, Math.floor(u * 16))];
        const r =
          R *
          (1 +
            0.03 * Math.sin(t / 1300 + li) +
            reduce *
              (L * ly.a * 2.4 * Math.sin(ly.k * th + (t / 1000) * ly.s * spin) +
                band * (li < 2 ? 0.3 : 0.14) * (0.3 + L)));
        pts.push([cx + Math.cos(th) * r, cy + Math.sin(th) * r]);
      }
      c.beginPath();
      pts.forEach((p, i) => {
        const n = pts[(i + 1) % N],
          mx = (p[0] + n[0]) / 2,
          my = (p[1] + n[1]) / 2;
        i ? c.quadraticCurveTo(p[0], p[1], mx, my) : c.moveTo(mx, my);
      });
      c.closePath();
      if (li < 2) {
        c.fillStyle = col(ly.al * (dark ? 1 : 0.8));
        c.fill();
      } else {
        const gr = c.createRadialGradient(
          cx - R * 0.3,
          cy - R * 0.35,
          R * 0.05,
          cx,
          cy,
          R * 1.1,
        );
        gr.addColorStop(
          0,
          dark ? "rgba(255,255,255,.85)" : "rgba(255,255,255,.95)",
        );
        gr.addColorStop(0.3, col(0.95));
        gr.addColorStop(1, col(dark ? 0.55 : 0.85));
        c.fillStyle = gr;
        c.fill();
        c.lineWidth = 1.5;
        c.strokeStyle = col(0.6);
        c.stroke();
      }
    });
    c.globalCompositeOperation = "source-over";
    if (S === "thinking")
      for (let i = 0; i < 8; i++) {
        const an2 = t / 700 + (i / 8) * Math.PI * 2,
          rr = R * 1.45;
        c.beginPath();
        c.arc(
          cx + Math.cos(an2) * rr,
          cy + Math.sin(an2) * rr * 0.9,
          3.5,
          0,
          7,
        );
        c.fillStyle = col(0.35 + 0.65 * ((i + 1) / 8));
        c.fill();
      }
  }
  raf = requestAnimationFrame(frame);

  app.stop = () => {
    cancelAnimationFrame(raf);
    clearInterval(vadT);
    stopSpeak();
    document.removeEventListener("keydown", key);
    stream && stream.getTracks().forEach((t) => t.stop());
  };
  setS("idle");
  return app;
}
