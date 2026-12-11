const express = require('express');
const cors = require('cors');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ origin: '*' }));

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const APP_UA = 'com.zhiliaoapp.musically/2023501030 (Linux; U; Android 13; id_ID; Pixel 7; Build/TQ3A.230805.001; Cronet/TTNetVersion:b4d74d15 2024-05-10 QuicVersion:0144d358 2024-03-27)';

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

function buildTikTokHeaders(withCookie = true, ua = DESKTOP_UA) {
  const headers = {
    'User-Agent': ua,
    Accept: 'application/json, text/html, */*',
    'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
    Referer: 'https://www.tiktok.com/'
  };

  if (withCookie) {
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
  }
  return headers;
}

function unescapeJsonUrl(raw) {
  if (!raw) return '';
  return raw
    .replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/');
}

function extractStreamsFromPullData(liveRoom) {
  let hlsUrl = liveRoom?.stream_url?.hls_pull_url || liveRoom?.hls_pull_url || '';
  let flvUrl = '';

  const flvMap = liveRoom?.stream_url?.flv_pull_url || liveRoom?.flv_pull_url;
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

function extractStreamsFromHtmlRegex(html) {
  if (!html) return { hlsUrl: '', flvUrl: '' };
  let hlsUrl = '';
  let flvUrl = '';

  const hlsMatch =
    html.match(/"hls_pull_url"\s*:\s*"([^"]+)"/) ||
    html.match(/"hls"\s*:\s*"(https?:[^"]+\.m3u8[^"]*)"/);
  if (hlsMatch) hlsUrl = unescapeJsonUrl(hlsMatch[1]);

  const flvMatch =
    html.match(/"FULL_HD1"\s*:\s*"([^"]+)"/) ||
    html.match(/"HD1"\s*:\s*"([^"]+)"/) ||
    html.match(/"flv"\s*:\s*"(https?:[^"]+\.flv[^"]*)"/);
  if (flvMatch) flvUrl = unescapeJsonUrl(flvMatch[1]);

  return { hlsUrl, flvUrl };
}

async function fetchFromEulerStream(roomId) {
  const apiKey = (process.env.EULER_API_KEY || '').trim();
  const headers = { Accept: 'application/json' };
  if (apiKey) headers['x-api-key'] = apiKey;

  try {
    const r = await fetch(`https://api.eulerstream.com/webcast/rooms/${roomId}/room_info`, {
      headers
    });
    if (!r.ok) return null;
    const json = await r.json();
    const room = json?.data?.room || json?.data || json?.room || json;
    const { hlsUrl, flvUrl } = extractStreamsFromPullData(room);
    if (hlsUrl || flvUrl) {
      return { ok: true, title: room?.title || '', hlsUrl, flvUrl };
    }
  } catch {}
  return null;
}

async function fetchRoomInfoById(roomId) {
  if (!roomId) return { ok: false, reason: 'no roomId' };

  // Coba EulerStream terlebih dahulu jika ada EULER_API_KEY (anti-blokir WAF Vercel)
  if (process.env.EULER_API_KEY) {
    const eulerRes = await fetchFromEulerStream(roomId);
    if (eulerRes) return eulerRes;
  }

  const attempts = [
    {
      url: `https://webcast.tiktok.com/webcast/room/info/?aid=1988&room_id=${roomId}`,
      ua: APP_UA,
      cookie: false
    },
    {
      url: `https://webcast16-normal-c-alisg.tiktokv.com/webcast/room/info/?aid=1988&room_id=${roomId}`,
      ua: APP_UA,
      cookie: true
    },
    {
      url: `https://webcast.tiktok.com/webcast/room/info/?aid=1988&app_name=tiktok_web&device_platform=web_pc&room_id=${roomId}`,
      ua: MOBILE_UA,
      cookie: false
    },
    {
      url: `https://webcast.tiktok.com/webcast/room/info/?aid=1988&room_id=${roomId}`,
      ua: DESKTOP_UA,
      cookie: true
    }
  ];

  const debugNotes = [];

  for (const item of attempts) {
    try {
      const r = await fetch(item.url, { headers: buildTikTokHeaders(item.cookie, item.ua) });
      const text = await r.text();
      if (!r.ok || !text.trim().startsWith('{')) {
        debugNotes.push(`${new URL(item.url).hostname}:HTTP${r.status}`);
        continue;
      }
      const json = JSON.parse(text);
      const rawData = json?.data;
      const room = rawData?.room || rawData;
      if (room && typeof room === 'object') {
        const { hlsUrl, flvUrl } = extractStreamsFromPullData(room);
        if ((Number(room.status) === 2 || hlsUrl || flvUrl) && (hlsUrl || flvUrl)) {
          return { ok: true, title: room.title || '', hlsUrl, flvUrl };
        }
      }
      debugNotes.push(`${new URL(item.url).hostname}:code=${json?.status_code ?? '?'}`);
    } catch (e) {
      debugNotes.push(`${new URL(item.url).hostname}:err=${e.message}`);
    }
  }

  return {
    ok: false,
    reason: `TikTok memblokir IP server Vercel (${debugNotes.slice(0, 2).join(', ')}). Tambahkan EULER_API_KEY gratis dari eulerstream.com di Environment Variables Vercel.`
  };
}

