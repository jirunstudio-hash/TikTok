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
  'tiktokcdn-in.com',
  'tiktokv.com',
  'tiktok.com',
  'ttlivecdn.com',
  'ttwstatic.com',
  'byteoversea.com',
  'bytefcdn.com',
  'bytefcdn-oversea.com',
  'bytefcdn-ttpeu.com',
  'bytefcdn-ttpus.com',
  'byteimg.com',
  'ibytedtos.com',
  'muscdn.com',
  'pstatp.com',
  'snssdk.com',
  'amemv.com',
  'volces.com',
  'akamaized.net'
];

function isAllowedStreamHost(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_HOST_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`)
    );
  } catch {
    return false;
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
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
  return String(raw)
    .replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/');
}

function normalizeStreamUrl(url) {
  if (!url || typeof url !== 'string') return '';
  return url.trim().replace(/^http:\/\//i, 'https://');
}

function extractUsernameFromText(text) {
  if (!text || typeof text !== 'string') return '';
  const urlMatch = text.match(/tiktok\.com\/@([a-zA-Z0-9._-]+)/i);
  if (urlMatch) return urlMatch[1];
  const uniqueMatch =
    text.match(/"uniqueId"\s*:\s*"([a-zA-Z0-9._-]+)"/) ||
    text.match(/"unique_id"\s*:\s*"([a-zA-Z0-9._-]+)"/);
  return uniqueMatch ? uniqueMatch[1] : '';
}

async function resolveTikTokInput(rawUsername, rawUrl) {
  let username = String(rawUsername || '')
    .trim()
    .replace(/^@+/, '');
  let targetUrl = String(rawUrl || '').trim();

  if (!targetUrl && /^https?:\/\//i.test(username)) {
    targetUrl = username;
    username = '';
  }

  if (targetUrl) {
    const directUser = extractUsernameFromText(targetUrl);
    if (directUser) {
      return { username: directUser, roomId: '', originalUrl: targetUrl };
    }

    // Resolve shortlink (vt.tiktok.com / vm.tiktok.com / share link)
    try {
      const r = await fetchWithTimeout(
        targetUrl,
        {
          method: 'GET',
          redirect: 'follow',
          headers: buildTikTokHeaders(false, MOBILE_UA)
        },
        7500
      );
      const finalUser = extractUsernameFromText(r.url || '');
      if (finalUser) {
        return { username: finalUser, roomId: '', originalUrl: r.url };
      }
      const html = await r.text();
      const htmlUser = extractUsernameFromText(html);
      const ridMatch =
        html.match(/"roomId"\s*:\s*"(\d{10,25})"/) ||
        html.match(/room_id=(\d{10,25})/);
      if (htmlUser || ridMatch) {
        return {
          username: htmlUser || '',
          roomId: ridMatch ? ridMatch[1] : '',
          originalUrl: r.url || targetUrl
        };
      }
    } catch {}
  }

  // Bersihkan bila masih ada sisa path seperti "user/live"
  if (username && !/^https?:\/\//i.test(username)) {
    username = username.split(/[/?#&\s]/)[0].replace(/[^a-zA-Z0-9._-]/g, '');
  }

  return { username, roomId: '', originalUrl: targetUrl };
}

function detectCodecFromSdkParams(sdkParams) {
  if (!sdkParams) return '';
  try {
    const parsed = typeof sdkParams === 'string' ? JSON.parse(sdkParams) : sdkParams;
    return String(parsed?.VCodec || parsed?.vcodec || parsed?.codec || '').toLowerCase();
  } catch {
    const lower = String(sdkParams).toLowerCase();
    if (lower.includes('bytevc1') || lower.includes('hevc') || lower.includes('h265')) return 'hevc';
    if (lower.includes('h264') || lower.includes('avc')) return 'h264';
    return '';
  }
}

function dedupeUrls(list) {
  const out = [];
  const seen = new Set();
  for (const u of list) {
    const norm = normalizeStreamUrl(u);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function extractStreamsFromPullData(liveRoom) {
  const directHls = liveRoom?.stream_url?.hls_pull_url || liveRoom?.hls_pull_url || '';
  const flvMap = liveRoom?.stream_url?.flv_pull_url || liveRoom?.flv_pull_url;
  const hlsMap = liveRoom?.stream_url?.hls_pull_url_map || liveRoom?.hls_pull_url_map;

  const h264Hls = [];
  const otherHls = [];
  const h264Flv = [];
  const otherFlv = [];

  const rawStreamData = liveRoom?.streamData?.pull_data?.stream_data;
  if (rawStreamData) {
    try {
      const parsed = typeof rawStreamData === 'string' ? JSON.parse(rawStreamData) : rawStreamData;
      const qualities = parsed?.data || {};
      const order = ['origin', 'uhd', 'hd', 'sd', 'ld'];
      const keys = [...order.filter((k) => qualities[k]), ...Object.keys(qualities).filter((k) => !order.includes(k))];

      for (const q of keys) {
        const main = qualities[q]?.main;
        if (!main) continue;
        const codec = detectCodecFromSdkParams(main.sdk_params);
        const isHevc = codec.includes('bytevc1') || codec.includes('hevc') || codec.includes('265');

        if (main.hls) {
          if (isHevc) otherHls.push(main.hls);
          else h264Hls.push(main.hls);
        }
        if (main.flv) {
          if (isHevc) otherFlv.push(main.flv);
          else h264Flv.push(main.flv);
        }
      }
    } catch {}
  }

  if (hlsMap && typeof hlsMap === 'object') {
    for (const q of ['HD1', 'SD2', 'SD1', 'FULL_HD1', 'ORIGION']) {
      if (hlsMap[q]) h264Hls.push(hlsMap[q]);
    }
    for (const val of Object.values(hlsMap)) {
      if (typeof val === 'string' && val) otherHls.push(val);
    }
  }
  if (directHls) {
    h264Hls.push(directHls);
  }

  if (flvMap && typeof flvMap === 'object') {
    // HD1 / SD2 / SD1 hampir selalu H.264 sehingga aman untuk MSE browser; FULL_HD1 / ORIGION masuk fallback
    for (const q of ['HD1', 'SD2', 'SD1', 'FULL_HD1', 'ORIGION']) {
      if (flvMap[q]) {
        if (q === 'FULL_HD1' || q === 'ORIGION') otherFlv.push(flvMap[q]);
        else h264Flv.push(flvMap[q]);
      }
    }
    for (const val of Object.values(flvMap)) {
      if (typeof val === 'string' && val) otherFlv.push(val);
    }
  }

  const hlsUrls = dedupeUrls([...h264Hls, ...otherHls]);
  const flvUrls = dedupeUrls([...h264Flv, ...otherFlv]);

  const hlsUrl = hlsUrls[0] || '';
  const flvUrl = flvUrls[0] || '';
  const hlsFallbackUrl = hlsUrls[1] || '';
  const flvFallbackUrl = flvUrls[1] || '';

  const isAudioOnly = Boolean(
    liveRoom?.live_type_audio ||
      liveRoom?.is_audio_live ||
      Number(liveRoom?.live_type) === 2 ||
      Number(liveRoom?.stream_url?.stream_app_id) === 2
  );

  return {
    hlsUrl,
    flvUrl,
    hlsFallbackUrl,
    flvFallbackUrl,
    hlsUrls,
    flvUrls,
    isAudioOnly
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
  if (!html) return { hlsUrl: '', flvUrl: '', hlsFallbackUrl: '', flvFallbackUrl: '', hlsUrls: [], flvUrls: [], isAudioOnly: false };
  const hlsCandidates = [];
  const flvCandidates = [];

  const hlsMatches = html.match(/"(?:hls_pull_url|hls)"\s*:\s*"(https?:[^"]+)"/g) || [];
  for (const m of hlsMatches) {
    const val = m.match(/:\s*"([^"]+)"/)?.[1];
    if (val) hlsCandidates.push(unescapeJsonUrl(val));
  }

  for (const key of ['HD1', 'SD2', 'SD1', 'FULL_HD1', 'flv']) {
    const re = new RegExp(`"${key}"\\s*:\\s*"(https?:[^"]+)"`, 'g');
    const matches = html.match(re) || [];
    for (const m of matches) {
      const val = m.match(/:\s*"([^"]+)"/)?.[1];
      if (val) flvCandidates.push(unescapeJsonUrl(val));
    }
  }

  const hlsUrls = dedupeUrls(hlsCandidates);
  const flvUrls = dedupeUrls(flvCandidates);

  return {
    hlsUrl: hlsUrls[0] || '',
    flvUrl: flvUrls[0] || '',
    hlsFallbackUrl: hlsUrls[1] || '',
    flvFallbackUrl: flvUrls[1] || '',
    hlsUrls,
    flvUrls,
    isAudioOnly: false
  };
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
      let extracted = extractStreamsFromPullData(room);
      if (!extracted.hlsUrl && !extracted.flvUrl && json) {
        const directHls = normalizeStreamUrl(
          json?.hls_url || json?.hlsUrl || json?.data?.hls_url || json?.data?.hlsUrl || ''
        );
        const directFlv = normalizeStreamUrl(
          json?.flv_url || json?.flvUrl || json?.data?.flv_url || json?.data?.flvUrl || ''
        );
        extracted = {
          ...extracted,
          hlsUrl: directHls,
          flvUrl: directFlv,
          hlsUrls: directHls ? [directHls] : [],
          flvUrls: directFlv ? [directFlv] : []
        };
      }
      if (extracted.hlsUrl || extracted.flvUrl) {
        return {
          ok: true,
          title: room?.title || '',
          ...extracted,
          ...extractHostMeta(room)
        };
      }
      if (room && Number(room.status) === 4) {
        return {
          ok: false,
          isLive: false,
          offline: true,
          error: `@${username || 'Host'} sedang offline`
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
    if (eulerRes) {
      if (!eulerRes.ok && eulerRes.offline) return eulerRes;
      return {
        ...eulerRes,
        hostName: eulerRes.hostName || baseMeta.hostName || '',
        hostAvatar: eulerRes.hostAvatar || baseMeta.hostAvatar || '',
        viewerCount: eulerRes.viewerCount || baseMeta.viewerCount || 0,
        likeCount: eulerRes.likeCount || baseMeta.likeCount || 0
      };
    }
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
      const r = await fetchWithTimeout(
        item.url,
        { headers: buildTikTokHeaders(item.cookie, item.ua) },
        6500
      );
      const text = await r.text();
      if (!r.ok || !text.trim().startsWith('{')) {
        debugNotes.push(`${new URL(item.url).hostname}:HTTP${r.status}`);
        continue;
      }
      const json = JSON.parse(text);
      const rawData = json?.data;
      const room = rawData?.room || rawData;
      if (room && typeof room === 'object') {
        if (Number(room.status) === 4) {
          return {
            ok: false,
            isLive: false,
            offline: true,
            reason: 'Siaran LIVE telah berakhir'
          };
        }
        const extracted = extractStreamsFromPullData(room);
        if ((Number(room.status) === 2 || extracted.hlsUrl || extracted.flvUrl) && (extracted.hlsUrl || extracted.flvUrl)) {
          const meta = extractHostMeta(room);
          return {
            ok: true,
            title: room.title || '',
            ...extracted,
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
    blocked: true,
    reason: `TikTok memblokir IP server Vercel (${debugNotes.slice(0, 2).join(', ')})`
  };
}

async function fetchLiveFromTikTok(username, initialRoomId = '') {
  const headers = buildTikTokHeaders(true, DESKTOP_UA);
  let foundRoomId = initialRoomId || '';
  let baseMeta = { hostName: '', hostAvatar: '', viewerCount: 0, likeCount: 0 };
  let confirmedOffline = false;

  if (username) {
    try {
      const apiUrl = `https://www.tiktok.com/api-live/user/room/?aid=1988&uniqueId=${encodeURIComponent(
        username
      )}&sourceType=54`;
      const r = await fetchWithTimeout(apiUrl, { headers }, 6500);
      if (r.ok) {
        const text = await r.text();
        if (text.trim().startsWith('{')) {
          const json = JSON.parse(text);
          const userObj = json?.data?.user;
          const liveRoom = json?.data?.liveRoom;
          foundRoomId = userObj?.roomId || liveRoom?.roomId || foundRoomId;
          if (userObj) {
            baseMeta = extractHostMeta(liveRoom, userObj);
          }
          if (liveRoom) {
            const extracted = extractStreamsFromPullData(liveRoom);
            if (Number(liveRoom.status) === 2 && (extracted.hlsUrl || extracted.flvUrl)) {
              return { ok: true, isLive: true, title: liveRoom.title || '', ...extracted, ...baseMeta };
            }
            if (Number(liveRoom.status) === 4) {
              confirmedOffline = true;
            }
          } else if (userObj && !userObj.roomId) {
            confirmedOffline = true;
          }
        }
      }
    } catch {}
  }

  if (username && !confirmedOffline) {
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
          6500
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
              const extracted = extractStreamsFromPullData(liveRoom);
              if (extracted.hlsUrl || extracted.flvUrl) {
                return { ok: true, isLive: true, title: liveRoom.title || '', ...extracted, ...baseMeta };
              }
            } else if ((liveRoom && Number(liveRoom.status) === 4) || (userInfo?.user && !foundRoomId)) {
              confirmedOffline = true;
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
              const extracted = extractStreamsFromPullData(liveRoom);
              if ((Number(liveRoom.status) === 2 || !liveRoom.status) && (extracted.hlsUrl || extracted.flvUrl)) {
                return { ok: true, isLive: true, title: liveRoom.title || '', ...extracted, ...baseMeta };
              }
              if (Number(liveRoom.status) === 4) {
                confirmedOffline = true;
              }
            } else if (userObj && !foundRoomId) {
              confirmedOffline = true;
            }
          } catch {}
        }

        const regexStreams = extractStreamsFromHtmlRegex(html);
        if (regexStreams.hlsUrl || regexStreams.flvUrl) {
          return { ok: true, isLive: true, title: '', ...regexStreams, ...baseMeta };
        }

        if (!foundRoomId) {
          const ridMatch =
            html.match(/"roomId"\s*:\s*"(\d{10,25})"/) ||
            html.match(/room_id=(\d{10,25})/);
          if (ridMatch) foundRoomId = ridMatch[1];
        }
      } catch {}
    }
  }

  if (!foundRoomId && username && !confirmedOffline) {
    try {
      const profRes = await fetchWithTimeout(
        `https://www.tiktok.com/@${encodeURIComponent(username)}`,
        { headers },
        6000
      );
      if (profRes.ok) {
        const profHtml = await profRes.text();
        const ridMatch = profHtml.match(/"roomId"\s*:\s*"(\d{10,25})"/);
        if (ridMatch) foundRoomId = ridMatch[1];
      }
    } catch {}
  }

  if (foundRoomId && !confirmedOffline) {
    baseMeta.username = username;
    const byId = await fetchRoomInfoById(foundRoomId, baseMeta);
    if (byId.ok) return { ...byId, isLive: true };
    if (byId.offline) {
      return {
        ok: false,
        isLive: false,
        offline: true,
        error: `@${username || 'Host'} sedang offline`
      };
    }
    return {
      ok: false,
      blocked: Boolean(byId.blocked),
      error: `Room ditemukan (ID: ${foundRoomId}): ${byId.reason}`
    };
  }

  if (process.env.EULER_API_KEY && username) {
    const eulerByUser = await fetchFromEulerStream('', username);
    if (eulerByUser) {
      if (eulerByUser.ok) return { ...eulerByUser, isLive: true };
      if (eulerByUser.offline) return eulerByUser;
    }
  }

  if (confirmedOffline) {
    return {
      ok: false,
      isLive: false,
      offline: true,
      error: `@${username} sedang tidak live (OFF)`
    };
  }

  return {
    ok: false,
    blocked: true,
    error: `TikTok memblokir akses server untuk @${username || 'host'} atau room terbatas`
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
  const rawUsername = String(req.query.username || '').trim();
  const rawUrl = String(req.query.url || '').trim();

  if (!rawUsername && !rawUrl) {
    return res.status(400).json({ ok: false, error: 'Username atau URL live wajib diisi' });
  }

  try {
    const resolved = await resolveTikTokInput(rawUsername, rawUrl);
    const username = resolved.username;
    const roomId = resolved.roomId;

    if (!username && !roomId) {
      return res.status(400).json({
        ok: false,
        error: 'Username atau link live TikTok tidak dapat dikenali'
      });
    }

    const result = await fetchLiveFromTikTok(username, roomId);
    if (!result.ok) {
      const status = result.offline ? 404 : result.blocked ? 503 : 404;
      return res.status(status).json(result);
    }

    return res.json({
      ok: true,
      isLive: true,
      username: username || result.username || '',
      roomId: result.roomId || roomId || '',
      hostUserId: result.hostUserId || '',
      title: result.title || '',
      hostName: result.hostName || username || 'Host',
      hostAvatar: result.hostAvatar || '',
      viewerCount: result.viewerCount || 0,
      likeCount: result.likeCount || 0,
      isAudioOnly: Boolean(result.isAudioOnly),
      hasEulerKey: Boolean(process.env.EULER_API_KEY),
      hlsUrl: normalizeStreamUrl(result.hlsUrl),
      flvUrl: normalizeStreamUrl(result.flvUrl),
      hlsFallbackUrl: normalizeStreamUrl(result.hlsFallbackUrl),
      flvFallbackUrl: normalizeStreamUrl(result.flvFallbackUrl),
      hlsUrls: result.hlsUrls || [],
      flvUrls: result.flvUrls || []
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err?.message || 'Gagal mengambil info live TikTok'
    });
  }
});

