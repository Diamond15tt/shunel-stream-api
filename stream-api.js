/**
 * SHUNEL — API Proxy de Audio para YouTube (Node.js 18+)
 * Archivo para el backend (Render, Railway, Fly.io, Koyeb o VPS).
 *
 * Dependencias npm: express, cors
 * Binario requerido en el sistema: yt-dlp
 * Opcional (recomendado en Render): Secret File /etc/secrets/cookies.txt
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

app.use(
  cors({
    origin: '*',
    exposedHeaders: ['Content-Range', 'Content-Length', 'Accept-Ranges']
  })
);

// Caché en memoria de URLs resueltas (refrescamos cada 2 horas)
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

function formatExecError(err) {
  return {
    message: err.message,
    code: err.code ?? null,
    killed: Boolean(err.killed),
    signal: err.signal ?? null,
    stderr: (err.stderr || '').trim(),
    stdout: (err.stdout || '').trim()
  };
}

async function resolveAudioUrl(videoId, forceRefresh = false) {
  if (!isValidVideoId(videoId)) {
    throw new Error('ID de YouTube inválido');
  }

  const cached = urlCache.get(videoId);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.url;
  }

  const args = [
    '-f', 'bestaudio[ext=m4a]/bestaudio',
    '-g',
    '--no-playlist'
  ];

  // Si existe /etc/secrets/cookies.txt en Render, se usa automáticamente
  if (fs.existsSync(COOKIES_PATH)) {
    args.push('--cookies', COOKIES_PATH);
  }

  args.push(`https://www.youtube.com/watch?v=${videoId}`);

  const { stdout } = await execFileAsync(YT_DLP_BIN, args, { timeout: 60000 });

  const directUrl = stdout.trim().split('\n')[0];
  if (!directUrl) {
    throw new Error('No se pudo obtener la URL de audio');
  }

  pruneCacheIfNeeded();
  urlCache.set(videoId, {
    url: directUrl,
    expiresAt: Date.now() + CACHE_TTL_MS
  });

  return directUrl;
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    cachedTracks: urlCache.size,
    cookiesLoaded: fs.existsSync(COOKIES_PATH)
  });
});

app.get('/api/resolve', async (req, res) => {
  try {
    await resolveAudioUrl(req.query.id);
    res.json({ ok: true });
  } catch (err) {
    const details = formatExecError(err);
    console.error('Resolve error:', details);
    res.status(400).json({ error: err.message, details });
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
    const details = formatExecError(err);
    console.error('Stream error:', details);
    if (err.name !== 'AbortError' && !res.headersSent) {
      res.status(500).json({ error: 'Error al transmitir el audio', details });
    }
  }
});

app.listen(PORT, () => {
  console.log(`Shunel Stream API escuchando en puerto ${PORT}`);
});