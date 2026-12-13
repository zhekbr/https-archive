// ============================================================
// BBN PostPulse Publisher — scripts/postpulse.mjs
// Refreshes OAuth2 token, imports Supabase img_post PNG, and
// schedules posts across Instagram, X, TikTok, Facebook & Threads.
// ============================================================

const FALLBACK_ACCOUNTS = [
  { id: 1757, type: 'INSTAGRAM' },
  { id: 1756, type: 'X_TWITTER' },
  { id: 1758, type: 'TIK_TOK' },
  { id: 1759, type: 'FACEBOOK', chatId: '1226176870572281' },
  { id: 1760, type: 'THREADS' },
];

const SUPPORTED_PLATFORMS = new Set(['INSTAGRAM', 'X_TWITTER', 'TIK_TOK', 'FACEBOOK', 'THREADS']);
const DEFAULT_FB_CHAT_ID = process.env.POSTPULSE_FACEBOOK_PAGE_ID || '1226176870572281';

const PLATFORM_RATE_LIMITS = {
  TIK_TOK: {
    serviceKey: 'tiktok_rate_limit',
    max24h: parseInt(process.env.TIKTOK_MAX_POSTS_24H || '12', 10),
    priorityScore: parseInt(process.env.TIKTOK_PRIORITY_SCORE || '10', 10),
    fallbackMinutes: parseInt(process.env.TIKTOK_FALLBACK_MINUTES || '75', 10), // 1h15
  },
  INSTAGRAM: {
    serviceKey: 'instagram_rate_limit',
    max24h: parseInt(process.env.INSTAGRAM_MAX_POSTS_24H || '24', 10), // Safe under Meta Content Publishing API 25/50 rolling cap
    priorityScore: parseInt(process.env.INSTAGRAM_PRIORITY_SCORE || '9', 10),
    fallbackMinutes: parseInt(process.env.INSTAGRAM_FALLBACK_MINUTES || '45', 10),
  },
  X_TWITTER: {
    serviceKey: 'x_rate_limit',
    max24h: parseInt(process.env.X_MAX_POSTS_24H || '16', 10), // Safe under X Free API 17/24h cap
    priorityScore: parseInt(process.env.X_PRIORITY_SCORE || '9', 10),
    fallbackMinutes: parseInt(process.env.X_FALLBACK_MINUTES || '60', 10),
  },
};

const BBN_API_URL = (process.env.BBN_API_URL || 'https://bbnews.cc').replace(/\/+$/, '');
const BBN_ADMIN_SECRET = (process.env.BBN_ADMIN_SECRET || '').trim();

async function loadPlatformTimestamps({ serviceKey, supabaseUrl, serviceRoleKey }) {
  if (!serviceKey) return [];
  try {
    let raw = '';
    if (BBN_ADMIN_SECRET) {
      const res = await fetch(`${BBN_API_URL}/api/admin/tokens/${encodeURIComponent(serviceKey)}`, {
        signal: AbortSignal.timeout(10000),
        headers: { 'Authorization': `Bearer ${BBN_ADMIN_SECRET}` },
      });
      if (!res.ok) return [];
      const row = await res.json();
      raw = row?.access_token || '';
    } else if (supabaseUrl && serviceRoleKey) {
      const cleanUrl = supabaseUrl.replace(/\/+$/, '');
      const res = await fetch(`${cleanUrl}/rest/v1/system_tokens?service=eq.${encodeURIComponent(serviceKey)}&select=access_token`, {
        signal: AbortSignal.timeout(10000),
        headers: {
          'apikey': serviceRoleKey,
          'Authorization': `Bearer ${serviceRoleKey}`,
        },
      });
      if (!res.ok) return [];
      const rows = await res.json();
      raw = rows?.[0]?.access_token || '';
    }
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    return Array.isArray(parsed)
      ? parsed.map(Number).filter((ts) => Number.isFinite(ts) && ts >= cutoff).sort((a, b) => a - b)
      : [];
  } catch {
    return [];
  }
}

