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
