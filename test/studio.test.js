const test = require('node:test');
const assert = require('node:assert');
process.env.STUDIO_DIR = require('os').tmpdir() + '/studio-test';
const { parseDesign, parseLayers } = require('../lib/studio/ai');
const { clean } = require('../lib/studio/render');

test('parseDesign reads pages, durations, copy and note', () => {
  const d = parseDesign('x <design name="A" angle="b" look="motion"><page duration="2.5"><style>.a{}</style><div>1</div></page><page><div>2</div></page></design><copy>{"tiktok":{"caption":"hi"}}</copy><note>done</note>');
  assert.equal(d.name, 'A'); assert.equal(d.look, 'motion'); assert.equal(d.pages.length, 2);
  assert.equal(d.pages[0].duration, 2.5); assert.equal(d.copy.tiktok.caption, 'hi'); assert.equal(d.note, 'done');
});
test('parseDesign fails without pages', () => assert.throws(() => parseDesign('<design></design>')));
test('parseLayers reads layers and end card', () => {
  const r = parseLayers('<layer name="Hook" start="0" end="2"><b>x</b></layer><layer start="3" end="1">bad</layer><endcard duration="3"><i>e</i></endcard>');
  assert.equal(r.layers.length, 1); assert.equal(r.endCard.duration, 3);
});
test('clean strips scripts, handlers and contenteditable', () => {
  const h = clean('<div contenteditable="true" onclick="x()">a</div><script>alert(1)</script>');
  assert.ok(!/script|onclick|contenteditable/.test(h));
});

test('parseDesign keeps the finished pages of a reply cut off before </design>', () => {
  const d = parseDesign('<design name="C" angle="a" look="bold"><page><div>1</div></page><page><div>2</div></page><page><div>3 half');
  assert.equal(d.pages.length, 2); assert.equal(d.name, 'C');
});

function sse(events) {
  const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return { ok: true, body: (async function* () { const b = Buffer.from(body); for (let i = 0; i < b.length; i += 37) yield b.subarray(i, i + 37); })() };
}
const reply = (text, stop) => sse([
  { type: 'message_start', message: {} },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'message_delta', delta: { stop_reason: stop } },
  { type: 'message_stop' },
]);

test('claude() streams and continues when the reply hits max_tokens', async () => {
  const { claude } = require('../lib/studio/ai');
  const realFetch = global.fetch; const key = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test';
  const bodies = [];
  const parts = [reply('<design name="Long"><page><div>1</div></page><page><div>2', 'max_tokens'), reply('</div></page></design><note>ok</note>', 'end_turn')];
  global.fetch = async (url, opts) => { bodies.push(JSON.parse(opts.body)); return parts.shift(); };
  try {
    const text = await claude({ system: 's', content: [{ type: 'text', text: 'go' }] });
    const d = parseDesign(text);
    assert.equal(d.pages.length, 2); assert.equal(d.note, 'ok');
    assert.equal(bodies.length, 2); assert.equal(bodies[0].stream, true);
    assert.ok(bodies[0].max_tokens >= 64000);
    assert.equal(bodies[1].messages[1].role, 'assistant');
  } finally { global.fetch = realFetch; process.env.ANTHROPIC_API_KEY = key; }
});