async function fetchLiveFromTikTok(username) {
  const headers = buildTikTokHeaders(true, DESKTOP_UA);
  let foundRoomId = '';

  try {
    const apiUrl = `https://www.tiktok.com/api-live/user/room/?aid=1988&uniqueId=${encodeURIComponent(
      username
    )}&sourceType=54`;
    const r = await fetch(apiUrl, { headers });
    if (r.ok) {
      const text = await r.text();
      if (text.trim().startsWith('{')) {
        const json = JSON.parse(text);
        foundRoomId = json?.data?.user?.roomId || foundRoomId;
        const liveRoom = json?.data?.liveRoom;
        if (liveRoom) {
          const { hlsUrl, flvUrl } = extractStreamsFromPullData(liveRoom);
          if (Number(liveRoom.status) === 2 && (hlsUrl || flvUrl)) {
            return { ok: true, title: liveRoom.title || '', hlsUrl, flvUrl };
          }
        }
      }
    }
  } catch {}

  for (const [withCookie, ua] of [
    [false, MOBILE_UA],
    [true, DESKTOP_UA],
    [false, DESKTOP_UA]
  ]) {
    try {
      const pageUrl = `https://www.tiktok.com/@${encodeURIComponent(username)}/live`;
      const pageRes = await fetch(pageUrl, { headers: buildTikTokHeaders(withCookie, ua) });
      if (!pageRes.ok) continue;
      const html = await pageRes.text();

      const regexStreams = extractStreamsFromHtmlRegex(html);
      if (regexStreams.hlsUrl || regexStreams.flvUrl) {
        return { ok: true, title: '', ...regexStreams };
      }

      const sigiMatch = html.match(/<script[^>]*id="SIGI_STATE"[^>]*>([\s\S]*?)<\/script>/i);
      if (sigiMatch) {
        try {
          const sigi = JSON.parse(sigiMatch[1]);
          const liveRoom = sigi?.LiveRoom?.liveRoomUserInfo?.liveRoom;
          foundRoomId =
            liveRoom?.roomId || sigi?.LiveRoom?.liveRoomUserInfo?.user?.roomId || foundRoomId;
          if (liveRoom && Number(liveRoom.status) === 2) {
            const { hlsUrl, flvUrl } = extractStreamsFromPullData(liveRoom);
            if (hlsUrl || flvUrl) {
              return { ok: true, title: liveRoom.title || '', hlsUrl, flvUrl };
            }
          }
        } catch {}
      }

      const uniMatch = html.match(
        /<script[^>]*id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/i
      );
      if (uniMatch) {
        try {
          const uni = JSON.parse(uniMatch[1]);
          const scope = uni?.__DEFAULT_SCOPE__ || {};
          const liveDetail = scope['webapp.live-detail'] || {};
          const liveRoom = liveDetail?.liveRoom || liveDetail?.roomInfo;
          foundRoomId =
            liveRoom?.roomId ||
            liveDetail?.roomId ||
            scope['webapp.user-detail']?.userInfo?.user?.roomId ||
            foundRoomId;

          if (liveRoom) {
            const { hlsUrl, flvUrl } = extractStreamsFromPullData(liveRoom);
            if ((Number(liveRoom.status) === 2 || !liveRoom.status) && (hlsUrl || flvUrl)) {
              return { ok: true, title: liveRoom.title || '', hlsUrl, flvUrl };
            }
          }
        } catch {}
      }

      if (!foundRoomId) {
        const ridMatch =
          html.match(/"roomId"\s*:\s*"(\d{10,25})"/) ||
          html.match(/room_id=(\d{10,25})/);
        if (ridMatch) foundRoomId = ridMatch[1];
      }
    } catch {}
  }

  if (!foundRoomId) {
    try {
      const profRes = await fetch(`https://www.tiktok.com/@${encodeURIComponent(username)}`, {
        headers
      });
      if (profRes.ok) {
        const profHtml = await profRes.text();
        const ridMatch = profHtml.match(/"roomId"\s*:\s*"(\d{10,25})"/);
        if (ridMatch) foundRoomId = ridMatch[1];
      }
    } catch {}
  }

  if (foundRoomId) {
    const byId = await fetchRoomInfoById(foundRoomId);
    if (byId.ok) return byId;
    return {
      ok: false,
      error: `Room ditemukan (ID: ${foundRoomId}): ${byId.reason}`
    };
  }

  return {
    ok: false,
    error: `@${username} tidak terdeteksi live oleh server Vercel`
  };
}

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    idc: process.env.TIKTOK_TARGET_IDC || 'alisg',
    hasSession: Boolean(process.env.TIKTOK_SESSION_ID),
    hasEulerKey: Boolean(process.env.EULER_API_KEY)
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
        'User-Agent': DESKTOP_UA,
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
