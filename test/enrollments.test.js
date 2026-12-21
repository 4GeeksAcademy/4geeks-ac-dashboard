'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { createEnrollments, money, programFrom, cohortFrom } = require('../lib/enrollments');

const stages = new Map([
  ['965', { id: '965', group: '5', title: 'Won' }],
  ['1024', { id: '1024', group: '16', title: 'Won AI ENG ROTATIVOS (28 SEP - 16 ABR) - ES-AIE-2YBSU2' }],
  ['1083', { id: '1083', group: '16', title: 'BAJA - Leads WON que finalmente acaban como LOST' }],
  ['900', { id: '900', group: '67', title: 'Ganado' }],
]);
const users = new Map([['7', { firstName: 'Pablo', lastName: 'B.' }], ['8', { firstName: 'Marcia', lastName: 'R.' }]]);

function stubClient() {
  const dealsByGroup = {
    5: [{ id: '1', group: '5', stage: '965', status: '1', contact: '11', owner: '8', value: '1299900', currency: 'usd', cdate: '2026-08-01T10:00:00-04:00', mdate: '2026-09-02T10:00:00-04:00' }],
    16: [{ id: '2', group: '16', stage: '1024', status: '1', contact: '12', owner: '7', value: '450000', currency: 'eur', cdate: '2026-09-20T10:00:00+02:00', mdate: '2026-10-13T10:00:00+02:00' }],
    75: [],
    67: [{ id: '3', group: '67', stage: '900', status: '1', contact: '13', owner: '8', value: '140000', currency: 'usd', cdate: '2025-11-01T10:00:00-03:00', mdate: '2026-10-05T10:00:00-03:00' }],
  };
  return {
    calls: [],
    async listDealsWithCustomFields(f) {
      this.calls.push(['deals', f.group, f.status]);
      const deals = dealsByGroup[f.group] || [];
      const dcf = [];
      if (f.group === '16') dcf.push({ deal_id: '2', custom_field_id: '74', custom_field_date_value: '2026-10-13T03:47:59-04:00' }, { deal_id: '2', custom_field_id: '8', custom_field_text_value: 'facebook' }, { deal_id: '2', custom_field_id: '45', custom_field_text_value: '4.500' });
      if (f.group === '5') dcf.push({ deal_id: '1', custom_field_id: '74', custom_field_date_value: '2026-09-01' });
      return { deals, dealCustomFieldData: dcf, includeSupported: true };
    },
    async _paginateAllWithInclude(path, params) {
      this.calls.push(['stage', params['filters[stage]']]);
      return { items: [{ id: '4', group: '16', stage: '1083', status: '2', contact: '14', owner: '7', value: '450000', currency: 'eur', cdate: '2026-07-01', mdate: '2026-09-15' }], included: [{ deal_id: '4', custom_field_id: '74', custom_field_date_value: '2026-08-01' }] };
    },
    async _get(path) {
      this.calls.push(['contacts', path]);
      return { contacts: [{ id: '13', firstName: 'Ana', email: 'ana@x.com' }], fieldValues: [{ contact: '13', field: '59', value: 'google' }, { contact: '13', field: '18', value: 'Bogotá' }] };
    },
  };
}

