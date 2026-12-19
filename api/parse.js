// api/parse.js
// Vercel Serverless Function (CommonJS) — Gemini Multimodal Parser with Auto-Fallback

const MAX_FILE_BYTES = 6 * 1024 * 1024; // 6 MB per file
const ALLOWED_MIME_PREFIXES = [
  "image/",
  "application/pdf",
  "text/plain",
  "text/csv"
];

const MODEL_FALLBACK_LIST = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.8-flash"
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

function isValidIsoDate(str) {
  if (typeof str !== "string") return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str.trim())) return false;
  const d = new Date(str.trim() + "T00:00:00");
  return !Number.isNaN(d.getTime());
}

function sanitizeParsedOutput(raw) {
  const start_date = isValidIsoDate(raw?.start_date) ? raw.start_date.trim() : null;
  const deadline = isValidIsoDate(raw?.deadline) ? raw.deadline.trim() : null;

  const dailyHoursNum = Number(raw?.daily_hours);
  const daily_hours =
    Number.isFinite(dailyHoursNum) && dailyHoursNum >= 2 && dailyHoursNum <= 14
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

  const summary = typeof raw?.summary === "string" ? raw.summary.trim() : "";

  return {
    start_date,
    deadline,
    daily_hours,
    speed_adjustments,
    summary,
    lectures
  };
}

function isRetryableStatus(status, message) {
  if (status === 429 || status === 500 || status === 503 || status === 504) return true;
  const lower = String(message || "").toLowerCase();
  return lower.includes("high demand") || lower.includes("overloaded") || lower.includes("unavailable");
}

module.exports = async (req, res) => {
  setCorsHeaders(res);

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed. Use POST." });
  }

 let rawBody = req.body;
  if (typeof rawBody === "string") {
    try { rawBody = JSON.parse(rawBody); } catch { rawBody = {}; }
  }
  const userApiKey = typeof rawBody?.userApiKey === "string" ? rawBody.userApiKey.trim() : "";
  const apiKey = userApiKey || process.env.GEMINI_API_KEY;

  if (!apiKey) {
    return res.status(400).json({
      error: "Please enter your Gemini API key in the Ask Gemini window."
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
  const context = body?.context && typeof body.context === "object" ? body.context : {};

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

  const currentStart = isValidIsoDate(context.startDate) ? context.startDate : "not set";
  const currentDeadline = isValidIsoDate(context.deadline) ? context.deadline : "not set";
  const currentDailyHours = Number.isFinite(Number(context.maxDailyHours))
    ? Number(context.maxDailyHours)
    : 6;
  const todayIso = isValidIsoDate(context.today) ? context.today : new Date().toISOString().slice(0, 10);

  const contextBlock = [
    "Current planner settings from the student's screen:",
    `- Today's study date: ${todayIso}`,
    `- Selected Start Date: ${currentStart}`,
    `- Selected Target Deadline: ${currentDeadline}`,
    `- Selected Max Daily Hours: ${currentDailyHours}`
  ].join("\n");

  const userText = prompt
    ? `${contextBlock}\n\nStudent instructions (may be in English, Hindi, or Hinglish with typos):\n${prompt}`
    : `${contextBlock}\n\nExtract all pending/study lectures, their subject names, and durations in minutes from the attached files.`;

  parts.push({ text: userText });

  const systemInstruction = [
    "You are an intelligent study-backlog parser and scheduler for the No-Panic Planner web app.",
    "The student can upload PDFs/photos/screenshots of their planner or lecture list AND write instructions in English, Hindi, or Hinglish — including typos, shorthand, or casual phrasing.",
    "Examples of instructions you must understand accurately:",
    "- 'is date se lecture cover karne hain' / 'start from 20 dec' -> set start_date to YYYY-MM-DD",
    "- '31 dec tak khatam karna hai' / 'deadline 5 jan' -> set deadline to YYYY-MM-DD",
    "- 'Lecture 12 se mera pending hai' / 'skip first 10 lectures' / 'only pending, ignore done' -> EXCLUDE earlier/completed lectures and return only the remaining backlog",
    "- 'roz 7 ghante padhna hai' / 'daily 6.5 hrs' -> set daily_hours (range 2 to 14)",
    "- 'DT -25 min, Law +10 min' -> put per-subject minute adjustments in speed_adjustments (negative = faster, positive = slower, 0 = raw time)",
    "Strict rules:",
    "1. Align your output with both the uploaded files AND the student's instructions. If instructions mention a date range, deadline, or starting lecture, obey it strictly.",
    "2. If the student does NOT override start_date, deadline, or daily_hours in their text, return null for that field so the app keeps the student's selected screen settings.",
    "3. Keep exact, clean, consistent subject names across lectures and speed_adjustments.",
    "4. Convert every lecture duration to integer minutes (e.g., 1h 30m -> 90, 2.5 hrs -> 150). If missing, estimate 60.",
    "5. Include every discovered subject in speed_adjustments (0 if not modified).",
    "6. Add a short, clear 1-sentence 'summary' in English explaining what was imported and any filters/dates applied.",
    "7. Return ONLY valid JSON matching this exact schema (no markdown fences, no extra text):",
    '{"start_date": "2026-12-18", "deadline": "2026-12-31", "daily_hours": 6.5, "speed_adjustments": {"Subject Name": 0}, "summary": "Imported 24 pending lectures starting from Lecture 12.", "lectures": [{"subject": "Exact Subject Name", "lecture": "Lecture title", "duration_mins": 90}]}'
  ].join("\n");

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

  let lastStatus = 500;
  let lastErrorMsg = "All Gemini models are currently busy. Please try again in a moment.";

  for (const model of MODEL_FALLBACK_LIST) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

    try {
      const apiRes = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });

      const data = await apiRes.json().catch(() => null);

      if (!apiRes.ok) {
        const msg = data?.error?.message || `Gemini API returned HTTP ${apiRes.status}.`;
        lastStatus = apiRes.status;
        lastErrorMsg = msg;
        if (isRetryableStatus(apiRes.status, msg)) {
          continue;
        }
        return res.status(apiRes.status).json({ error: msg });
      }

      const candidateText = data?.candidates?.[0]?.content?.parts
        ?.map((p) => p.text || "")
        .join("")
        .trim();

      if (!candidateText) {
        lastStatus = 502;
        lastErrorMsg = "Gemini returned an empty response. Try clearer images or shorter instructions.";
        continue;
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
      lastStatus = 500;
      lastErrorMsg = `Request to Gemini failed: ${err?.message || "Unknown network error"}`;
    }
  }

  return res.status(lastStatus).json({ error: lastErrorMsg });
};
