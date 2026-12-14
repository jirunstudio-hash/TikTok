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
const APP_UA =
  'com.zhiliaoapp.musically/2023501030 (Linux; U; Android 13; id_ID; Pixel 7; Build/TQ3A.230805.001; Cronet/TTNetVersion:b4d74d15 2024-05-10 QuicVersion:0144d358 2024-03-27)';

const ALLOWED_HOST_SUFFIXES = [
  'tiktokcdn.com',
  'tiktokcdn-us.com',
  'tiktokcdn-eu.com',
  'tiktokcdn-id.com',
  'tiktokcdn-in.com',
  'tiktokcdn-live.com',
  'tiktokv.com',
  'byteoversea.com',
  'bytefcdn-oversea.com',
  'bytefcdn.com',
  'ibytedtos.com',
  'akamaized.net',
  'ttwstatic.com',
  'volces.com',
  'pstatp.com',
  'snssdk.com',
  'amemv.com',
  'footprint.net',
  'lldns.net',
  'edgesuite.net',
  'fastly.net',
  'cloudfront.net'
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

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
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

function isHevcBranch(branch) {
  try {
    const raw = branch?.sdk_params;
    if (!raw) return false;
    const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const vc = String(p?.VCodec || p?.vcodec || p?.codec || '').toLowerCase();
    return vc.includes('265') || vc.includes('hevc') || vc.includes('bytevc');
  } catch {
    return false;
  }
}

function extractStreamsFromPullData(liveRoom) {
  const hlsList = [];
  const flvList = [];
  const pushUnique = (arr, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url.trim()) && !arr.includes(url.trim())) {
      arr.push(url.trim());
    }
  };

  // 1. Parse live_core_sdk_data / streamData first so we can prioritize H.264 over HEVC/ByteVC1
  const streamDataCandidates = [
    liveRoom?.streamData?.pull_data?.stream_data,
    liveRoom?.stream_url?.live_core_sdk_data?.pull_data?.stream_data,
    liveRoom?.live_core_sdk_data?.pull_data?.stream_data,
    liveRoom?.stream_url?.pull_data?.stream_data
  ].filter(Boolean);

  const h264Hls = [];
  const h264Flv = [];
  const otherHls = [];
  const otherFlv = [];

  for (const rawStreamData of streamDataCandidates) {
    try {
      const parsed = typeof rawStreamData === 'string' ? JSON.parse(rawStreamData) : rawStreamData;
      const qualities = parsed?.data || {};
      const orderedKeys = ['hd', 'sd', 'origin', 'uhd', 'ld', 'md', 'ao', ...Object.keys(qualities)];
      const seenKeys = new Set();
      for (const q of orderedKeys) {
        if (seenKeys.has(q)) continue;
        seenKeys.add(q);
        const entry = qualities[q];
        if (!entry) continue;
        for (const branch of [entry.main, entry.backup]) {
          if (!branch) continue;
          const hevc = isHevcBranch(branch);
          if (branch.hls) pushUnique(hevc ? otherHls : h264Hls, branch.hls);
          if (branch.flv) pushUnique(hevc ? otherFlv : h264Flv, branch.flv);
        }
      }
    } catch {}
  }

  h264Hls.forEach((u) => pushUnique(hlsList, u));
  h264Flv.forEach((u) => pushUnique(flvList, u));

  // 2. Standard hls_pull_url / flv_pull_url maps
  pushUnique(hlsList, liveRoom?.stream_url?.hls_pull_url || liveRoom?.hls_pull_url || '');
  const hlsMap = liveRoom?.stream_url?.hls_pull_url_map || liveRoom?.hls_pull_url_map;
  if (hlsMap && typeof hlsMap === 'object') {
    for (const k of ['HD1', 'SD2', 'SD1', 'FULL_HD1', 'LD1', 'ORIGION', 'ORIGIN', ...Object.keys(hlsMap)]) {
      pushUnique(hlsList, hlsMap[k]);
    }
  }

  const flvMap = liveRoom?.stream_url?.flv_pull_url || liveRoom?.flv_pull_url;
  if (flvMap && typeof flvMap === 'object') {
    for (const k of ['HD1', 'SD2', 'SD1', 'FULL_HD1', 'LD1', 'ORIGION', 'ORIGIN', 'UHD', ...Object.keys(flvMap)]) {
      pushUnique(flvList, flvMap[k]);
    }
  }

  otherHls.forEach((u) => pushUnique(hlsList, u));
  otherFlv.forEach((u) => pushUnique(flvList, u));

  return {
    hlsUrl: hlsList[0] || '',
    flvUrl: flvList[0] || '',
    hlsUrls: hlsList.slice(0, 4),
    flvUrls: flvList.slice(0, 4)
  };
}