async function savePlatformTimestamps({ serviceKey, label, supabaseUrl, serviceRoleKey, timestamps }) {
  if (!serviceKey) return;
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const pruned = timestamps.filter((ts) => ts >= cutoff).slice(-60);
    if (BBN_ADMIN_SECRET) {
      await fetch(`${BBN_API_URL}/api/admin/tokens/${encodeURIComponent(serviceKey)}`, {
        method: 'PUT',
        signal: AbortSignal.timeout(10000),
        headers: {
          'Authorization': `Bearer ${BBN_ADMIN_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ access_token: JSON.stringify(pruned) }),
      });
      return;
    }
    if (!supabaseUrl || !serviceRoleKey) return;
    const cleanUrl = supabaseUrl.replace(/\/+$/, '');
    await fetch(`${cleanUrl}/rest/v1/system_tokens?on_conflict=service`, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: {
        'apikey': serviceRoleKey,
        'Authorization': `Bearer ${serviceRoleKey}`,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify({
        service: serviceKey,
        access_token: JSON.stringify(pruned),
        updated_at: new Date().toISOString(),
      }),
    });
  } catch (err) {
    console.warn(`[PostPulse:${label}] Could not persist rate-limit state: ${err.message}`);
  }
}

function evaluatePlatformEligibility({ platform, score, timestamps }) {
  const cfg = PLATFORM_RATE_LIMITS[platform];
  if (!cfg) return { allowed: true, reason: 'no cap' };
  const count24h = timestamps.length;
  if (count24h >= cfg.max24h) {
    return { allowed: false, reason: `24h cap reached (${count24h}/${cfg.max24h})` };
  }
  if (score >= cfg.priorityScore) {
    return { allowed: true, reason: `priority score=${score}/10 (${count24h}/${cfg.max24h} in 24h)` };
  }
  const lastTs = timestamps.length > 0 ? timestamps[timestamps.length - 1] : 0;
  const minsSinceLast = lastTs ? Math.floor((Date.now() - lastTs) / 60000) : Infinity;
  if (minsSinceLast >= cfg.fallbackMinutes) {
    return {
      allowed: true,
      reason: `spacing ok (${lastTs ? `${minsSinceLast}m` : 'first post'} >= ${cfg.fallbackMinutes}m; ${count24h}/${cfg.max24h} in 24h)`,
    };
  }
  const remaining = cfg.fallbackMinutes - minsSinceLast;
  return {
    allowed: false,
    reason: `score=${score} < ${cfg.priorityScore}; last post ${minsSinceLast}m ago (next slot in ${remaining}m; ${count24h}/${cfg.max24h} in 24h)`,
  };
}

function normalizePlatformType(raw) {
  const up = String(raw || '').toUpperCase().replace(/[^A-Z0-9_]/g, '');
  if (up === 'TIKTOK' || up === 'TIK_TOK') return 'TIK_TOK';
  if (up === 'X' || up === 'TWITTER' || up === 'X_TWITTER') return 'X_TWITTER';
  if (up.startsWith('FACEBOOK') || up === 'FB') return 'FACEBOOK';
  if (up.startsWith('INSTAGRAM') || up === 'IG') return 'INSTAGRAM';
  if (up.startsWith('THREADS')) return 'THREADS';
  return up;
}

export async function getConnectedAccounts(accessToken) {
  try {
    const res = await fetch('https://api.post-pulse.com/v1/accounts', {
      signal: AbortSignal.timeout(15000),
      headers: { 'Authorization': `Bearer ${accessToken}` },
    });
    if (!res.ok) return FALLBACK_ACCOUNTS;
    const data = await res.json();
    const list = Array.isArray(data) ? data : (data?.accounts || data?.data || data?.items || []);
    if (!Array.isArray(list) || list.length === 0) return FALLBACK_ACCOUNTS;

    console.log(
      `🔍 [PostPulse] Raw accounts (${list.length}): ${list
        .map((a) => `${a.platform || a.type || a.socialMediaPlatform || '?'}#${a.id}(${a.username || a.name || ''})`)
        .join(', ')}`
    );

    const mapped = [];
    for (const acc of list) {
      const type = normalizePlatformType(acc.platform || acc.type || acc.socialMediaPlatform);
      if (!SUPPORTED_PLATFORMS.has(type)) continue;
      const id = Number(acc.id);
      if (!id) continue;
      const entry = { id, type };
      if (type === 'FACEBOOK') {
        entry.chatId = String(acc.pageId || acc.chatId || acc.externalId || DEFAULT_FB_CHAT_ID);
      }
      mapped.push(entry);
    }
    if (mapped.length > 0) {
      console.log(`🔗 [PostPulse] Active accounts discovered: ${mapped.map((a) => `${a.type}#${a.id}`).join(', ')}`);
      return mapped;
    }
  } catch (err) {
    console.warn(`[PostPulse] Could not list connected accounts, using defaults: ${err.message}`);
  }
  return FALLBACK_ACCOUNTS;
}

export async function getPostPulseAccessToken({
  clientId,
  clientSecret,
  refreshToken,
  supabaseUrl,
  serviceRoleKey,
}) {
  // 1. Try loading latest rotated token from Cloudflare D1 `system_tokens` (or legacy Supabase)
  let activeRefreshToken = refreshToken;
  if (BBN_ADMIN_SECRET) {
    try {
      const getRes = await fetch(`${BBN_API_URL}/api/admin/tokens/postpulse`, {
        signal: AbortSignal.timeout(10000),
        headers: { 'Authorization': `Bearer ${BBN_ADMIN_SECRET}` },
      });
      if (getRes.ok) {
        const saved = await getRes.json();
        if (saved?.access_token && saved?.expires_at) {
          const expiresMs = new Date(saved.expires_at).getTime();
          if (expiresMs > Date.now() + 5 * 60 * 1000) {
            return saved.access_token;
          }
        }
        if (saved?.refresh_token) {
          activeRefreshToken = saved.refresh_token;
        }
      }
    } catch (err) {
      console.warn(`[PostPulse] Could not read D1 system_tokens: ${err.message}`);
    }
  } else if (supabaseUrl && serviceRoleKey) {
    try {
      const cleanUrl = supabaseUrl.replace(/\/+$/, '');
      const getRes = await fetch(`${cleanUrl}/rest/v1/system_tokens?service=eq.postpulse&select=*`, {
        signal: AbortSignal.timeout(10000),
        headers: {
          'apikey': serviceRoleKey,
          'Authorization': `Bearer ${serviceRoleKey}`,
        },
      });
      if (getRes.ok) {
        const rows = await getRes.json();
        const saved = rows?.[0];
        if (saved?.access_token && saved?.expires_at) {
          const expiresMs = new Date(saved.expires_at).getTime();
          if (expiresMs > Date.now() + 5 * 60 * 1000) {
            return saved.access_token;
          }
        }
        if (saved?.refresh_token) {
          activeRefreshToken = saved.refresh_token;
        }
      }
    } catch (err) {
      console.warn(`[PostPulse] Could not read system_tokens: ${err.message}`);
    }
  }

  // 2. Refresh OAuth2 access token (if stored D1 token fails, automatically retry with env secret refreshToken!)
  const tryRefresh = async (tokenToUse) => {
    const r = await fetch('https://auth.post-pulse.com/oauth/token', {
      method: 'POST',
      signal: AbortSignal.timeout(15000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: tokenToUse,
      }),
    });
    const d = await r.json().catch(() => ({}));
    return { ok: r.ok && Boolean(d?.access_token), status: r.status, data: d, usedToken: tokenToUse };
  };

  let attempt = await tryRefresh(activeRefreshToken);
  if (!attempt.ok && refreshToken && activeRefreshToken !== refreshToken) {
    console.warn(`↩️ [PostPulse] Stored refresh token rejected (HTTP ${attempt.status}); retrying with GitHub Secret refresh_token...`);
    attempt = await tryRefresh(refreshToken);
  }
  if (!attempt.ok) {
    throw new Error(`PostPulse OAuth refresh failed (HTTP ${attempt.status}): ${JSON.stringify(attempt.data).slice(0, 200)}`);
  }
  const data = attempt.data;
  activeRefreshToken = attempt.usedToken;

  // 3. Persist the new access_token + rotated refresh_token back to Cloudflare D1 `system_tokens` (or legacy Supabase)
  const expiresInSec = Number(data.expires_in) || 82800;
  const expiresAt = new Date(Date.now() + expiresInSec * 1000).toISOString();
  const nextRefresh = data.refresh_token || activeRefreshToken;

  if (BBN_ADMIN_SECRET) {
    try {
      const putRes = await fetch(`${BBN_API_URL}/api/admin/tokens/postpulse`, {
        method: 'PUT',
        signal: AbortSignal.timeout(10000),
        headers: {
          'Authorization': `Bearer ${BBN_ADMIN_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          access_token: data.access_token,
          refresh_token: nextRefresh,
          expires_at: expiresAt,
        }),
      });
      if (!putRes.ok) {
        console.warn(`[PostPulse] Could not save rotated token to D1 (HTTP ${putRes.status})`);
      }
    } catch (err) {
      console.warn(`[PostPulse] Failed saving rotated token to D1: ${err.message}`);
    }
  } else if (supabaseUrl && serviceRoleKey) {
    try {
      const cleanUrl = supabaseUrl.replace(/\/+$/, '');
      const upsertRes = await fetch(`${cleanUrl}/rest/v1/system_tokens?on_conflict=service`, {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: {
          'apikey': serviceRoleKey,
          'Authorization': `Bearer ${serviceRoleKey}`,
          'Content-Type': 'application/json',
          'Prefer': 'resolution=merge-duplicates,return=minimal',
        },
        body: JSON.stringify({
          service: 'postpulse',
          access_token: data.access_token,
          refresh_token: nextRefresh,
          expires_at: expiresAt,
          updated_at: new Date().toISOString(),
        }),
      });
      if (!upsertRes.ok) {
        const errText = await upsertRes.text();
        console.warn(`[PostPulse] Could not save rotated token to system_tokens (HTTP ${upsertRes.status}): ${errText.slice(0, 160)}`);
      }
    } catch (err) {
      console.warn(`[PostPulse] Failed saving rotated token: ${err.message}`);
    }
  }

  return data.access_token;
}

