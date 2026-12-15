'use strict';
// Minimal Slack Web API client. The Hub posts with Lali's bot token, so every
// message reads as Lali; Lali itself only relays what reps write and click.
const fetch = require('node-fetch');

function createSlack({ token, fetchImpl = fetch, timeoutMs = 15000 }) {
  async function call(method, params) {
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
      if (!data.ok) throw new Error(`Slack ${method}: ${data.error || res.status}`);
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
