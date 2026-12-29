import { AssemblyAIError, UPLOAD_TIMEOUT_MS, uploadFile } from "../../../src/assemblyai";
import { log, logError, keyHash } from "../../../src/log";
import { MAX_UPLOAD_BYTES, readUploadToken, uploadsConfigured } from "../../../src/upload-token";

export const maxDuration = 60;
const UPLOAD_RETURN_RESERVE_MS = 5_000;

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

async function handle(req: Request, { params }: { params: Promise<{ token?: string[] }> }) {
  const start = Date.now();
  if (!uploadsConfigured()) return json(404, { error: "Local file uploads are not enabled on this server." });
  // Vercel logs request paths, so a token in the path is refused, not read.
  if ((await params).token) {
    return json(410, {
      error:
        "Upload tokens are no longer accepted in the URL. Call create_upload_url again and run the new command as it is given.",
    });
  }
  const token = /^Bearer +([\w-]+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!token) {
    return json(401, {
      error:
        "Send the upload token in an `Authorization: Bearer` header, as in the command from create_upload_url. " +
        "Never put it in the URL.",
    });
  }
  const apiKey = readUploadToken(token);
  if (!apiKey) {
    return json(401, {
      error: "This upload token is invalid or has expired. Call create_upload_url again and use the new command or headers.",
    });
  }

  // Vercel caps bodies at 4.5 MB, but other hosts don't.
  if (Number(req.headers.get("content-length")) > MAX_UPLOAD_BYTES) return tooLarge();
  let data: ArrayBuffer | undefined;
  try {
    data = await readCapped(req, MAX_UPLOAD_BYTES);
  } catch (err) {
    logError({ event: "upload_read_error", keyHash: keyHash(apiKey), status: "error" }, err);
    return json(400, { error: "Upload interrupted or aborted by client." });
  }
  if (!data) return tooLarge();
  if (data.byteLength === 0) {
    return json(400, {
      error:
        'The request body is empty: check the file path. Send the file with curl --data-binary @\'/path/to/file\' ' +
        '(on Windows: curl.exe --data-binary "@C:\\path\\to\\file"; ' +
        'in PowerShell: curl.exe --data-binary \'@C:\\path\\to\\file\').',
    });
  }

  try {
    const budgetMs = Math.min(UPLOAD_TIMEOUT_MS, maxDuration * 1000 - (Date.now() - start) - UPLOAD_RETURN_RESERVE_MS);
    const { upload_url } = await uploadFile(apiKey, data, budgetMs);
    log({
      event: "upload",
      keyHash: keyHash(apiKey),
      bytes: data.byteLength,
      status: "success",
      latencyMs: Date.now() - start,
    });
    return json(200, { upload_url });
  } catch (err) {
    logError({ event: "upload", keyHash: keyHash(apiKey), bytes: data.byteLength, status: "error" }, err);
    return uploadError(err);
  }
}

function tooLarge(): Response {
  return json(413, {
    error:
      "The file is too large: uploads are limited to 4.5 MB. Compress it (e.g. ffmpeg -i in -ac 1 -b:a 32k out.mp3) " +
      "or use a public URL with submit_transcript.",
  });
}

async function readCapped(req: Request, max: number): Promise<ArrayBuffer | undefined> {
  if (!req.body) return new ArrayBuffer(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

function uploadError(err: unknown): Response {
  const status = err instanceof AssemblyAIError ? err.status : 502;
  if (status === 401) return json(401, { error: "AssemblyAI rejected the API key (401)." });
  if (status >= 500) return json(502, { error: "AssemblyAI upload failed. Try again shortly." });
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  if (status === 429 && err instanceof AssemblyAIError && err.retryAfterSeconds !== undefined) {
    headers["Retry-After"] = String(err.retryAfterSeconds);
  }
  const { message } = err as Error;
  const error = err instanceof AssemblyAIError && err.detail ? `${message} (${err.detail})` : message;
  return Response.json({ error }, { status, headers });
}

export { handle as POST, handle as PUT };
