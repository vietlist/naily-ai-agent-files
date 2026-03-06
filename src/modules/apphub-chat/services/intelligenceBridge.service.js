const jwt = require('jsonwebtoken');
const { redis } = require('../../../config/redis');

const INTELLIGENCE_BASE_URL = process.env.INTELLIGENCE_SERVICE_URL
  || process.env.AI_CRM_SERVICE_URL
  || 'http://localhost:2910';
const JWT_SECRET = process.env.JWT_SECRET || 'your-super-secret-jwt-key-change-in-production';

const CACHE_PREFIX = 'intelligence_tasks:';
const CACHE_TTL = 300; // 5 minutes

function _getHeaders() {
  const token = jwt.sign(
    { service: 'seo-service' },
    JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '5m' },
  );
  return {
    'Authorization': `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
}

function _cacheKey(businessId) {
  return `${CACHE_PREFIX}${businessId}`;
}

/**
 * Call Intelligence API to scan tasks for a business.
 * Returns raw task array from the API or [] on failure.
 */
async function scanTasks(businessId) {
  const url = `${INTELLIGENCE_BASE_URL}/api/intelligence/tasks?businessId=${businessId}`;

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: _getHeaders(),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      console.warn(`[IntelBridge] Task scan failed (${res.status}) for biz ${businessId}`);
      return [];
    }

    const body = await res.json();
    return body.tasks || [];
  } catch (err) {
    console.warn(`[IntelBridge] Task scan error for biz ${businessId}:`, err.message);
    return [];
  }
}

/**
 * Read cached task summary from Redis.
 * Returns parsed object or null if miss/expired.
 */
async function getCachedTasks(businessId) {
  try {
    const raw = await redis.get(_cacheKey(businessId));
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Fetch fresh tasks from Intelligence API and store in Redis cache.
 */
async function refreshTaskCache(businessId) {
  const tasks = await scanTasks(businessId);

  const summary = _buildSummary(tasks);

  try {
    await redis.setex(_cacheKey(businessId), CACHE_TTL, JSON.stringify(summary));
  } catch (err) {
    console.warn('[IntelBridge] Cache write failed:', err.message);
  }

  return summary;
}

/**
 * Cache-first task summary.  Returns cached if present, otherwise refreshes.
 */
async function getTaskSummary(businessId) {
  if (!businessId) return _emptySummary();

  const cached = await getCachedTasks(businessId);
  if (cached) return cached;

  return refreshTaskCache(businessId);
}

function _buildSummary(tasks) {
  const urgentCount = tasks.filter(t => t.urgency === 'high').length;
  return {
    count: tasks.length,
    urgentCount,
    tasks: tasks.map(t => ({
      id: t.id,
      type: t.type,
      title: t.title,
      urgency: t.urgency,
    })),
    scannedAt: new Date().toISOString(),
  };
}

function _emptySummary() {
  return { count: 0, urgentCount: 0, tasks: [], scannedAt: new Date().toISOString() };
}

module.exports = {
  scanTasks,
  getCachedTasks,
  refreshTaskCache,
  getTaskSummary,
};
