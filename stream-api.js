/**
 * SHUNEL — API Proxy de Audio para YouTube (Piped + fallback yt-dlp)
 * Archivo para el backend (Render, Railway, Fly.io, Koyeb o VPS).
 *
 * Endpoints:
 *  - GET /health           -> Verificación de estado
 *  - GET /api/resolve?id=  -> Precarga en caché la URL directa de audio (.m4a)
 *  - GET /api/stream?id=   -> Proxy de audio con soporte estricto de Range (206) para iOS Safari
 */

import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const app = express();
const PORT = process.env.PORT || 3000;
const YT_DLP_BIN = process.env.YT_DLP_PATH || 'yt-dlp';
const COOKIES_PATH = process.env.COOKIES_PATH || '/etc/secrets/cookies.txt';

// Instancias públicas de Piped API (se prueban en orden hasta que una responda)
const PIPED_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://api.piped.private.coffee',
  'https://pipedapi.leptons.xyz',
  'https://pipedapi.adminforge.de',
  'https://api.piped.yt',
  'https://pipedapi-libre.kavin.rocks',
  'https://pipedapi.drgns.space',
  'https://pipedapi.ducks.party'
];

app.use(
  cors({
    origin: '*',
    exposedHeaders: ['Content-Range', 'Content-Length', 'Accept-Ranges']
  })
);

const urlCache = new Map();
const CACHE_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;

function isValidVideoId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(id);
}

function pruneCacheIfNeeded() {
  if (urlCache.size < MAX_CACHE_ENTRIES) return;
  const oldestKey = urlCache.keys().next().value;
  if (oldestKey) urlCache.delete(oldestKey);
}

function pickBestM4aStream(audioStreams = []) {
  if (!Array.isArray(audioStreams) || audioStreams.length === 0) return null;

  // Prioriza audio/mp4 (m4a/AAC) por compatibilidad con iOS Safari en segundo plano
  const m4a = audioStreams
    .filter((s) => s.url && /mp4|m4a/i.test(s.mimeType || ''))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

  if (m4a.length > 0) return m4a[0].url;

  const fallback = audioStreams
    .filter((s) => s.url)
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

  return fallback[0]?.url || null;
}

async function resolveViaPiped(videoId) {
  const errors = [];

  for (const instance of PIPED_INSTANCES) {
    try {
      const res = await fetch(`${instance}/streams/${encodeURIComponent(videoId)}`, {
        signal: AbortSignal.timeout(6000),
        headers: { 'User-Agent': 'Shunel-PWA/1.0' }
      });

      if (!res.ok) {
        errors.push(`${instance}: HTTP ${res.status}`);
        continue;
      }

      const data = await res.json();
      const streamUrl = pickBestM4aStream(data.audioStreams);
      if (streamUrl) {
        return { url: streamUrl, source: instance };
      }
      errors.push(`${instance}: sin audioStreams`);
    } catch (err) {
      errors.push(`${instance}: ${err.message}`);
    }
  }

  throw new Error(`Ninguna instancia de Piped respondió (${errors.join(' | ')})`);
}

async function resolveViaYtDlp(videoId) {
  const args = ['-f', 'bestaudio[ext=m4a]/bestaudio', '-g', '--no-playlist'];
  if (fs.existsSync(COOKIES_PATH)) {
    args.push('--cookies', COOKIES_PATH);
  }
  args.push(`https://www.youtube.com/watch?v=${videoId}`);

  const { stdout } = await execFileAsync(YT_DLP_BIN, args, { timeout: 45000 });
  const directUrl = stdout.trim().split('\n')[0];
  if (!directUrl) throw new Error('yt-dlp no devolvió URL');
  return { url: directUrl, source: 'yt-dlp' };
}

async function resolveAudioUrl(videoId, forceRefresh = false) {
  if (!isValidVideoId(videoId)) {
    throw new Error('ID de YouTube inválido');
  }

  const cached = urlCache.get(videoId);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.url;
  }

  let resolved;
  try {
    resolved = await resolveViaPiped(videoId);
  } catch (pipedErr) {
    // Fallback a yt-dlp si hay cookies configuradas o por si Piped falla temporalmente
    try {
      resolved = await resolveViaYtDlp(videoId);
    } catch (ytErr) {
      throw new Error(`Piped: ${pipedErr.message} || yt-dlp: ${ytErr.stderr || ytErr.message}`);
    }
  }

  pruneCacheIfNeeded();
  urlCache.set(videoId, {
    url: resolved.url,
    source: resolved.source,
    expiresAt: Date.now() + CACHE_TTL_MS
  });

  return resolved.url;
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    mode: 'piped+ytdlp',
    cachedTracks: urlCache.size,
    cookiesLoaded: fs.existsSync(COOKIES_PATH)
  });
});

app.get('/api/resolve', async (req, res) => {
  try {
    await resolveAudioUrl(req.query.id);
    res.json({ ok: true });
  } catch (err) {
    console.error('Resolve error:', err.message);
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/stream', async (req, res) => {
  const videoId = req.query.id;
  if (!isValidVideoId(videoId)) {
    return res.status(400).json({ error: 'ID de YouTube inválido' });
  }

  const controller = new AbortController();
  req.on('close', () => controller.abort());

  try {
    let audioUrl = await resolveAudioUrl(videoId);
    const upstreamHeaders = {};
    if (req.headers.range) {
      upstreamHeaders.Range = req.headers.range;
    }

    let upstream = await fetch(audioUrl, {
      headers: upstreamHeaders,
      signal: controller.signal
    });

    if (upstream.status === 403 || upstream.status === 410) {
      audioUrl = await resolveAudioUrl(videoId, true);
      upstream = await fetch(audioUrl, {
        headers: upstreamHeaders,
        signal: controller.signal
      });
    }

    res.status(upstream.status);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'audio/mp4');
    res.setHeader('Cache-Control', 'no-store');

    const contentLength = upstream.headers.get('content-length');
    const contentRange = upstream.headers.get('content-range');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    if (contentRange) res.setHeader('Content-Range', contentRange);

    if (!upstream.body) {
      return res.end();
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => {
      if (!res.headersSent) res.status(502);
      res.end();
    });
    nodeStream.pipe(res);
  } catch (err) {
    console.error('Stream error:', err.message);
    if (err.name !== 'AbortError' && !res.headersSent) {
      res.status(500).json({ error: 'Error al transmitir el audio', details: err.message });
    }
  }
});

app.listen(PORT, () => {
  console.log(`Shunel Stream API (Piped + yt-dlp) escuchando en puerto ${PORT}`);
});