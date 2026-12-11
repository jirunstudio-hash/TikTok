const express = require('express');
const cors = require('cors');
const { Readable } = require('stream');
const ttlc = require('tiktok-live-connector');

const TikTokConnector = ttlc.TikTokLiveConnection || ttlc.WebcastPushConnection;
const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ origin: '*' }));

const ALLOWED_HOST_SUFFIXES = [
  'tiktokcdn.com',
  'tiktokcdn-us.com',
  'tiktokcdn-eu.com',
  'tiktokv.com',
  'byteoversea.com',
  'ibytedtos.com',
  'akamaized.net',
  'ttwstatic.com'
];

function isAllowedStreamHost(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    return ALLOWED_HOST_SUFFIXES.some(
      (suffix) => parsed.hostname === suffix || parsed.hostname.endsWith(`.${suffix}`)
    );
  } catch {
    return false;
  }
}

app.get('/health', (_req, res) => {
  res.json({ ok: true, idc: process.env.TIKTOK_TARGET_IDC || 'alisg' });
});

app.get('/api/live', async (req, res) => {
  const username = String(req.query.username || '').trim().replace(/^@+/, '');
  if (!username) {
    return res.status(400).json({ ok: false, error: 'Username wajib diisi' });
  }

  const options = {};
  if (process.env.TIKTOK_SESSION_ID) {
    options.sessionId = process.env.TIKTOK_SESSION_ID;
  }
  if (process.env.TIKTOK_TARGET_IDC) {
    options.ttTargetIdc = process.env.TIKTOK_TARGET_IDC;
  }

  try {
    const conn = new TikTokConnector(username, options);
    const roomInfo =
      typeof conn.fetchRoomInfo === 'function'
        ? await conn.fetchRoomInfo()
        : await conn.getRoomInfo();

    if (!roomInfo || Number(roomInfo.status) !== 2) {
      return res.status(404).json({ ok: false, error: `@${username} sedang tidak live` });
    }

    const streamUrl = roomInfo.stream_url || {};
    const flvMap = streamUrl.flv_pull_url || {};
    const flvUrl =
      flvMap.FULL_HD1 ||
      flvMap.HD1 ||
      flvMap.SD2 ||
      flvMap.SD1 ||
      flvMap.ORIGION ||
      Object.values(flvMap)[0] ||
      '';
    const hlsUrl = streamUrl.hls_pull_url || '';

    if (!hlsUrl && !flvUrl) {
      return res.status(404).json({ ok: false, error: 'URL stream live tidak ditemukan' });
    }

    return res.json({
      ok: true,
      username,
      title: roomInfo.title || '',
      hlsUrl,
      flvUrl
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err?.message || 'Gagal mengambil info live TikTok'
    });
  }
});

app.get('/api/stream', async (req, res) => {
  const targetUrl = String(req.query.url || '');
  if (!isAllowedStreamHost(targetUrl)) {
    return res.status(400).send('URL stream tidak valid');
  }

  try {
    const upstream = await fetch(targetUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Referer: 'https://www.tiktok.com/'
      }
    });

    if (!upstream.ok || !upstream.body) {
      return res.status(upstream.status || 502).send('Gagal memuat stream dari CDN');
    }

    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (
      contentType.includes('mpegurl') ||
      targetUrl.split('?')[0].endsWith('.m3u8')
    ) {
      const playlist = await upstream.text();
      const base = new URL(targetUrl);
      const rewritten = playlist
        .split('\n')
        .map((line) => {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) return line;
          const absUrl = new URL(trimmed, base).toString();
          return `/api/stream?url=${encodeURIComponent(absUrl)}`;
        })
        .join('\n');

      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      return res.send(rewritten);
    }

    res.setHeader('Content-Type', contentType);
    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => res.end());
    return nodeStream.pipe(res);
  } catch (err) {
    return res.status(502).send(err?.message || 'Stream proxy error');
  }
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`TikTok Live Proxy berjalan di port ${PORT}`);
  });
}

module.exports = app;
