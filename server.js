const express = require('express');
const cors = require('cors');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ origin: '*' }));

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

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

function buildTikTokHeaders() {
  const headers = {
    'User-Agent': DEFAULT_UA,
    Accept: 'application/json, text/html, */*',
    'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
    Referer: 'https://www.tiktok.com/'
  };

  const cookies = [];
  if (process.env.TIKTOK_SESSION_ID) {
    cookies.push(`sessionid=${process.env.TIKTOK_SESSION_ID.trim()}`);
  }
  if (process.env.TIKTOK_TARGET_IDC) {
    cookies.push(`tt-target-idc=${process.env.TIKTOK_TARGET_IDC.trim()}`);
  }
  if (cookies.length > 0) {
    headers.Cookie = cookies.join('; ');
  }
  return headers;
}

function extractStreamsFromPullData(liveRoom) {
  let hlsUrl = liveRoom?.stream_url?.hls_pull_url || '';
  let flvUrl = '';

  const flvMap = liveRoom?.stream_url?.flv_pull_url;
  if (flvMap && typeof flvMap === 'object') {
    flvUrl =
      flvMap.FULL_HD1 ||
      flvMap.HD1 ||
      flvMap.SD2 ||
      flvMap.SD1 ||
      flvMap.ORIGION ||
      Object.values(flvMap)[0] ||
      '';
  }

  const rawStreamData = liveRoom?.streamData?.pull_data?.stream_data;
  if (rawStreamData) {
    try {
      const parsed = typeof rawStreamData === 'string' ? JSON.parse(rawStreamData) : rawStreamData;
      const qualities = parsed?.data || {};
      for (const q of ['origin', 'uhd', 'hd', 'sd', 'ld']) {
        const main = qualities[q]?.main;
        if (!main) continue;
        if (!hlsUrl && main.hls) hlsUrl = main.hls;
        if (!flvUrl && main.flv) flvUrl = main.flv;
      }
      if (!hlsUrl || !flvUrl) {
        for (const val of Object.values(qualities)) {
          if (!hlsUrl && val?.main?.hls) hlsUrl = val.main.hls;
          if (!flvUrl && val?.main?.flv) flvUrl = val.main.flv;
        }
      }
    } catch {}
  }

  return { hlsUrl, flvUrl };
}

async function fetchLiveFromTikTok(username) {
  const headers = buildTikTokHeaders();

  // 1. Coba endpoint API web resmi TikTok Live
  try {
    const apiUrl = `https://www.tiktok.com/api-live/user/room/?aid=1988&uniqueId=${encodeURIComponent(
      username
    )}&sourceType=54`;
    const r = await fetch(apiUrl, { headers });
    if (r.ok) {
      const text = await r.text();
      if (text.trim().startsWith('{')) {
        const json = JSON.parse(text);
        const liveRoom = json?.data?.liveRoom;
        if (liveRoom) {
          const status = Number(liveRoom.status);
          const { hlsUrl, flvUrl } = extractStreamsFromPullData(liveRoom);
          if (status === 2 && (hlsUrl || flvUrl)) {
            return { ok: true, title: liveRoom.title || '', hlsUrl, flvUrl };
          }
          if (status && status !== 2) {
            return { ok: false, error: `@${username} sedang tidak live (status ${status})` };
          }
        }
      }
    }
  } catch {}

  // 2. Fallback: ambil dari halaman @username/live (SIGI_STATE)
  const pageUrl = `https://www.tiktok.com/@${encodeURIComponent(username)}/live`;
  const pageRes = await fetch(pageUrl, { headers });
  if (!pageRes.ok) {
    return { ok: false, error: `TikTok merespons HTTP ${pageRes.status}` };
  }
  const html = await pageRes.text();
  const sigiMatch = html.match(/<script[^>]*id="SIGI_STATE"[^>]*>([\s\S]*?)<\/script>/i);
  if (!sigiMatch) {
    return {
      ok: false,
      error: 'Data live tidak terbaca dari halaman TikTok (kemungkinan diblokir region/captcha)'
    };
  }

  let sigi;
  try {
    sigi = JSON.parse(sigiMatch[1]);
  } catch {
    return { ok: false, error: 'Format SIGI_STATE tidak valid' };
  }

  const liveRoom = sigi?.LiveRoom?.liveRoomUserInfo?.liveRoom;
  if (!liveRoom || Number(liveRoom.status) !== 2) {
    return { ok: false, error: `@${username} sedang tidak live` };
  }

  const { hlsUrl, flvUrl } = extractStreamsFromPullData(liveRoom);
  if (!hlsUrl && !flvUrl) {
    return { ok: false, error: 'URL stream live tidak ditemukan' };
  }

  return { ok: true, title: liveRoom.title || '', hlsUrl, flvUrl };
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    idc: process.env.TIKTOK_TARGET_IDC || 'alisg',
    hasSession: Boolean(process.env.TIKTOK_SESSION_ID)
  });
});

app.get('/api/live', async (req, res) => {
  const username = String(req.query.username || '').trim().replace(/^@+/, '');
  if (!username) {
    return res.status(400).json({ ok: false, error: 'Username wajib diisi' });
  }

  try {
    const result = await fetchLiveFromTikTok(username);
    if (!result.ok) {
      return res.status(404).json(result);
    }
    return res.json({
      ok: true,
      username,
      title: result.title,
      hlsUrl: result.hlsUrl,
      flvUrl: result.flvUrl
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
        'User-Agent': DEFAULT_UA,
        Referer: 'https://www.tiktok.com/'
      }
    });

    if (!upstream.ok || !upstream.body) {
      return res.status(upstream.status || 502).send('Gagal memuat stream dari CDN');
    }

    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (contentType.includes('mpegurl') || targetUrl.split('?')[0].endsWith('.m3u8')) {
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
