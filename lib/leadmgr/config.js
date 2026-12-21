'use strict';
// ---------------------------------------------------------------------------
// Lead Manager configuration: who the reps are, where Lali talks to them, and
// who leads the team. Everything can be overridden from the environment.
//
//   LEADMGR_MODE        off | shadow | live   (default off)
//                       shadow: every message a rep would get goes to the
//                       leadership channel instead, labelled with the rep's
//                       name, and nothing is written to ActiveCampaign.
//   LEADMGR_REPS        JSON array to replace the default reps below.
//   LEADMGR_CHANNELS    "eli:C0123,natasha:C0456" -- each rep's 1-1 private
//                       channel with Lali (Marcelo and Valentina are members).
//                       Keys: eli, natasha, veronica, paula, marcia, pablob,
//                       pabloh, sebastian. A rep without a channel gets nothing
//                       in live mode (shadow mode still shows what they'd get).
//   A rep with lang: 'es' gets Lali's messages in Spanish (Spain and LATAM).
//   Each rep's "tz" sets their working hours, morning list, check-in and the
//   times shown in their messages (default America/New_York). Brief, recap
//   and scorecard stay on New York time for leadership.
//   LEADMGR_LEADERSHIP_CHANNEL  where the 8:30 brief goes (Marcelo + Valentina).
//   LEADMGR_TEAM_CHANNEL        where the 6:30pm recap goes; if empty, the
//                               recap goes to every rep channel.
//   LEADMGR_LEADERS     comma-separated Slack user ids allowed to confirm any
//                       rep's ActiveCampaign updates.
//   LEADMGR_SHARED_SECRET       shared with Lali (x-lali-secret header).
//   SLACK_BOT_TOKEN             Lali's bot token: the Hub posts as Lali.
//   LEADMGR_MAX_PER_REP         leads in a rep's morning list (default 12).
//   LEADMGR_WORKDAYS            New York weekdays, 0=Sun (default 1,2,3,4,5).
//   LEADMGR_CALENDAR            "off" to stop reading reps' Google Calendars
//                               (on when GA_BQ_KEY is set; each rep's AC user
//                               email is their calendar, or set calendarEmail
//                               in LEADMGR_REPS).
//   LEADMGR_HOURS               working hours for SLAs (default 09:00-19:00).
//   LEADMGR_SPEED_NUDGE_MIN     new lead not contacted: nudge rep (default 5).
//   LEADMGR_SPEED_ESCALATE_MIN  ...and tell leadership (default 30).
//   LEADMGR_LADDER_MIN          unanswered question reminders, working minutes
//                               (default 120,240,480; the last one is leadership).
//   LEADMGR_SIGNAL_NUDGE_MIN    lead called/texted, nobody answered (default 15).
//   LEADMGR_SIGNAL_ESCALATE_MIN ...and tell leadership (default 60).
//   LEADMGR_SEND                "off" to stop texts and emails to leads.
//   LEADMGR_SEND_PER_DAY        texts + emails Lali may send one lead a day (default 2).
//   JUSTCALL_API_KEY / JUSTCALL_API_SECRET   texts from USA reps' JustCall numbers
//                               (smsFrom in the rep config).
//   LEADMGR_GMAIL               "on" to let reps send emails from their Gmail. Needs
//                               GA_BQ_KEY and domain-wide delegation for
//                               https://www.googleapis.com/auth/gmail.send.
// ---------------------------------------------------------------------------

const DEFAULT_REPS = [
  { key: 'eli', name: 'Eli', fullName: 'Eli Pilowsky', acUserId: '155', slackUserId: 'U08FJBAH8FL', regions: ['USA'], smsFrom: '+17863055288' },
  { key: 'natasha', name: 'Natasha', fullName: 'Natasha Ramirez', acUserId: '178', slackUserId: 'U0C466EHK7A', regions: ['USA'], smsFrom: '+17862448485' },
  { key: 'veronica', name: 'Veronica', fullName: 'Veronica Vera', acUserId: '180', slackUserId: 'U07D94N0L2J', regions: ['USA'], smsFrom: '+17862846822' },
  // LATAM: their working day and messages run on Caracas time.
  { key: 'paula', name: 'Paula', fullName: 'Paula Fernández', acUserId: '73', slackUserId: 'U03BRFZC9R7', regions: ['LATAM'], tz: 'America/Caracas', lang: 'es' },
  { key: 'marcia', name: 'Marcia', fullName: 'Marcia Elias', acUserId: '137', slackUserId: 'U076YAA4RC7', regions: ['LATAM'], tz: 'America/Caracas', lang: 'es' },
  // Spain: Madrid time.
  { key: 'pablob', name: 'Pablo B.', fullName: 'Pablo Ballesteros', acUserId: '117', slackUserId: 'U05670FF7U1', regions: ['Spain'], tz: 'Europe/Madrid', lang: 'es' },
  { key: 'pabloh', name: 'Pablo H.', fullName: 'Pablo Han', acUserId: '128', slackUserId: 'U06FD36AQ3G', regions: ['Spain'], tz: 'Europe/Madrid', lang: 'es' },
  { key: 'sebastian', name: 'Sebastián', fullName: 'Sebastián Guzmán', acUserId: '158', slackUserId: 'U08K74L5WG0', regions: ['Spain'], tz: 'Europe/Madrid', lang: 'es' },
];
// Marcelo, Valentina Ancieta.
const DEFAULT_LEADERS = ['U6MR8LG4Q', 'U03BZ0KHUF9'];