function extractHostMeta(room, fallbackUser) {
  const owner = room?.owner || fallbackUser || {};
  const avatarList =
    owner?.avatar_thumb?.url_list ||
    owner?.avatar_medium?.url_list ||
    owner?.avatar_large?.url_list ||
    [];
  return {
    roomId: String(room?.roomId || room?.id_str || room?.id || ''),
    hostUserId: String(owner?.id_str || owner?.id || owner?.uid || owner?.sec_uid || ''),
    hostName: owner?.nickname || fallbackUser?.nickname || '',
    hostAvatar:
      owner?.avatarThumb ||
      owner?.avatarMedium ||
      owner?.avatarLarger ||
      avatarList[0] ||
      '',
    viewerCount:
      Number(
        room?.user_count ??
          room?.userCount ??
          room?.liveRoomStats?.userCount ??
          room?.stats?.userCount ??
          0
      ) || 0,
    likeCount:
      Number(
        room?.like_count ??
          room?.likeCount ??
          room?.stats?.likeCount ??
          room?.liveRoomStats?.likeCount ??
          0
      ) || 0
  };
}

function extractStreamsFromHtmlRegex(html) {
  if (!html) return { hlsUrl: '', flvUrl: '' };
  let hlsUrl = '';
  let flvUrl = '';

  const hlsMatch =
    html.match(/"hls_pull_url"\s*:\s*"([^"]+)"/) ||
    html.match(/"hls"\s*:\s*"(https?:[^"]+\.m3u8[^"]*)"/) ||
    html.match(/\\"hls\\"\s*:\s*\\"(https?:[^"\\]+\.m3u8[^"\\]*)\\"/);
  if (hlsMatch) hlsUrl = unescapeJsonUrl(hlsMatch[1]);

  const flvMatch =
    html.match(/"FULL_HD1"\s*:\s*"([^"]+)"/) ||
    html.match(/"HD1"\s*:\s*"([^"]+)"/) ||
    html.match(/"SD1"\s*:\s*"([^"]+)"/) ||
    html.match(/"flv"\s*:\s*"(https?:[^"]+\.flv[^"]*)"/) ||
    html.match(/\\"flv\\"\s*:\s*\\"(https?:[^"\\]+\.flv[^"\\]*)\\"/);
  if (flvMatch) flvUrl = unescapeJsonUrl(flvMatch[1]);

  return { hlsUrl, flvUrl };
}