test('enrollments: won deals per pipeline, Spain included, drops and contact fallback', async () => {
  const client = stubClient();
  const enr = createEnrollments({
    client,
    getLookups: () => ({ usersById: users, stagesById: stages }),
    getMainRecords: () => [{ id: '5', pipelineId: '67', bucket: 'Lost - Classified', wonDate: '2026-06-10', date: '2026-05-01', dealValue: 1400, region: 'LATAM', stage: 'Perdido' }],
    getContactCaches: () => ({ contactsById: new Map([['11', { id: '11', email: 'a@b.com' }], ['12', { id: '12', email: 'c@d.com' }]]), fieldValuesById: new Map([['11', [{ contact: '11', field: '59', value: 'google' }, { contact: '11', field: '2', value: 'AI Engineering' }]], ['12', []]]) }),
  });
  await enr.refresh();
  const { rows, error } = enr.get();
  assert.equal(error, null);
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.deepEqual(Object.keys(byId).sort(), ['1', '2', '3', '4', '5']);
  // Spain: deal-level UTM + final price + won date + cohort from stage
  assert.equal(byId[2].region, 'Spain');
  assert.equal(byId[2].source, 'facebook');
  assert.equal(byId[2].price, 4500);
  assert.equal(byId[2].currency, 'EUR');
  assert.ok(Math.abs(byId[2].priceUsd - 4860) < 0.01);
  assert.equal(byId[2].converted, '2026-10-13');
  assert.equal(byId[2].cohort, '28 SEP - 16 ABR');
  assert.equal(byId[2].program, 'AI Engineering');
  assert.equal(byId[2].assignTo, 'Pablo B.');
  // USA: contact fields from the main cache, deal value in cents
  assert.equal(byId[1].source, 'google');
  assert.equal(byId[1].price, 12999);
  assert.equal(byId[1].daysToConvert, 31);
  // LATAM: contact fetched (not in cache), created in 2025, converted 2026
  assert.equal(byId[3].location, 'Bogotá');
  assert.equal(byId[3].converted, '2026-10-05');
  // Drops: BAJA stage and won-then-lost from the main cache
  assert.equal(byId[4].status, 'dropped');
  assert.equal(byId[5].status, 'dropped');
  assert.equal(byId[1].status, 'enrolled');
  // Only the missing contact was fetched
  const contactCalls = client.calls.filter((c) => c[0] === 'contacts');
  assert.equal(contactCalls.length, 1);
  assert.match(contactCalls[0][1], /ids\[\]=13/);
  assert.ok(!/ids\[\]=11/.test(contactCalls[0][1]));
  // Newest conversion first
  assert.equal(rows[0].id, '2');
});

test('money / program / cohort parsing', () => {
  assert.equal(money('4.500,00 €'), 4500);
  assert.equal(money('$12,999'), 12999);
  assert.equal(money(''), null);
  assert.equal(programFrom(null, 'Won AI ENG DEVELOPERS TARDES (14 SEP - 03 FEB)'), 'AI Engineering for Developers');
  assert.equal(programFrom('AI Fluency', null), 'AI Fluency');
  assert.equal(cohortFrom('WON CS TARDES (01 JUN - 18 SEPT) - fecha 2026/06/01'), '01 JUN - 18 SEPT');
});

const { fetchUsaSheet, program, location } = require('../lib/usa-sheet');

test('USA from the sheet, matched to the AC deal by email for the rep', async () => {
  const client = stubClient();
  const enr = createEnrollments({
    client,
    usaFromSheet: true,
    usaFeed: async () => [
      { sheetRow: 2, email: 'A@B.com', source: 'google', campaign: '136', created: '2026-09-01', converted: '2026-10-07', location: 'New York', courseRaw: 'ai-engineering', program: 'AI Engineering', daysToConvert: 36, plan: 'Regular Program', price: 15940 },
      { sheetRow: 3, email: 'nobody@x.com', source: null, created: null, converted: '2026-10-14', location: 'Miami', courseRaw: 'CS', program: 'Cybersecurity', daysToConvert: null, plan: 'Job Guarantee USA', price: 12999 },
    ],
    getLookups: () => ({ usersById: users, stagesById: stages }),
    getMainRecords: () => [],
    getContactCaches: () => ({ contactsById: new Map([['11', { id: '11', email: 'a@b.com', firstName: 'Ann' }], ['12', { id: '12' }]]), fieldValuesById: new Map([['11', []], ['12', []]]) }),
  });
  await enr.refresh();
  const { rows } = enr.get();
  const usa = rows.filter((r) => r.region === 'USA');
  assert.equal(usa.length, 2);
  const a = usa.find((r) => r.email === 'A@B.com');
  assert.equal(a.assignTo, 'Marcia R.');      // owner of AC deal 1 (contact 11)
  assert.equal(a.id, '1');
  assert.equal(a.price, 15940);
  assert.equal(a.sourceSystem, 'sheet');
  const b = usa.find((r) => r.email === 'nobody@x.com');
  assert.equal(b.assignTo, null);
  assert.match(b.id, /^usa-/);
  // USA comes from the sheet only: AC pipeline 5 is a lookup, not counted twice
  assert.equal(rows.filter((r) => r.region === 'USA' && r.sourceSystem === 'activecampaign').length, 0);
  assert.deepEqual(enr.meta().sources, { USA: 'sheet', Spain: 'activecampaign', LATAM: 'activecampaign' });
});

