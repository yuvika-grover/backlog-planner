// api/parse.js
// Vercel Serverless Function (CommonJS) — Gemini 3.5 Flash-Lite Multimodal Parser

const MAX_FILE_BYTES = 6 * 1024 * 1024; // 6 MB per file
const ALLOWED_MIME_PREFIXES = [
  "image/",
  "application/pdf",
  "text/plain",
  "text/csv"
];

function setCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function estimateBase64Bytes(base64Str) {
  const clean = base64Str.replace(/\s/g, "");
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - padding;
}

function sanitizeParsedOutput(raw) {
  const dailyHoursNum = Number(raw?.daily_hours);
  const daily_hours =
    Number.isFinite(dailyHoursNum) && dailyHoursNum >= 1 && dailyHoursNum <= 18
      ? Math.round(dailyHoursNum * 2) / 2
      : null;

  const speed_adjustments = {};
  if (raw && typeof raw.speed_adjustments === "object" && !Array.isArray(raw.speed_adjustments)) {
    for (const [k, v] of Object.entries(raw.speed_adjustments)) {
      const subject = String(k || "").trim();
      const delta = Number(v);
      if (subject && Number.isFinite(delta)) {
        speed_adjustments[subject] = Math.round(delta);
      }
    }
  }

  const lectures = [];
  if (Array.isArray(raw?.lectures)) {
    for (const item of raw.lectures) {
      const subject = String(item?.subject || "General").trim() || "General";
      const lecture = String(item?.lecture || item?.title || "").trim();
      const duration = Math.round(Number(item?.duration_mins));
      if (!lecture) continue;
      lectures.push({
        subject,
        lecture,
        duration_mins: Number.isFinite(duration) && duration > 0 ? duration : 60
      });
    }
  }

  return { daily_hours, speed_adjustments, lectures };
}

module.exports = async (req, res) => {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed. Use POST." });
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      error: "Server is missing GEMINI_API_KEY. Add it in Vercel Project Settings → Environment Variables."
    });
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ error: "Invalid JSON request body." });
    }
  }

  const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
  const files = Array.isArray(body?.files) ? body.files : [];

  if (!prompt && files.length === 0) {
    return res.status(400).json({
      error: "Please provide instructions, at least one PDF/image file, or both."
    });
  }

  const parts = [];

  for (const file of files) {
    const name = String(file?.name || "attachment");
    const mimeType = String(file?.mimeType || "").toLowerCase();
    const rawData = typeof file?.data === "string" ? file.data.trim() : "";

    if (!rawData) {
      return res.status(400).json({ error: `File "${name}" is empty or unreadable.` });
    }

    const isAllowed = ALLOWED_MIME_PREFIXES.some((prefix) => mimeType.startsWith(prefix));
    if (!isAllowed) {
      return res.status(400).json({
        error: `Unsupported file type for "${name}" (${mimeType || "unknown"}). Upload PDFs, images, TXT, or CSV.`
      });
    }

    const approxBytes = estimateBase64Bytes(rawData);
    if (approxBytes > MAX_FILE_BYTES) {
      return res.status(413).json({
        error: `File "${name}" exceeds the 6 MB limit. Please compress or split it into smaller batches.`
      });
    }

    parts.push({
      inlineData: {
        mimeType,
        data: rawData
      }
    });
  }

  const userText = prompt
    ? `Student instructions:\n${prompt}`
    : "Extract all pending/study lectures, their subject names, and durations in minutes from the attached files.";
  parts.push({ text: userText });

  const systemInstruction = [
    "You are an expert study-backlog parser for a student timetable app.",
    "The student may write in English, Hindi, or Hinglish, and may include typos, shorthand, date ranges, backlog filters (e.g., 'skip completed', 'only pending', 'ignore revision'), daily hour caps, and per-subject speed adjustments (e.g., 'DT -25 min', 'Law +10 min').",
    "Carefully extract every relevant lecture from the attached PDFs, screenshots, photos, and text instructions.",
    "Rules:",
    "1. Preserve exact, clean subject names consistently across lectures and speed_adjustments.",
    "2. Convert all durations to integer minutes (e.g., 1h 30m -> 90, 2.5 hrs -> 150). If a lecture duration is not explicitly listed, estimate 60 minutes.",
    "3. If the student mentions a daily study cap (e.g., '6.5 hrs daily' or 'roz 8 ghante'), set daily_hours to that number; otherwise set daily_hours to null.",
    "4. If the student mentions per-subject speed adjustments (negative = faster per lecture, positive = slower per lecture), put them in speed_adjustments. Include any other discovered subjects with value 0.",
    "5. Follow any filters strictly (e.g., ignore rows marked Done/Completed if asked to keep only pending/backlog).",
    "6. Return ONLY valid JSON matching this exact schema (no markdown fences, no commentary):",
    '{"daily_hours": 6.5, "speed_adjustments": {"Subject Name": 0}, "lectures": [{"subject": "Exact Subject Name", "lecture": "Lecture title", "duration_mins": 90}]}'
  ].join("\n");

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`;

  const payload = {
    systemInstruction: {
      parts: [{ text: systemInstruction }]
    },
    contents: [
      {
        role: "user",
        parts
      }
    ],
    generationConfig: {
      responseMimeType: "application/json"
    }
  };

  try {
    const apiRes = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    const data = await apiRes.json().catch(() => null);

    if (!apiRes.ok) {
      const msg = data?.error?.message || `Gemini API returned HTTP ${apiRes.status}.`;
      return res.status(apiRes.status).json({ error: msg });
    }

    const candidateText = data?.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || "")
      .join("")
      .trim();

    if (!candidateText) {
      return res.status(502).json({
        error: "Gemini returned an empty response. Try clearer images or shorter instructions."
      });
    }

    let parsed;
    try {
      const cleaned = candidateText
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
      parsed = JSON.parse(cleaned);
    } catch {
      return res.status(502).json({
        error: "Gemini response could not be parsed as valid JSON. Please try again with a smaller batch."
      });
    }

    return res.status(200).json(sanitizeParsedOutput(parsed));
  } catch (err) {
    return res.status(500).json({
      error: `Request to Gemini failed: ${err?.message || "Unknown network error"}`
    });
  }
};