async function fetchFromEulerStream(roomId, username = '') {
  const apiKey = (process.env.EULER_API_KEY || '').trim();
  if (!apiKey) return null;

  const endpoints = [];
  if (roomId) {
    endpoints.push(`https://api.eulerstream.com/webcast/rooms/${encodeURIComponent(roomId)}/room_info`);
  }
  if (username) {
    endpoints.push(`https://api.eulerstream.com/webcast/room_info?uniqueId=${encodeURIComponent(username)}`);
    endpoints.push(`https://api.eulerstream.com/webcast/room_video?uniqueId=${encodeURIComponent(username)}`);
  }

  for (const url of endpoints) {
    try {
      const r = await fetchWithTimeout(
        url,
        { headers: { Accept: 'application/json', 'x-api-key': apiKey } },
        7500
      );
      if (!r.ok) continue;
      const json = await r.json();
      const room = json?.data?.room || json?.data || json?.room || json?.response || json;
      const roomStatus = room?.status !== undefined ? Number(room.status) : null;
      if (roomStatus !== null && roomStatus !== 2 && roomStatus !== 0) {
        return { ok: false, offline: true, reason: 'Siaran LIVE telah berakhir (offline).' };
      }
      let { hlsUrl, flvUrl } = extractStreamsFromPullData(room);
      if (!hlsUrl && !flvUrl && json) {
        const directHls = json?.hls_url || json?.hlsUrl || json?.data?.hls_url || json?.data?.hlsUrl || '';
        const directFlv = json?.flv_url || json?.flvUrl || json?.data?.flv_url || json?.data?.flvUrl || '';
        hlsUrl = directHls;
        flvUrl = directFlv;
      }
      if (hlsUrl || flvUrl) {
        return {
          ok: true,
          title: room?.title || '',
          hlsUrl,
          flvUrl,
          ...extractHostMeta(room)
        };
      }
    } catch {}
  }
  return null;
}

async function fetchRoomInfoById(roomId, baseMeta = {}) {
  if (!roomId) return { ok: false, reason: 'no roomId' };

  if (process.env.EULER_API_KEY) {
    const eulerRes = await fetchFromEulerStream(roomId, baseMeta?.username || '');
    if (eulerRes && eulerRes.ok) {
      return {
        ...eulerRes,
        hostName: eulerRes.hostName || baseMeta.hostName || '',
        hostAvatar: eulerRes.hostAvatar || baseMeta.hostAvatar || '',
        viewerCount: eulerRes.viewerCount || baseMeta.viewerCount || 0,
        likeCount: eulerRes.likeCount || baseMeta.likeCount || 0
      };
    }
    if (eulerRes && eulerRes.offline) {
      return { ok: false, offline: true, reason: eulerRes.reason };
    }
  }

  const attempts = [
    {
      url: `https://m.tiktok.com/api/live/detail/?aid=1988&roomID=${roomId}`,
      ua: MOBILE_UA,
      cookie: true
    },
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
      const r = await fetchWithTimeout(
        item.url,
        { headers: buildTikTokHeaders(item.cookie, item.ua) },
        7000
      );
      const text = await r.text();
      if (!r.ok || !text.trim().startsWith('{')) {
        debugNotes.push(`${new URL(item.url).hostname}:HTTP${r.status}`);
        continue;
      }
      const json = JSON.parse(text);
      const rawData = json?.data || json?.LiveRoomInfo;
      const room = rawData?.room || rawData?.liveRoom || rawData;
      if (room && typeof room === 'object') {
        if (room.status !== undefined && Number(room.status) !== 2) {
          return {
            ok: false,
            offline: true,
            reason: 'Siaran LIVE telah berakhir (status offline).'
          };
        }
        const { hlsUrl, flvUrl } = extractStreamsFromPullData(room);
        if ((Number(room.status) === 2 || hlsUrl || flvUrl) && (hlsUrl || flvUrl)) {
          const meta = extractHostMeta(room);
          return {
            ok: true,
            title: room.title || '',
            hlsUrl,
            flvUrl,
            hostName: meta.hostName || baseMeta.hostName || '',
            hostAvatar: meta.hostAvatar || baseMeta.hostAvatar || '',
            viewerCount: meta.viewerCount || baseMeta.viewerCount || 0,
            likeCount: meta.likeCount || baseMeta.likeCount || 0
          };
        }
      }
      debugNotes.push(`${new URL(item.url).hostname}:code=${json?.status_code ?? '?'}`);
    } catch (e) {
      debugNotes.push(`${new URL(item.url).hostname}:err=${e.message}`);
    }
  }

  return {
    ok: false,
    transient: true,
    reason: `TikTok memblokir IP server Vercel (${debugNotes.slice(0, 2).join(', ')})`
  };
}

