/** Some MCP clients read only content[].text, so every feature result renders as plain text. */

interface SuChapter {
  start: number;
  end: number;
  text?: string;
  bullets?: string[] | string;
  headline: string;
}

interface SuActionItem {
  action_item: string;
  quote?: string | null;
  timestamp?: number | null;
}

export interface TranslatedUtterance {
  speaker: string;
  text: string;
  start: number;
  end: number;
  translated_texts?: Record<string, string>;
}

export interface SpeechUnderstandingResponse {
  translation?: { status?: string };
  speaker_identification?: { status?: string; mapping?: Record<string, string> };
  custom_formatting?: {
    status?: string;
    formatted_text?: string;
    mapping?: Record<string, string>;
    formatted_utterances?: Array<{
      speaker: string; text: string; start: number; end: number;
      words?: Array<{ text: string; start: number; end: number; confidence: number; speaker: string | null }>;
    }>;
  };
  summarization?: {
    status?: string;
    summary_type?: string;
    effort?: string;
    summary?: SuChapter[];
    block_summary?: string;
  };
  action_items?: { status?: string; effort?: string; items?: SuActionItem[] };
}

export interface ContentSafetyLabels {
  status?: string;
  summary?: Record<string, number>;
  severity_score_summary?: Record<string, { low?: number; medium?: number; high?: number }>;
  results?: Array<{
    text?: string;
    timestamp?: { start?: number; end?: number };
    labels?: Array<{ label: string; confidence: number }>;
  }>;
}

export interface IabCategoriesResult {
  status?: string;
  summary?: Record<string, number>;
}

export interface AutoHighlightsResult {
  status?: string;
  results?: Array<{ count: number; rank: number; text: string; timestamps?: Array<{ start?: number; end?: number }> }>;
}