test('USA sheet feed parsing', async () => {
  const body = JSON.stringify({ rows: [
    { row_number: 2, col_1: '10/7/2026', EMAIL: 'x@y.com', SOURCE: 'fb', CAMPAIGN: '', CREATED: '10/1/2026', LOCATION: 'newyork-usa', PROGRAM: 'ai-engineering\r\n', 'CONV TIME': '6', 'ENR PLAN': 'Regular Program', 'TICKET AMT': '$15,940.00' },
    { row_number: 3, col_1: '1/4/2026', EMAIL: 'z@y.com', SOURCE: 'google', CREATED: '', LOCATION: 'atlanta', PROGRAM: 'FS - ES', 'CONV TIME': '46026', 'TICKET AMT': '$8,249.25' },
    { row_number: 4, col_1: '', EMAIL: '' },
  ] });
  const rows = await fetchUsaSheet({ url: 'http://feed', key: 'k', fetchImpl: async (u, o) => { assert.equal(o.headers['x-hub-key'], 'k'); return { ok: true, text: async () => body }; } });
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].converted, rows[0].created, rows[0].daysToConvert, rows[0].source, rows[0].location, rows[0].program, rows[0].price], ['2026-10-07', '2026-10-01', 6, 'facebook', 'New York', 'AI Engineering', 15940]);
  assert.equal(rows[1].daysToConvert, null); // 46026 is a typed date serial, not days
  assert.equal(rows[1].program, 'Full-Stack (Spanish)');
  assert.equal(location('downtown-miami'), 'Miami');
  assert.equal(program('AIE'), 'AI Engineering');
  await assert.rejects(fetchUsaSheet({ url: 'http://feed', key: 'bad', fetchImpl: async () => ({ ok: true, text: async () => '' }) }), /empty body/);
});

