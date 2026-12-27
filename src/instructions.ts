import { ttsEnabled } from "./tts";
import { uploadsConfigured } from "./upload-token";

// Claude Code cuts this at 4,096 characters, and older versions at 2,048.
export function serverInstructions(): string {
  return [
    "Transcribe and analyze recorded speech with AssemblyAI. Use these tools when the user has an audio or video " +
      "recording (meeting, call, interview, podcast, lecture, voice note) and wants a transcript, subtitles, " +
      "who said what, a summary, action items, a translation, or sensitive data redacted, even if they do not " +
      "name AssemblyAI.",
    "",
    "Workflow:",
    "1. `submit_transcript` starts a job from a public media URL in `audio_url` and returns a `transcript_id`. " +
      "Google Drive share links and GitHub file pages work too. " +
      "In ChatGPT only, pass a file the user attached in `file` and omit `audio_url`." +
      (uploadsConfigured() ? " For a file on the user's computer, call `create_upload_url` first." : ""),
    "2. Choose options when you submit. Speaker labels (`speaker_labels`) and PII redaction (`redact_pii`) cannot " +
      "be added to a finished transcript.",
    "3. Poll `get_transcript` every ~3 seconds until the status is completed or error. Do not submit the same " +
      "recording again while a job is in progress.",
    "4. For follow-up questions, reuse the `transcript_id`. `summarize_transcript` writes a freeform summary or " +
      "answers a custom prompt. `understand_transcript` does chaptered summaries, action items, translation and " +
      "speaker identification.",
    "",
    "`delete_transcript` is permanent. Call it only when the user explicitly asks.",
    ...(ttsEnabled() ? ["`create_speech` turns text into spoken audio. Call it only when the user asks for audio."] : []),
  ].join("\n");
}