export function formatMs(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "0:00";
  const totalSec = Math.floor(ms / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/** API payloads are not validated at runtime, so a malformed range returns undefined. */
export function formatTimestampRange(start: unknown, end: unknown): string | undefined {
  if (typeof start !== "number" || typeof end !== "number" ||
      !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return undefined;
  return `${formatMs(start)}–${formatMs(end)} (start=${start}ms end=${end}ms from audio start)`;
}

export function renderEntityEvidence(entities: Array<{ text: string; entity_type: string; start: number; end: number }>): string[] {
  const evidence: string[] = [];
  for (const e of entities) {
    const range = formatTimestampRange(e.start, e.end);
    if (range) evidence.push(`${e.entity_type}: ${e.text} @ ${range}`);
  }
  return evidence.length ? ["", "--- entity_evidence ---", ...evidence] : [];
}

export function renderContentSafetyEvidence(labels: ContentSafetyLabels): string[] {
  const evidence: string[] = [];
  for (const r of Array.isArray(labels.results) ? labels.results : []) {
    const range = formatTimestampRange(r?.timestamp?.start, r?.timestamp?.end);
    if (!range) continue;
    const categories = (Array.isArray(r.labels) ? r.labels : [])
      .map((label) => `${label.label}: ${formatScore(label.confidence)}`).join(", ");
    evidence.push(`${range}${categories ? ` [${categories}]` : ""}${r.text ? `: ${r.text}` : ""}`);
  }
  return evidence.length ? ["", "--- content_safety_evidence ---", ...evidence] : [];
}

/** The API returns `translated_texts` as an object or as a JSON-encoded string. */
export function normalizeTranslatedTexts(value: unknown): Record<string, string> | undefined {
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [lang, text] of Object.entries(raw)) {
    if (typeof text === "string") out[lang] = text;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeTranslatedUtterances<T extends { translated_texts?: unknown }>(
  utterances: T[] | undefined
): Array<Omit<T, "translated_texts"> & { translated_texts?: Record<string, string> }> | undefined {
  if (!Array.isArray(utterances)) return undefined;
  return utterances.filter(u => u != null && typeof u === "object").map((u) => {
    if (!("translated_texts" in u)) return u as Omit<T, "translated_texts"> & { translated_texts?: Record<string, string> };
    const normalized = normalizeTranslatedTexts(u.translated_texts);
    if (normalized) return { ...u, translated_texts: normalized };
    const { translated_texts: _dropped, ...rest } = u;
    return rest as Omit<T, "translated_texts"> & { translated_texts?: Record<string, string> };
  });
}

export function renderTranslations(translatedTexts: Record<string, string>): string[] {
  const lines: string[] = [];
  for (const [lang, text] of Object.entries(translatedTexts)) {
    lines.push("", `--- translation:${lang} ---`, text);
  }
  return lines;
}

export function speakerPrefix(speaker: unknown): string {
  return typeof speaker === "string" && speaker.length > 0 ? `[${speaker}] ` : "";
}

export function renderTranslatedUtterances(utterances: TranslatedUtterance[]): string[] {
  const withTranslations = utterances.filter(
    (u) => u.translated_texts && Object.keys(u.translated_texts).length > 0
  );
  if (withTranslations.length === 0) return [];
  const lines = ["", "--- translated_utterances (per-speaker; start/end ms from audio start) ---"];
  for (const u of withTranslations) {
    for (const [lang, text] of Object.entries(u.translated_texts!)) {
      lines.push(`${speakerPrefix(u.speaker)}${formatMs(u.start)}–${formatMs(u.end)} ${lang}: ${text}`);
    }
  }
  return lines;
}

function renderSpeakerIdentification(mapping: Record<string, string>): string[] {
  const lines = ["", "--- speaker_identification (diarization label → identified speaker) ---"];
  for (const [label, who] of Object.entries(mapping)) lines.push(`${label} → ${who}`);
  return lines;
}

function renderCustomFormatting(formattedText: string): string[] {
  return ["", CUSTOM_FORMATTING_HEADER, formattedText];
}

export function renderSuSummary(chapters: SuChapter[]): string[] {
  const lines = ["", "--- su_summary (chaptered summary; start–end are m:ss) ---"];
  for (const c of chapters) {
    const head = `[${formatMs(c.start)}–${formatMs(c.end)}] ${c.headline}`;
    const raw = Array.isArray(c.bullets) ? c.bullets : typeof c.bullets === "string" ? [c.bullets] : [];
    const bullets = raw
      .filter((b): b is string => typeof b === "string")
      .flatMap((b) => b.split(/\r?\n/))
      .filter((b) => b.trim() !== "");
    if (bullets.length > 0) {
      lines.push(head);
      // The API may already prefix each bullet with "- " or "• ".
      for (const b of bullets) lines.push(`  - ${b.trim().replace(/^[-•*]\s+/, "")}`);
    } else if (typeof c.text === "string" && c.text !== "") {
      lines.push(`${head} — ${c.text}`);
    } else {
      lines.push(head);
    }
  }
  return lines;
}

function renderActionItems(items: SuActionItem[]): string[] {
  const lines = ["", "--- action_items ---"];
  for (const i of items) {
    const hasQuote = typeof i.quote === "string" && i.quote.length > 0;
    const hasTimestamp = typeof i.timestamp === "number" && Number.isFinite(i.timestamp);
    let details = "";
    if (hasQuote && hasTimestamp) {
      details = ` (quote: "${i.quote}" @ ${formatMs(i.timestamp)})`;
    } else if (hasQuote) {
      details = ` (quote: "${i.quote}")`;
    } else if (hasTimestamp) {
      details = ` (@ ${formatMs(i.timestamp)})`;
    }
    lines.push(`- ${i.action_item}${details}`);
  }
  return lines;
}

const CUSTOM_FORMATTING_HEADER = "--- custom_formatting (transcript with requested formats applied) ---";

export function renderSpeechUnderstanding(response: SpeechUnderstandingResponse, includeFormattedWords = false): string[] {
  const lines: string[] = [];
  const featureOrder = [
    "translation",
    "speaker_identification",
    "custom_formatting",
    "summarization",
    "action_items",
  ] as const;

  for (const feature of featureOrder) {
    const result = response[feature];
    if (!result) continue;
    if (result.status !== undefined && result.status !== "success") {
      lines.push("", `(${feature}: ${result.status})`);
      continue;
    }

    switch (feature) {
      case "speaker_identification": {
        const mapping = response.speaker_identification?.mapping;
        if (mapping && Object.keys(mapping).length > 0) {
          lines.push(...renderSpeakerIdentification(mapping));
        }
        break;
      }
      case "custom_formatting": {
        const cf = response.custom_formatting;
        const formattedUtterances = Array.isArray(cf?.formatted_utterances) ? cf.formatted_utterances.filter((u) => u != null) : [];
        const mapping = Object.entries(cf?.mapping ?? {});
        if (cf?.formatted_text) {
          lines.push(...renderCustomFormatting(cf.formatted_text));
        } else if (formattedUtterances.length > 0 || mapping.length > 0) {
          lines.push("", CUSTOM_FORMATTING_HEADER);
        }
        for (const u of formattedUtterances) {
          lines.push(`${speakerPrefix(u.speaker)}${formatMs(u.start)}–${formatMs(u.end)}: ${u.text}`);
        }
        if (!cf?.formatted_text) {
          for (const [original, formatted] of mapping) lines.push(`${original} → ${formatted}`);
        }
        if (includeFormattedWords) {
          let hasFormattedWords = false;
          for (const u of formattedUtterances) {
            for (const word of Array.isArray(u.words) ? u.words : []) {
              if (!word || typeof word.text !== "string" || !Number.isFinite(word.start) ||
                  !Number.isFinite(word.end) || word.start < 0 || word.end < word.start) continue;
              if (!hasFormattedWords) {
                lines.push("", "--- formatted_words (start/end are milliseconds from audio start) ---");
                hasFormattedWords = true;
              }
              lines.push(`${speakerPrefix(word.speaker ?? u.speaker)}${word.start}–${word.end}: ${word.text}`);
            }
          }
        }
        break;
      }
      case "summarization": {
        const su = response.summarization;
        if (su?.block_summary) {
          lines.push("", "--- su_block_summary ---", su.block_summary);
        }
        if (su?.summary && su.summary.length > 0) {
          lines.push(...renderSuSummary(su.summary));
        } else if (su?.summary) {
          lines.push("", "--- su_summary (chaptered summary; start–end are m:ss) ---", "(no chapters returned)");
        }
        break;
      }
      case "action_items": {
        const ai = response.action_items;
        if (ai?.items && ai.items.length > 0) {
          lines.push(...renderActionItems(ai.items));
        } else if (ai?.items) {
          lines.push("", "--- action_items ---", "(none found)");
        }
        break;
      }
      default:
        break;
    }
  }

  return lines;
}

export function formatScore(value: unknown): string {
  return typeof value === "number" ? value.toFixed(2) : String(value);
}

export function renderContentSafety(labels: ContentSafetyLabels): string[] {
  if (labels.status !== undefined && labels.status !== "success") {
    return ["", `(content_safety: ${labels.status})`];
  }
  const lines = ["", "--- content_safety (label: confidence 0–1) ---"];
  for (const [label, confidence] of Object.entries(labels.summary ?? {})) {
    const sev = labels.severity_score_summary?.[label];
    const sevText = sev
      ? ` (severity low=${formatScore(sev.low ?? 0)} medium=${formatScore(sev.medium ?? 0)} high=${formatScore(sev.high ?? 0)})`
      : "";
    lines.push(`${label}: ${formatScore(confidence)}${sevText}`);
  }
  return lines;
}

export function renderTopics(result: IabCategoriesResult): string[] {
  if (result.status !== undefined && result.status !== "success") {
    return ["", `(topics: ${result.status})`];
  }
  const lines = ["", "--- topics (IAB categories; relevance 0–1; top 10) ---"];
  const entries = Object.entries(result.summary ?? {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);
  for (const [topic, relevance] of entries) lines.push(`${topic}: ${formatScore(relevance)}`);
  return lines;
}

export function renderHighlights(result: AutoHighlightsResult): string[] {
  if (result.status !== undefined && result.status !== "success") {
    return ["", `(highlights: ${result.status})`];
  }
  const lines = ["", "--- highlights (key phrases; count = occurrences) ---"];
  const results = [...(result.results ?? [])].sort((a, b) => b.rank - a.rank);
  for (const r of results) lines.push(`${r.count}× "${r.text}"`);
  const evidence: string[] = [];
  for (const r of results) {
    for (const timestamp of Array.isArray(r.timestamps) ? r.timestamps : []) {
      const range = formatTimestampRange(timestamp?.start, timestamp?.end);
      if (range) evidence.push(`"${r.text}" @ ${range}`);
    }
  }
  if (evidence.length) lines.push("", "--- highlight_evidence ---", ...evidence);
  return lines;
}

export function renderUnredactedText(text: string): string[] {
  return ["", "--- unredacted_text (returned because redact_pii_return_unredacted was set) ---", text];
}

export function renderRedactedAudio(url: string): string[] {
  return ["", "--- redacted_audio ---", url, "(link expires ~24 hours after transcription)"];
}

export function renderWarnings(warnings: Array<string | { message?: string }>): string[] {
  const lines = ["", "--- warnings (processing notes from AssemblyAI) ---"];
  for (const w of warnings) {
    const text = typeof w === "string" ? w : (w?.message ?? String(w));
    if (text) lines.push(`- ${text}`);
  }
  return lines;
}
