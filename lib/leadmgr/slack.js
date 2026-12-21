'use strict';
// Minimal Slack Web API client. The Hub posts with Lali's bot token, so every
// message reads as Lali; Lali itself only relays what reps write and click.
const fetch = require('node-fetch');

// Slack allows about one message per second per channel; shadow mode sends every
// rep's messages to one channel, so bursts hit "ratelimited". Wait and retry.
function createSlack({ token, fetchImpl = fetch, timeoutMs = 15000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), retries = 4 }) {
  async function call(method, params) {
    for (let attempt = 0; ; attempt++) {
      try { return await once(method, params); } catch (e) {
        if (!e.retryAfter || attempt >= retries) throw e;
        await sleep(e.retryAfter * 1000);
      }
    }
  }
  async function once(method, params) {
    if (!token) throw new Error('SLACK_BOT_TOKEN is not set');
    const body = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      if (v === undefined || v === null) return;
      body.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`https://slack.com/api/${method}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: controller.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!data.ok) {
        const err = new Error(`Slack ${method}: ${data.error || res.status}`);
        if (data.error === 'ratelimited' || res.status === 429) {
          const ra = Number(res.headers && res.headers.get ? res.headers.get('retry-after') : NaN);
          err.retryAfter = Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) : 2;
        }
        throw err;
      }
      return data;
    } finally { clearTimeout(timer); }
  }
  return {
    call,
    post: (channel, text, { thread_ts, blocks } = {}) => call('chat.postMessage', { channel, text, thread_ts, blocks, unfurl_links: false, unfurl_media: false }),
    update: (channel, ts, text, blocks) => call('chat.update', { channel, ts, text, blocks: blocks || [] }),
  };
}

module.exports = { createSlack };
