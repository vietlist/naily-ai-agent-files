const prisma = require('../../../../config/database');

const SOCIALS_CONNECT_URL = process.env.SOCIALS_API_BASE_URL || 'https://socials.vietlist.com';

const PLATFORM_PRIORITY = [
  { key: 'meta', label: 'Facebook & Instagram' },
  { key: 'google_business', label: 'Google Business' },
  { key: 'tiktok', label: 'TikTok' },
  { key: 'x', label: 'X (Twitter)' },
];

async function handle(session, message, analysis) {
  const subStep = session.state.subStep;
  const sc = await _freshConnections(session.businessId) || session.businessSnapshot.socialConnections || {};

  session.businessSnapshot.socialConnections = sc;

  const missing = PLATFORM_PRIORITY.filter(p => !sc[p.key]?.connected);
  const connected = PLATFORM_PRIORITY.filter(p => sc[p.key]?.connected);

  if (missing.length === 0) {
    return {
      responseTpl: { action: 'social_connect_done', data: { connectedCount: connected.length } },
      stateUpdates: { subStep: 'social:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      flagUpdates: { socialSet: true },
    };
  }

  if (subStep === 'social:awaiting_connect') {
    if (analysis.declined || analysis.skipped) {
      const currentPlatformKey = session.state._currentPlatform;
      const currentIdx = PLATFORM_PRIORITY.findIndex(p => p.key === currentPlatformKey);
      const remaining = missing.filter(p => {
        const idx = PLATFORM_PRIORITY.findIndex(pp => pp.key === p.key);
        return idx > currentIdx;
      });

      if (remaining.length === 0) {
        return {
          responseTpl: { action: 'social_connect_skip', data: { connectedCount: connected.length } },
          stateUpdates: { subStep: 'social:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null, _currentPlatform: null },
          flagUpdates: { socialSet: connected.length > 0 },
        };
      }

      const next = remaining[0];
      return _promptPlatform(session, next, sc, connected);
    }

    if (connected.length > (session.state._prevConnectedCount || 0)) {
      const newlyConnected = connected.map(p => p.label);
      if (missing.length === 0) {
        return {
          responseTpl: { action: 'social_connect_done', data: { connectedCount: connected.length } },
          stateUpdates: { subStep: 'social:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null, _currentPlatform: null },
          flagUpdates: { socialSet: true },
        };
      }
      const next = missing[0];
      return {
        responseTpl: { action: 'social_connect_saved', data: { connected: newlyConnected, nextPlatform: next.label } },
        ..._platformState(session, next, sc, connected),
      };
    }

    const current = PLATFORM_PRIORITY.find(p => p.key === session.state._currentPlatform) || missing[0];
    return _promptPlatform(session, current, sc, connected);
  }

  const first = missing[0];
  return {
    responseTpl: {
      action: 'social_connect_prompt',
      data: {
        platform: first.key,
        platformLabel: first.label,
        connectedPlatforms: connected.map(p => p.label),
      },
    },
    ..._platformState(session, first, sc, connected),
  };
}

function _promptPlatform(session, platform, sc, connected) {
  return {
    responseTpl: {
      action: `social_connect_${platform.key}`,
      data: {
        platform: platform.key,
        platformLabel: platform.label,
        connectedPlatforms: connected.map(p => p.label),
      },
    },
    ..._platformState(session, platform, sc, connected),
  };
}

function _platformState(session, platform, sc, connected) {
  const allPlatforms = {};
  for (const p of PLATFORM_PRIORITY) {
    allPlatforms[p.key] = sc[p.key] || { connected: false };
  }

  return {
    stateUpdates: {
      activeIntent: 'SETUP_SOCIAL',
      subStep: 'social:awaiting_connect',
      phase: 'AWAITING_RESPONSE',
      awaitingField: 'socialConnect',
      awaitingType: 'confirm',
      _currentPlatform: platform.key,
      _prevConnectedCount: connected.length,
    },
    flagUpdates: connected.length > 0 ? { socialSet: true } : undefined,
    uiPayload: {
      ui: 'social_connect',
      platform: platform.key,
      platformLabel: platform.label,
      connected: false,
      connectUrl: `${SOCIALS_CONNECT_URL}/api/auth/salon-connect`,
      businessId: session.businessId,
      allPlatforms,
    },
  };
}

async function _freshConnections(businessId) {
  if (!businessId) return null;
  try {
    const biz = await prisma.new_business.findUnique({
      where: { id: Number(businessId) },
      select: { social_connections: true },
    });
    return biz?.social_connections || null;
  } catch (err) {
    console.error('[AppHub:SetupSocial] Failed to read social_connections:', err.message);
    return null;
  }
}

module.exports = { handle };