export async function importPostPulseMedia({ accessToken, imageUrl }) {
  const res = await fetch('https://api.post-pulse.com/v1/media/upload/import', {
    method: 'POST',
    signal: AbortSignal.timeout(25000),
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ url: imageUrl }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`PostPulse media import failed (HTTP ${res.status}): ${JSON.stringify(data).slice(0, 200)}`);
  }

  // Immediate path/s3Key response
  const immediatePath = data?.s3Key || data?.path || data?.key;
  if (immediatePath) return immediatePath;

  // Async import flow: { id, state: "QUEUED" } -> poll GET /v1/media/upload/import/{id} until READY
  if (!data?.id) {
    throw new Error(`PostPulse media import unexpected response: ${JSON.stringify(data).slice(0, 200)}`);
  }

  const importId = data.id;
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise((r) => setTimeout(r, 1500));
    const pollRes = await fetch(`https://api.post-pulse.com/v1/media/upload/import/${importId}`, {
      signal: AbortSignal.timeout(15000),
      headers: {
        'Authorization': `Bearer ${accessToken}`,
      },
    });
    const pollData = await pollRes.json();
    if (!pollRes.ok) {
      throw new Error(`PostPulse import poll failed (HTTP ${pollRes.status}): ${JSON.stringify(pollData).slice(0, 200)}`);
    }

    const state = String(pollData?.state || '').toUpperCase();
    const readyPath = pollData?.s3Key || pollData?.path || pollData?.key;
    if ((state === 'READY' || state === 'COMPLETED') && readyPath) {
      return readyPath;
    }
    if (state === 'FAILED' || state === 'ERROR') {
      throw new Error(`PostPulse media import ${state}: ${JSON.stringify(pollData).slice(0, 200)}`);
    }
  }

  throw new Error(`PostPulse media import #${importId} timed out waiting for READY state`);
}