// Membuat JWT sementara untuk koneksi WebSocket komentar/join asli dari browser
app.get('/api/ws-token', async (req, res) => {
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
          const jwtKey =
            jData?.token ||
            jData?.jwtKey ||
            jData?.jwt ||
            jData?.data?.token ||
            jData?.data?.jwt ||
            jData?.response?.token;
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

    return res.status(502).json({
      ok: false,
      error: `Endpoint JWT EulerStream gagal: ${jwtErrors.join(' | ')}`
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Gagal membuat token WS' });
  }
});

// Fallback SSE ringan untuk statistik & status live saat WebSocket EulerStream tidak tersedia
app.get('/api/events', async (req, res) => {
  const username = String(req.query.username || '').trim().replace(/^@+/, '');
  if (!username) {
    return res.status(400).json({ ok: false, error: 'Username wajib diisi' });
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let closed = false;
  const sendSse = (eventName, dataObj) => {
    if (closed) return;
    try {
      res.write(`event: ${eventName}\n`);
      res.write(`data: ${JSON.stringify(dataObj)}\n\n`);
    } catch {}
  };

  const pollOnce = async () => {
    if (closed) return;
    try {
      const info = await fetchLiveFromTikTok(username);
      if (info && info.ok) {
        if (info.viewerCount > 0) {
          sendSse('roomUser', { viewerCount: info.viewerCount });
        }
        if (info.likeCount > 0) {
          sendSse('like', { totalLikeCount: info.likeCount });
        }
      } else if (info && info.offline) {
        sendSse('control', { action: 3 });
      }
    } catch {}
  };

  await pollOnce();
  const pollTimer = setInterval(pollOnce, 6000);
  const keepAliveTimer = setInterval(() => {
    if (!closed) {
      try { res.write(': ping\n\n'); } catch {}
    }
  }, 15000);
  // Tutup rapi sebelum batas serverless timeout agar EventSource reconnect otomatis tanpa error
  const maxLifeTimer = setTimeout(() => {
    cleanup();
    try { res.end(); } catch {}
  }, 45000);

  function cleanup() {
    if (closed) return;
    closed = true;
    clearInterval(pollTimer);
    clearInterval(keepAliveTimer);
    clearTimeout(maxLifeTimer);
  }

  req.on('close', cleanup);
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

function rewriteM3u8Playlist(playlist, baseUrl) {
  const base = new URL(baseUrl);
  return playlist
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // Rewrite URI="..." pada tag seperti #EXT-X-MEDIA, #EXT-X-MAP, #EXT-X-KEY
        return line.replace(/URI="([^"]+)"/gi, (_m, relUri) => {
          try {
            const absUrl = new URL(relUri, base).toString();
            return `URI="/api/stream?url=${encodeURIComponent(absUrl)}"`;
          } catch {
            return _m;
          }
        });
      }
      try {
        const absUrl = new URL(trimmed, base).toString();
        return `/api/stream?url=${encodeURIComponent(absUrl)}`;
      } catch {
        return line;
      }
    })
    .join('\n');
}