test('USA sheet: rows written by the n8n won sync land in the AC won month, once, at the right price', async () => {
  const body = JSON.stringify([
    // won in AC on Dec 1 (CONV TIME), team DATE is an old record date
    { row_number: 129, col_1: '', EMAIL: 'analucia@x.com', SOURCE: 'google', CAMPAIGN: '22870679665', CREATED: '2026-12-01T14:11:36-06:00', LOCATION: 'downtown-miami', PROGRAM: 'ai-engineering', 'CONV TIME': '2026-12-01 20:11:36', 'ENR PLAN': '', 'TICKET AMT': '', DATE: '2026-02-08 9:39:15' },
    // written twice by the sync (first without the AC won time) + a placeholder row
    { row_number: 117, col_1: '', EMAIL: 'bonnie@x.com', SOURCE: 'fb', CREATED: '2026-11-08T15:39:32-06:00', LOCATION: 'losangeles-usa', PROGRAM: 'ai-engineering', 'CONV TIME': '', 'ENR PLAN': 'Regular Program', 'TICKET AMT': '$1,465,100.00', DATE: '2026-11-07 5:25:56' },
    { row_number: 118, col_1: '', EMAIL: 'bonnie@x.com', SOURCE: 'fb', CREATED: '2026-11-08T16:36:24-06:00', LOCATION: 'losangeles-usa', PROGRAM: 'ai-engineering', 'CONV TIME': '2026-11-08 21:39:36', 'ENR PLAN': 'Regular Program', 'TICKET AMT': '$1,435,200.00', DATE: '2026-11-07 5:25:56' },
    { row_number: 116, col_1: '', EMAIL: '7haus7@x.com', CAMPAIGN: 'datascience-ml', CONTENT: 'latam-pt-ds-12', CREATED: '11/19/2025', LOCATION: 'dallas-usa', PROGRAM: 'ai-engineering', DATE: '2026-10-29' },
    { row_number: 118, col_1: '', EMAIL: '7haus7@x.com', SOURCE: 'ig', CREATED: '2026-11-08T15:33:43-06:00', LOCATION: 'dallas-usa', PROGRAM: 'ai-engineering', 'ENR PLAN': 'Regular Program', 'TICKET AMT': '$1,435,200.00', 'MONTHLY PMT': 'Lumion/Mia-Share', DATE: '2026-10-29 19:01:24' },
    // a real second enrollment months later stays separate
    { row_number: 36, col_1: '3/18/2026', EMAIL: 'ari@x.com', CREATED: '3/17/2026', PROGRAM: 'AIE', 'CONV TIME': '1', 'TICKET AMT': '$14,999.00' },
    { row_number: 55, col_1: '5/13/2026', EMAIL: 'Ari@x.com ', CREATED: '2026-03-17 13:17:51', PROGRAM: 'ai-engineering', 'CONV TIME': '56', 'TICKET AMT': '$14,499.00' },
  ]);
  const rows = await fetchUsaSheet({ url: 'http://feed', fetchImpl: async () => ({ ok: true, text: async () => body }) });
  const by = (e) => rows.filter((r) => r.email === e);
  assert.equal(by('analucia@x.com')[0].converted, '2026-12-01');
  assert.equal(by('bonnie@x.com').length, 1);
  assert.equal(by('bonnie@x.com')[0].converted, '2026-11-08');
  assert.equal(by('bonnie@x.com')[0].price, 14352);
  assert.equal(by('7haus7@x.com').length, 1);
  assert.deepEqual([by('7haus7@x.com')[0].converted, by('7haus7@x.com')[0].source, by('7haus7@x.com')[0].price, by('7haus7@x.com')[0].monthly], ['2026-11-08', 'instagram', 14352, null]); // the sync's write date, not the placeholder's deal-created DATE
  assert.equal(by('ari@x.com').length, 2);
});

test('USA sheet: a synced row without the AC won time is dated by the sync, not by the lead date', async () => {
  const body = JSON.stringify([
    { row_number: 133, col_1: '', EMAIL: 'quincy@x.com', CREATED: '2026-12-07T15:16:32-06:00', PROGRAM: 'ai-engineering', 'CONV TIME': '', 'ENR PLAN': 'Regular Program', 'TICKET AMT': '$960,000.00', DATE: '2026-03-03 10:37:17' },
    { row_number: 134, col_1: '', EMAIL: 'jaime@x.com', CREATED: '2026-12-16T17:20:09-06:00', PROGRAM: 'ai-engineering', 'CONV TIME': '', 'ENR PLAN': 'Job Guarantee USA', 'TICKET AMT': '$915,050.00', DATE: '2026-11-26 21:45:49' },
  ]);
  const rows = await fetchUsaSheet({ url: 'http://feed', fetchImpl: async () => ({ ok: true, text: async () => body }) });
  assert.deepEqual(rows.map((r) => [r.email, r.converted, r.price]), [['quincy@x.com', '2026-12-07', 9600], ['jaime@x.com', '2026-12-16', 9150.5]]);
});