function parseChannels(raw) {
  const out = {};
  String(raw || '').split(',').map((s) => s.trim()).filter(Boolean).forEach((pair) => {
    const [k, v] = pair.split(':').map((s) => s.trim());
    if (k && v) out[k.toLowerCase()] = v;
  });
  return out;
}

function loadConfig(env = process.env) {
  let reps = DEFAULT_REPS;
  if (env.LEADMGR_REPS) {
    try { const r = JSON.parse(env.LEADMGR_REPS); if (Array.isArray(r) && r.length) reps = r; } catch (e) { /* keep defaults */ }
  }
  const channels = parseChannels(env.LEADMGR_CHANNELS);
  reps = reps.map((r) => ({ regions: ['USA'], ...r, key: String(r.key).toLowerCase(), acUserId: String(r.acUserId), channel: channels[String(r.key).toLowerCase()] || r.channel || null }));
  const mode = ['off', 'shadow', 'live'].includes(env.LEADMGR_MODE) ? env.LEADMGR_MODE : 'off';
  const leaders = (env.LEADMGR_LEADERS ? env.LEADMGR_LEADERS.split(',') : DEFAULT_LEADERS).map((s) => s.trim()).filter(Boolean);
  const workdays = String(env.LEADMGR_WORKDAYS || '1,2,3,4,5').split(',').map(Number).filter((n) => n >= 0 && n <= 6);
  const [open, close] = String(env.LEADMGR_HOURS || '09:00-19:00').split('-').map((x) => x.trim());
  const num = (v, d) => (Number.isFinite(Number(v)) && v !== '' && v != null ? Number(v) : d);
  const ladder = String(env.LEADMGR_LADDER_MIN || '120,240,480').split(',').map(Number).filter((n) => n > 0);
  return {
    mode,
    hours: { open: open || '09:00', close: close || '19:00' },
    proactive: {
      speedNudge: num(env.LEADMGR_SPEED_NUDGE_MIN, 5),
      speedEscalate: num(env.LEADMGR_SPEED_ESCALATE_MIN, 30),
      ladder: ladder.length ? ladder : [120, 240, 480],
      signalNudge: num(env.LEADMGR_SIGNAL_NUDGE_MIN, 15),
      signalEscalate: num(env.LEADMGR_SIGNAL_ESCALATE_MIN, 60),
      recoveryDays: [0, 1, 3, 7],
      closeDays: [1, 3, 7, 14],
    },
    reps,
    leaders,
    leadershipChannel: env.LEADMGR_LEADERSHIP_CHANNEL || null,
    teamChannel: env.LEADMGR_TEAM_CHANNEL || null,
    secret: env.LEADMGR_SHARED_SECRET || '',
    slackToken: env.SLACK_BOT_TOKEN || '',
    maxPerRep: Number(env.LEADMGR_MAX_PER_REP || 12),
    workdays,
    // New York clock times, "HH:MM".
    times: {
      brief: env.LEADMGR_BRIEF_AT || '08:30',
      agenda: env.LEADMGR_AGENDA_AT || '09:00',
      checkin: env.LEADMGR_CHECKIN_AT || '17:30',
      recap: env.LEADMGR_RECAP_AT || '18:30',
      midday: env.LEADMGR_MIDDAY_AT || '13:00',
      closing: env.LEADMGR_CLOSING_AT || '10:30',
      nextsteps: env.LEADMGR_NEXTSTEPS_AT || '14:00',
    },
    // Texts (JustCall, USA reps' own numbers) and emails (each rep's Gmail) Lali drafts and the rep sends.
    send: {
      on: env.LEADMGR_SEND !== 'off',
      perLeadPerDay: num(env.LEADMGR_SEND_PER_DAY, 2),
      leadHours: { open: '09:00', close: '20:00' },
    },
    hubUrl: env.PUBLIC_URL || 'https://marketing.4geeksacademy.com',
    acAppUrl: env.AC_APP_URL || null,
  };
}

module.exports = { loadConfig, DEFAULT_REPS, DEFAULT_LEADERS, parseChannels };
