// The Ranking Debate voices — ElevenLabs text-to-speech for the four panelists.
// A pool of 8 voices (4 women, 4 men). Each new session, the page seats 4 of them and shuffles who plays which role.
// Env: ELEVENLABS_API_KEY (required for real voices; without it the page shows the debate as text only)
// Optional voice swaps in Vercel: VOICE_SARAH, VOICE_MATILDA, VOICE_LAURA, VOICE_JESSICA,
//   VOICE_JUSTIN, VOICE_CHRIS, VOICE_CALLUM, VOICE_ROGER, ELEVENLABS_MODEL
// Only the panelists' own words are sent here. No visitor audio ever reaches this server.

const env = k => process.env[k];
const VOICES = {
  sarah: env("VOICE_SARAH") || "EXAVITQu4vr4xnSDxMaL",     // Sarah - mature, reassuring, confident
  matilda: env("VOICE_MATILDA") || "XrExE9yKIg1WjnnlVkGX", // Matilda - knowledgeable, upbeat
  laura: env("VOICE_LAURA") || "FGY2WhTYpPnrIDTdsKH5",     // Laura - quirky, sassy
  jessica: env("VOICE_JESSICA") || "cgSgspJ2msm6clMCkdW9", // Jessica - playful, bright, warm
  justin: env("VOICE_JUSTIN") || "9vM4b3wwAqkNGbidD7Mi",   // Justin - deep, warm storyteller
  chris: env("VOICE_CHRIS") || "xB7ZTAdAjd7cI20IXiAL",     // Chris Beck - hyped, big personality
  callum: env("VOICE_CALLUM") || "N2lVS1w4EtoT3dr4eOWO",   // Callum - husky trickster
  roger: env("VOICE_ROGER") || "CwhRBWXzGAHq8TQ4Fs17"      // Roger - laid-back, casual
};
// Each seat gets its own delivery: lower stability = more expressive.
const STYLE = {
  historian:  { stability: 0.58, style: 0.25, speed: 0.97 },
  stats:      { stability: 0.62, style: 0.15, speed: 1.03 },
  superfan:   { stability: 0.32, style: 0.65, speed: 1.06 },
  contrarian: { stability: 0.42, style: 0.5,  speed: 1.0 }
};
const cache = new Map();

module.exports = async (req, res) => {
  if (!(await require("./_lwgate")(req, res, "ranking-debate"))) return;
  if (!allowedRequest(req)) return blockRequest(res);
  const key = process.env.ELEVENLABS_API_KEY;
  const model = process.env.ELEVENLABS_MODEL || "eleven_flash_v2_5";
  if (req.method === "GET") {
    const out = { api_key_set: !!key, voices: VOICES };
    if (key) {
      try {
        const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${VOICES.roger}?output_format=mp3_22050_32`, {
          method: "POST", headers: { "xi-api-key": key, "content-type": "application/json" },
          body: JSON.stringify({ text: "Hi.", model_id: model })
        });
        out.voice = r.ok ? "working" : `error ${r.status}: ${(await r.text()).slice(0, 200)}`;
      } catch (e) { out.voice = "error: " + e.message; }
    }
    return res.json(out);
  }
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!key) return res.status(501).json({ error: "voice_off" });
  const b = req.body || {};
  const voice = VOICES[b.voice] ? b.voice : "roger";
  const role = STYLE[b.role] ? b.role : "historian";
  const text = String(b.text || "").replace(/\*\*/g, "").trim().slice(0, 900);
  if (!text) return res.status(400).json({ error: "empty" });
  const st = STYLE[role];
  const ck = voice + "|" + role + "|" + text;
  if (cache.has(ck)) return res.json(cache.get(ck));
  try {
    const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${VOICES[voice]}?output_format=mp3_44100_64`, {
      method: "POST",
      headers: { "xi-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({
        text, model_id: model,
        voice_settings: { stability: st.stability, similarity_boost: 0.8, style: st.style, speed: st.speed, use_speaker_boost: true }
      })
    });
    if (!r.ok) return res.status(502).json({ error: "voice_failed" });
    const out = { audio: Buffer.from(await r.arrayBuffer()).toString("base64") };
    if (cache.size > 120) cache.clear();
    cache.set(ck, out);
    return res.json(out);
  } catch (e) {
    return res.status(502).json({ error: "voice_failed" });
  }
};

// ---------- website lock ----------
function allowedRequest(req) {
  if (String(process.env.LOCK_OFF || "") === "1") return true;
  const sites = ["nusparkpublishing.com", "nusparkmarketing.com", "nusparklearnwow.com"]
    .concat(String(process.env.ALLOWED_SITES || "").split(",").map(s => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")).filter(Boolean));
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase().split(":")[0];
  const ok = u => {
    try {
      const h = new URL(u).hostname.toLowerCase();
      return h === host || h === "localhost" || h === "127.0.0.1" || sites.some(d => h === d || h.endsWith("." + d));
    } catch (e) { return false; }
  };
  const origin = req.headers.origin, ref = req.headers.referer || req.headers.referrer;
  if (origin && origin !== "null") return ok(origin);
  if (ref) return ok(ref);
  return req.method === "GET";
}
function blockRequest(res) {
  res.statusCode = 403;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ error: "not_allowed", message: "This tool only works on NuSpark websites." }));
}