async function fetchLiveFromTikTok(username) {
  const headers = buildTikTokHeaders(true, DESKTOP_UA);
  let foundRoomId = '';
  let baseMeta = { hostName: '', hostAvatar: '', viewerCount: 0, likeCount: 0 };
  let explicitOffline = false;

  try {
    const apiUrl = `https://www.tiktok.com/api-live/user/room/?aid=1988&uniqueId=${encodeURIComponent(
      username
    )}&sourceType=54`;
    const r = await fetchWithTimeout(apiUrl, { headers }, 7000);
    if (r.ok) {
      const text = await r.text();
      if (text.trim().startsWith('{')) {
        const json = JSON.parse(text);
        foundRoomId = json?.data?.user?.roomId || foundRoomId;
        const liveRoom = json?.data?.liveRoom;
        if (json?.data?.user) {
          baseMeta = extractHostMeta(liveRoom, json.data.user);
        }
        if (liveRoom) {
          const { hlsUrl, flvUrl } = extractStreamsFromPullData(liveRoom);
          if (Number(liveRoom.status) === 2 && (hlsUrl || flvUrl)) {
            return { ok: true, title: liveRoom.title || '', hlsUrl, flvUrl, ...baseMeta };
          }
          if (liveRoom.status !== undefined && Number(liveRoom.status) !== 2) {
            explicitOffline = true;
          }
        } else if (json?.data?.user && !json.data.user.roomId) {
          explicitOffline = true;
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
      const pageRes = await fetchWithTimeout(
        pageUrl,
        { headers: buildTikTokHeaders(withCookie, ua) },
        7500
      );
      if (!pageRes.ok) continue;
      const html = await pageRes.text();

      const sigiMatch = html.match(/<script[^>]*id="SIGI_STATE"[^>]*>([\s\S]*?)<\/script>/i);
      if (sigiMatch) {
        try {
          const sigi = JSON.parse(sigiMatch[1]);
          const userInfo = sigi?.LiveRoom?.liveRoomUserInfo;
          const liveRoom = userInfo?.liveRoom;
          foundRoomId = liveRoom?.roomId || userInfo?.user?.roomId || foundRoomId;
          baseMeta = extractHostMeta(liveRoom, userInfo?.user);
          if (liveRoom && Number(liveRoom.status) === 2) {
            const { hlsUrl, flvUrl } = extractStreamsFromPullData(liveRoom);
            if (hlsUrl || flvUrl) {
              return { ok: true, title: liveRoom.title || '', hlsUrl, flvUrl, ...baseMeta };
            }
          } else if (liveRoom && liveRoom.status !== undefined && Number(liveRoom.status) !== 2) {
            explicitOffline = true;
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
          const userObj =
            liveDetail?.userInfo?.user || scope['webapp.user-detail']?.userInfo?.user;
          foundRoomId = liveRoom?.roomId || liveDetail?.roomId || userObj?.roomId || foundRoomId;
          baseMeta = extractHostMeta(liveRoom, userObj);

          if (liveRoom) {
            const { hlsUrl, flvUrl } = extractStreamsFromPullData(liveRoom);
            if ((Number(liveRoom.status) === 2 || !liveRoom.status) && (hlsUrl || flvUrl)) {
              return { ok: true, title: liveRoom.title || '', hlsUrl, flvUrl, ...baseMeta };
            }
            if (liveRoom.status !== undefined && Number(liveRoom.status) !== 2) {
              explicitOffline = true;
            }
          }
        } catch {}
      }

      const regexStreams = extractStreamsFromHtmlRegex(html);
      if (regexStreams.hlsUrl || regexStreams.flvUrl) {
        return { ok: true, title: '', ...regexStreams, ...baseMeta };
      }

      if (!foundRoomId) {
        const ridMatch =
          html.match(/"roomId"\s*:\s*"(\d{10,25})"/) ||
          html.match(/room_id=(\d{10,25})/);
        if (ridMatch) foundRoomId = ridMatch[1];
      }
    } catch {}
  }

  if (!foundRoomId && !explicitOffline) {
    try {
      const profRes = await fetchWithTimeout(
        `https://www.tiktok.com/@${encodeURIComponent(username)}`,
        { headers },
        7000
      );
      if (profRes.ok) {
        const profHtml = await profRes.text();
        const ridMatch = profHtml.match(/"roomId"\s*:\s*"(\d{10,25})"/);
        if (ridMatch) foundRoomId = ridMatch[1];
      }
    } catch {}
  }

  if (foundRoomId) {
    baseMeta.username = username;
    const byId = await fetchRoomInfoById(foundRoomId, baseMeta);
    if (byId.ok) return byId;
    if (byId.offline) {
      return {
        ok: false,
        isLive: false,
        offline: true,
        error: `@${username} sedang offline atau siaran LIVE telah berakhir.`
      };
    }
    return {
      ok: false,
      transient: true,
      error: `Room ditemukan (ID: ${foundRoomId}): ${byId.reason}`
    };
  }

  if (process.env.EULER_API_KEY) {
    const eulerByUser = await fetchFromEulerStream('', username);
    if (eulerByUser && eulerByUser.ok) return eulerByUser;
    if (eulerByUser && eulerByUser.offline) {
      return {
        ok: false,
        isLive: false,
        offline: true,
        error: `@${username} sedang offline atau siaran LIVE telah berakhir.`
      };
    }
  }

  if (explicitOffline) {
    return {
      ok: false,
      isLive: false,
      offline: true,
      error: `@${username} sedang tidak live (OFF) saat ini.`
    };
  }

  return {
    ok: false,
    transient: true,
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
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  const username = String(req.query.username || '').trim().replace(/^@+/, '');
  if (!username) {
    return res.status(400).json({ ok: false, error: 'Username wajib diisi' });
  }

  try {
    const result = await fetchLiveFromTikTok(username);
    if (!result.ok) {
      if (result.offline) {
        return res.status(404).json({
          ok: false,
          isLive: false,
          offline: true,
          error: result.error
        });
      }
      return res.status(503).json({
        ok: false,
        transient: true,
        error: result.error
      });
    }
    return res.json({
      ok: true,
      isLive: true,
      offline: false,
      username,
      roomId: result.roomId || '',
      hostUserId: result.hostUserId || '',
      title: result.title || '',
      hostName: result.hostName || username,
      hostAvatar: result.hostAvatar || '',
      viewerCount: result.viewerCount || 0,
      likeCount: result.likeCount || 0,
      hasEulerKey: Boolean(process.env.EULER_API_KEY),
      hlsUrl: (result.hlsUrl || '').replace(/^http:\/\//i, 'https://'),
      flvUrl: (result.flvUrl || '').replace(/^http:\/\//i, 'https://'),
      hlsUrls: (result.hlsUrls || (result.hlsUrl ? [result.hlsUrl] : [])).map((u) => u.replace(/^http:\/\//i, 'https://')),
      flvUrls: (result.flvUrls || (result.flvUrl ? [result.flvUrl] : [])).map((u) => u.replace(/^http:\/\//i, 'https://'))
    });
  } catch (err) {
    return res.status(503).json({
      ok: false,
      transient: true,
      error: err?.message || 'Gagal mengambil info live TikTok'
    });
  }
});

// Membuat JWT sementara untuk koneksi WebSocket komentar/join asli dari browser
app.get('/api/ws-token', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  const apiKey = (process.env.EULER_API_KEY || '').trim();
  const username = String(req.query.username || '').trim().replace(/^@+/, '');
  if (!apiKey) {
    return res.status(400).json({ ok: false, error: 'EULER_API_KEY belum diatur' });
  }
  if (!username) {
    return res.status(400).json({ ok: false, error: 'Username wajib diisi' });
  }

  try {
    let accountId = (process.env.EULER_ACCOUNT_ID || '').trim();
    const selfErrors = [];

    if (!accountId) {
      const selfUrls = [
        'https://api.eulerstream.com/accounts/self',
        'https://api.eulerstream.com/accounts/me'
      ];
      for (const sUrl of selfUrls) {
        try {
          const selfRes = await fetchWithTimeout(
            sUrl,
            {
              headers: {
                Accept: 'application/json',
                'x-api-key': apiKey
              }
            },
            7000
          );
          const selfText = await selfRes.text();
          if (!selfRes.ok) {
            selfErrors.push(`${sUrl} -> HTTP ${selfRes.status}: ${selfText.slice(0, 160)}`);
            continue;
          }
          const selfJson = JSON.parse(selfText);
          accountId = String(
            selfJson?.account?.id ||
            selfJson?.account_id ||
            selfJson?.accountId ||
            selfJson?.data?.account?.id ||
            selfJson?.data?.account_id ||
            selfJson?.data?.id ||
            selfJson?.user?.id ||
            selfJson?.id ||
            ''
          ).trim();
          if (accountId) break;
          selfErrors.push(`${sUrl} -> keys=${Object.keys(selfJson || {}).join(',')}: ${selfText.slice(0, 160)}`);
        } catch (e) {
          selfErrors.push(`${sUrl} -> err=${e?.message || 'fetch error'}`);
        }
      }
    }

    if (!accountId) {
      return res.status(502).json({
        ok: false,
        error: `Gagal membaca ID akun EulerStream: ${selfErrors.join(' | ')}`
      });
    }

    const jwtPayloads = [
      {
        expireAfter: 300,
        websockets: {
          allowedCreators: [username],
          maxWebSockets: 2
        }
      },
      {
        metadata: { version: 'v2', expireAfter: 300 },
        api: { enabled: false },
        websockets: {
          enabled: true,
          allowedCreators: [username],
          maxWebSockets: 2
        }
      },
      {
        expireAfter: 300,
        limits: { minute: 10, hour: 100, day: 1000 }
      },
      {
        expireAfter: 300
      }
    ];

    const jwtEndpoints = [
      `https://api.eulerstream.com/accounts/${accountId}/jwt/create`,
      `https://api.eulerstream.com/accounts/${accountId}/jwts/create`,
      `https://api.eulerstream.com/authentication/jwt/create`,
      `https://api.eulerstream.com/authentication/jwt`,
      `https://api.eulerstream.com/accounts/${accountId}/authentication/create_jwt`,
      `https://api.eulerstream.com/accounts/${accountId}/tokens/create`,
      `https://api.eulerstream.com/accounts/${accountId}/api_keys/jwt/create`
    ];

    const jwtErrors = [];
    for (const url of jwtEndpoints) {
      let skipRemainingPayloads = false;
      for (const payload of jwtPayloads) {
        if (skipRemainingPayloads) break;
        try {
          const jr = await fetchWithTimeout(
            url,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json',
                'x-api-key': apiKey
              },
              body: JSON.stringify(payload)
            },
            7000
          );
          const jText = await jr.text();
          if (!jr.ok) {
            jwtErrors.push(`${new URL(url).pathname} -> HTTP ${jr.status}: ${jText.slice(0, 140)}`);
            if (jr.status === 404) skipRemainingPayloads = true;
            continue;
          }
          const jData = JSON.parse(jText);
          const jwtKey = jData?.token || jData?.jwtKey || jData?.jwt || jData?.data?.token || jData?.data?.jwt || jData?.response?.token;
          if (jwtKey) {
            const wsUrl = `wss://ws.eulerstream.com?uniqueId=${encodeURIComponent(username)}&jwtKey=${encodeURIComponent(jwtKey)}&schemaVersion=v1&features.rawMessages=false&features.bundleEvents=true&features.normalizeUniqueId=true`;
            return res.json({ ok: true, jwtKey, wsUrl });
          }
          jwtErrors.push(`${new URL(url).pathname} -> no token in: ${jText.slice(0, 120)}`);
        } catch (e) {
          jwtErrors.push(`${new URL(url).pathname} -> err=${e?.message || 'fetch error'}`);
        }
      }
    }

    return res.status(502).json({ ok: false, error: `Endpoint JWT EulerStream gagal: ${jwtErrors.join(' | ')}` });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Gagal membuat token WS' });
  }
});

let cachedGiftCatalog = null;
let cachedGiftCatalogAt = 0;

app.get('/api/gifts', async (_req, res) => {
  const now = Date.now();
  if (cachedGiftCatalog && now - cachedGiftCatalogAt < 6 * 60 * 60 * 1000) {
    return res.json({ ok: true, gifts: cachedGiftCatalog, cached: true });
  }

  const apiKey = (process.env.EULER_API_KEY || '').trim();
  const headers = { Accept: 'application/json' };
  if (apiKey) headers['x-api-key'] = apiKey;

  const collected = [];
  const urls = [
    'https://api.eulerstream.com/webcast/gifts?region=ID&webcast_language=id',
    'https://api.eulerstream.com/webcast/gifts/catalog?pageSize=100&pageNumber=1',
    'https://api.eulerstream.com/webcast/gifts/catalog?pageSize=100&pageNumber=2'
  ];

  for (const url of urls) {
    try {
      const r = await fetchWithTimeout(url, { headers }, 7000);
      if (!r.ok) continue;
      const j = await r.json();
      const rawList =
        j?.gifts ||
        j?.data?.gifts ||
        j?.response?.gifts ||
        (Array.isArray(j?.data) ? j.data : []);
      if (Array.isArray(rawList)) {
        for (const item of rawList) {
          let g = item;
          if (typeof g?.raw === 'string') {
            try { g = { ...g, ...JSON.parse(g.raw) }; } catch {}
          }
          const id = String(g?.id || g?.gift_id || g?.giftId || '').trim();
          const name = String(g?.name || g?.giftName || '').trim();
          const icon =
            g?.image?.url_list?.[0] ||
            g?.image?.urlList?.[0] ||
            g?.icon?.url_list?.[0] ||
            g?.icon?.urlList?.[0] ||
            g?.giftPictureUrl ||
            g?.icon_url ||
            '';
          const coins = Number(g?.diamond_count ?? g?.diamondCount ?? g?.coins ?? 0) || 0;
          if ((id || name) && icon) {
            collected.push({ id, name, icon, coins });
          }
        }
      }
    } catch {}
  }

  if (collected.length > 0) {
    const dedupMap = new Map();
    for (const g of collected) {
      const key = g.id || g.name.toLowerCase();
      if (!dedupMap.has(key)) dedupMap.set(key, g);
    }
    cachedGiftCatalog = Array.from(dedupMap.values());
    cachedGiftCatalogAt = now;
    return res.json({ ok: true, gifts: cachedGiftCatalog, cached: false });
  }

  return res.json({ ok: true, gifts: cachedGiftCatalog || [], cached: false });
});

app.get('/api/stream', async (req, res) => {
  const targetUrl = String(req.query.url || '');
  if (!isAllowedStreamHost(targetUrl)) {
    return res.status(400).send('URL stream tidak valid');
  }

  const upstreamAbort = new AbortController();
  const connectTimer = setTimeout(() => upstreamAbort.abort(), 12000);
  req.on('close', () => {
    clearTimeout(connectTimer);
    upstreamAbort.abort();
  });

  try {
    const upstreamHeaders = {
      'User-Agent': DESKTOP_UA,
      Referer: 'https://www.tiktok.com/'
    };
    if (req.headers.range) {
      upstreamHeaders.Range = req.headers.range;
    }

    const upstream = await fetch(targetUrl, {
      headers: upstreamHeaders,
      signal: upstreamAbort.signal
    });
    clearTimeout(connectTimer);

    if (!upstream.ok || !upstream.body) {
      return res.status(upstream.status || 502).send('Gagal memuat stream dari CDN');
    }

    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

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
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);

    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => {
      if (!res.writableEnded) res.end();
    });
    req.on('close', () => {
      try { nodeStream.destroy(); } catch {}
    });
    return nodeStream.pipe(res);
  } catch (err) {
    clearTimeout(connectTimer);
    if (req.aborted || res.writableEnded) return;
    return res.status(502).send(err?.message || 'Stream proxy error');
  }
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`TikTok Live Proxy berjalan di port ${PORT}`);
  });
}

module.exports = app;