function stripMarkdown(text) {
  return String(text || '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/\*(.+?)\*/g, '$1')
    .replace(/`(.+?)`/g, '$1')
    .replace(/\*\*/g, '')
    .trim();
}

const UTM_SOURCE_BY_PLATFORM = {
  X_TWITTER: 'twitter',
  THREADS: 'threads',
  FACEBOOK: 'facebook',
  INSTAGRAM: 'instagram',
  TIK_TOK: 'tiktok',
};

function buildTrackedArticleUrl(rawUrl, platformType, rawTag = '') {
  const cleanUrl = String(rawUrl || '').trim();
  if (!cleanUrl) return '';
  try {
    const parsed = new URL(cleanUrl);
    const source = UTM_SOURCE_BY_PLATFORM[platformType] || String(platformType || 'social').toLowerCase();
    const campaign = /#?bbnresearch\b/i.test(String(rawTag || '')) ? 'bbn_research' : 'breaking';
    parsed.searchParams.set('utm_source', source);
    parsed.searchParams.set('utm_medium', 'social');
    parsed.searchParams.set('utm_campaign', campaign);
    return parsed.toString();
  } catch {
    return cleanUrl;
  }
}

export async function publishToPostPulse({
  accessToken,
  headline,
  summary,
  tag,
  articleUrl = '',
  imageUrl,
  videoUrl = '',
  score = 8,
  supabaseUrl = '',
  serviceRoleKey = '',
  delayMinutes = 2,
}) {
  // Lazy-import PNG only if a channel actually needs it (saves API time when Reels + Link Cards handle all platforms)
  let imageMediaPath = '';
  let imageImported = false;
  async function ensureImageMedia() {
    if (!imageImported) {
      imageImported = true;
      if (imageUrl) {
        imageMediaPath = await importPostPulseMedia({ accessToken, imageUrl });
      }
    }
    return imageMediaPath;
  }

  let videoMediaPath = '';
  if (videoUrl) {
    try {
      videoMediaPath = await importPostPulseMedia({ accessToken, imageUrl: videoUrl });
      console.log(`🎬 [PostPulse] Imported 9:16 MP4 Reel media: ${videoMediaPath}`);
    } catch (vidErr) {
      console.warn(`⚠️ [PostPulse] Reel MP4 import failed (falling back to PNG): ${vidErr.message}`);
    }
  }

  const scheduledTime = new Date(Date.now() + delayMinutes * 60 * 1000).toISOString();
  const cleanSummary = stripMarkdown(summary || headline || '');
  const cleanTag = stripMarkdown(tag || '');
  const baseText = `${cleanSummary}\n\n${cleanTag}`.trim();

  const accounts = await getConnectedAccounts(accessToken);
  const [tiktokTimestamps, instagramTimestamps, xTimestamps] = await Promise.all([
    loadPlatformTimestamps({ serviceKey: PLATFORM_RATE_LIMITS.TIK_TOK.serviceKey, supabaseUrl, serviceRoleKey }),
    loadPlatformTimestamps({ serviceKey: PLATFORM_RATE_LIMITS.INSTAGRAM.serviceKey, supabaseUrl, serviceRoleKey }),
    loadPlatformTimestamps({ serviceKey: PLATFORM_RATE_LIMITS.X_TWITTER.serviceKey, supabaseUrl, serviceRoleKey }),
  ]);
  const platformTimestampsMap = {
    TIK_TOK: tiktokTimestamps,
    INSTAGRAM: instagramTimestamps,
    X_TWITTER: xTimestamps,
  };
  const results = [];
  const errors = [];

  // Platforms that auto-render rich clickable Link Preview Cards from a URL in text (1200x630 via Cloudflare OG Worker).
  // Facebook Graph API via PostPulse does not set the separate `link` field, so Facebook gets the 1080x1080 visual card + clickable URL in caption!
  const LINK_CARD_PLATFORMS = new Set(['THREADS', 'X_TWITTER']);

  for (const acc of accounts) {
    // Smart rolling-24h rate limiter for Instagram (24/24h), X (16/24h), and TikTok (12/24h)
    if (PLATFORM_RATE_LIMITS[acc.type]) {
      const check = evaluatePlatformEligibility({
        platform: acc.type,
        score,
        timestamps: platformTimestampsMap[acc.type] || [],
      });
      if (!check.allowed) {
        console.log(`⏭️ [PostPulse:${acc.type}] Skipped (${check.reason})`);
        continue;
      }
      console.log(`🎯 [PostPulse:${acc.type}] Allowed (${check.reason})`);
    }

    const platformSettings = { type: acc.type };
    let attachmentPath = '';
    let useLinkOnly = false;

    if (acc.type === 'INSTAGRAM') {
      if (videoMediaPath) {
        platformSettings.publicationType = 'REELS';
        attachmentPath = videoMediaPath;
      } else {
        platformSettings.publicationType = 'FEED';
        attachmentPath = await ensureImageMedia();
      }
    } else if (LINK_CARD_PLATFORMS.has(acc.type) && articleUrl) {
      // Rich clickable Link Preview Card (Bloomberg / Economist style):
      // Send clean description + article URL with NO separate image attachment so the platform renders our 1200x630 OG card!
      if (acc.type === 'FACEBOOK') {
        platformSettings.publicationType = 'FEED';
      }
      useLinkOnly = true;
      attachmentPath = '';
    } else if (acc.type === 'FACEBOOK') {
      platformSettings.publicationType = 'FEED';
      attachmentPath = await ensureImageMedia();
    } else if (acc.type === 'TIK_TOK') {
      platformSettings.title = stripMarkdown(headline || '').slice(0, 90);
      platformSettings.privacyLevel = 'PUBLIC_TO_EVERYONE';
      attachmentPath = videoMediaPath || await ensureImageMedia();
    } else {
      attachmentPath = await ensureImageMedia();
    }

    if (!useLinkOnly && !attachmentPath) continue;

    // Platform-specific content formatting with GA4 Organic Social UTMs
    const trackedUrl = buildTrackedArticleUrl(articleUrl, acc.type, cleanTag);
    let content;
    if (useLinkOnly) {
      if (acc.type === 'X_TWITTER') {
        // X counts every URL as 23 chars (t.co) within 280-char total limit -> keep strictly <= 240 chars + "\n\n" + URL (never triggers X Premium long-post error)
        const maxDesc = 240;
        const shortSummary = cleanSummary.length > maxDesc
          ? `${cleanSummary.slice(0, maxDesc - 1).trim()}…`
          : cleanSummary;
        content = `${shortSummary}\n\n${trackedUrl}`;
      } else if (acc.type === 'THREADS') {
        // Threads 500-char limit (accounts for tracked UTM URL length)
        const maxDesc = Math.max(80, 485 - trackedUrl.length);
        const shortSummary = cleanSummary.length > maxDesc
          ? `${cleanSummary.slice(0, maxDesc - 1).trim()}…`
          : cleanSummary;
        content = `${shortSummary}\n\n${trackedUrl}`;
      } else {
        // Facebook Feed link card
        content = `${cleanSummary}\n\n${trackedUrl}`;
      }
    } else if (acc.type === 'FACEBOOK' && trackedUrl) {
      content = `${cleanSummary}\n\n${trackedUrl}${cleanTag ? `\n\n${cleanTag}` : ''}`.trim();
    } else if (acc.type === 'X_TWITTER' && baseText.length > 265) {
      content = `${baseText.slice(0, 262)}...`;
    } else {
      content = baseText;
    }

    const postObj = { content };
    if (attachmentPath) {
      postObj.attachmentPaths = [attachmentPath];
    }
    if (acc.chatId) {
      postObj.chatId = acc.chatId;
    }

    const res = await fetch('https://api.post-pulse.com/v1/posts', {
      method: 'POST',
      signal: AbortSignal.timeout(25000),
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        scheduledTime,
        isDraft: false,
        publications: [
          {
            socialMediaAccountId: acc.id,
            platformSettings,
            posts: [postObj],
          },
        ],
      }),
    });

    const respText = await res.text();
    if (res.ok) {
      const label = acc.type === 'INSTAGRAM' && platformSettings.publicationType === 'REELS'
        ? 'INSTAGRAM(REELS)'
        : acc.type;
      results.push(label);

      if (PLATFORM_RATE_LIMITS[acc.type]) {
        const tsList = platformTimestampsMap[acc.type];
        tsList.push(Date.now());
        await savePlatformTimestamps({
          serviceKey: PLATFORM_RATE_LIMITS[acc.type].serviceKey,
          label: acc.type,
          supabaseUrl,
          serviceRoleKey,
          timestamps: tsList,
        });
      }
    } else {
      console.warn(`⚠️ [PostPulse:${acc.type}] HTTP ${res.status}: ${respText.slice(0, 200)}`);
      errors.push(`${acc.type}: ${respText.slice(0, 120)}`);
    }
  }

  if (results.length === 0) {
    throw new Error(`All PostPulse channels failed: ${errors.join(' | ')}`);
  }

  return {
    mediaPath: imageMediaPath,
    videoMediaPath,
    scheduledTime,
    publishedChannels: results,
    failedChannels: errors,
  };
}