test('USA: synced rows from other pipelines are skipped; USA wins missing from the sheet come from AC', async () => {
  const client = stubClient();
  const base = client.listDealsWithCustomFields.bind(client);
  client.listDealsWithCustomFields = async (f) => {
    const r = await base(f);
    if (f.group === '5') {
      r.deals = [...r.deals, { id: '50', group: '5', stage: '965', status: '1', contact: '99', owner: '8', value: '1300000', currency: 'usd', cdate: '2026-02-20T08:48:04-06:00', edate: '2026-11-03T10:00:00-06:00', mdate: '2026-11-03T10:00:00-06:00' }];
    }
    return r;
  };
  const enr = createEnrollments({
    client,
    usaFromSheet: true,
    usaFeed: async () => [
      { sheetRow: 2, email: 'a@b.com', created: null, converted: '2026-10-07', program: 'AI Engineering', plan: 'Regular Program', price: 15940, sync: true },
      { sheetRow: 3, email: 'latam@x.com', created: null, converted: '2026-12-09', program: 'AI Engineering', plan: 'Plan Apoyo profesional', price: 3295, sync: true },
    ],
    getLookups: () => ({ usersById: users, stagesById: stages }),
    getMainRecords: () => [],
    getContactCaches: () => ({ contactsById: new Map([['11', { id: '11', email: 'a@b.com' }], ['99', { id: '99', email: 'missing@x.com' }]]), fieldValuesById: new Map([['11', []], ['99', []]]) }),
  });
  await enr.refresh();
  const usa = enr.get().rows.filter((r) => r.region === 'USA');
  assert.ok(!usa.some((r) => r.email === 'latam@x.com'));
  assert.ok(usa.some((r) => r.email === 'a@b.com' && r.sourceSystem === 'sheet'));
  const gap = usa.find((r) => r.email === 'missing@x.com');
  assert.ok(gap, 'USA win missing from the sheet is counted from AC');
  assert.equal(gap.sourceSystem, 'activecampaign');
  assert.equal(gap.converted, '2026-11-03');
});

test('prices: currency fields come in cents; CLP converts to USD; placeholder values are not prices', async () => {
  const client = stubClient();
  const base = client.listDealsWithCustomFields.bind(client);
  client.listDealsWithCustomFields = async (f) => {
    const r = await base(f);
    if (f.group === '16') {
      r.deals = [...r.deals,
        { id: '60', group: '16', stage: '1024', status: '1', contact: '12', owner: '7', value: '10000', currency: 'eur', cdate: '2026-11-01', mdate: '2026-12-15' },
        { id: '61', group: '16', stage: '1024', status: '1', contact: '12', owner: '7', value: '10000', currency: 'eur', cdate: '2026-11-02', mdate: '2026-12-16' }];
      r.dealCustomFieldData = [...r.dealCustomFieldData,
        { deal_id: '60', custom_field_id: '74', custom_field_date_value: '2026-12-15' },
        { deal_id: '60', custom_field_id: '45', custom_field_currency_value: '380000', custom_field_currency_type: 'usd' },
        { deal_id: '61', custom_field_id: '74', custom_field_date_value: '2026-12-16' }];
    }
    if (f.group === '67') {
      r.deals = [...r.deals, { id: '70', group: '67', stage: '900', status: '1', contact: '13', owner: '8', value: '120000000', currency: 'clp', cdate: '2026-11-01', mdate: '2026-11-24' }];
      r.dealCustomFieldData = [...r.dealCustomFieldData, { deal_id: '70', custom_field_id: '74', custom_field_date_value: '2026-11-24' }];
    }
    return r;
  };
  const enr = createEnrollments({
    client,
    getLookups: () => ({ usersById: users, stagesById: stages }),
    getMainRecords: () => [],
    getContactCaches: () => ({ contactsById: new Map([['11', { id: '11', email: 'a@b.com' }], ['12', { id: '12', email: 'c@d.com' }]]), fieldValuesById: new Map([['11', []], ['12', []]]) }),
  });
  await enr.refresh();
  const byId = Object.fromEntries(enr.get().rows.map((r) => [r.id, r]));
  assert.equal(byId['60'].price, 3800);
  assert.equal(byId['60'].currency, 'EUR');
  assert.equal(byId['61'].price, null); // the 100 placeholder is not a ticket
  assert.equal(byId['70'].price, 1200000);
  assert.equal(byId['70'].currency, 'CLP');
  assert.ok(Math.abs(byId['70'].priceUsd - 1200000 / 920) < 1);
});