app.options('/api/stream', (_req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
  return res.status(204).end();
});

app.get('/api/stream', async (req, res) => {
  const targetUrl = String(req.query.url || '');
  if (!isAllowedStreamHost(targetUrl)) {
    return res.status(400).send('URL stream tidak valid');
  }

  try {
    const reqHeaders = {
      'User-Agent': DESKTOP_UA,
      Referer: 'https://www.tiktok.com/'
    };
    if (req.headers.range) {
      reqHeaders.Range = req.headers.range;
    }

    const upstream = await fetch(targetUrl, { headers: reqHeaders });

    if (!upstream.ok || !upstream.body) {
      return res.status(upstream.status || 502).send('Gagal memuat stream dari CDN');
    }

    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

    if (
      contentType.toLowerCase().includes('mpegurl') ||
      targetUrl.split('?')[0].toLowerCase().endsWith('.m3u8')
    ) {
      const playlist = await upstream.text();
      const rewritten = rewriteM3u8Playlist(playlist, targetUrl);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      return res.send(rewritten);
    }

    if (upstream.status === 206) {
      res.status(206);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
    }
    const contentLength = upstream.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);

    res.setHeader('Content-Type', contentType);
    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => res.end());
    req.on('close', () => {
      try { nodeStream.destroy(); } catch {}
    });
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
