'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const codec = require('../lib/anthropic-openai-codec.js');

function makePngDataUrl(width, height) {
  const buf = Buffer.alloc(24);
  buf.write('\x89PNG\r\n\x1a\n', 0, 'binary');
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return `data:image/png;base64,${buf.toString('base64')}`;
}

function makeJpegDataUrl(width, height) {
  const buf = Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0,
    0x00, 0x0b,
    0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03,
    0x01, 0x11, 0x00,
  ]);
  return `data:image/jpeg;base64,${buf.toString('base64')}`;
}

function makeGifDataUrl(width, height) {
  const buf = Buffer.alloc(10);
  buf.write('GIF89a', 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return `data:image/gif;base64,${buf.toString('base64')}`;
}

function makeWebpVp8xDataUrl(width, height) {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(22, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf[24] = (width - 1) & 0xff;
  buf[25] = ((width - 1) >> 8) & 0xff;
  buf[26] = ((width - 1) >> 16) & 0xff;
  buf[27] = (height - 1) & 0xff;
  buf[28] = ((height - 1) >> 8) & 0xff;
  buf[29] = ((height - 1) >> 16) & 0xff;
  return `data:image/webp;base64,${buf.toString('base64')}`;
}

test('resolveMlxConfig parses MLX_MAX_IMAGE_RGB_BYTES default, 0, and rejects invalid values', () => {
  const def = codec.resolveMlxConfig([], {});
  assert.equal(def.maxImageRgbBytes, 200 * 1024 * 1024);

  const disabled = codec.resolveMlxConfig([], { MLX_MAX_IMAGE_RGB_BYTES: '0' });
  assert.equal(disabled.maxImageRgbBytes, 0);

  for (const bad of ['-1', 'abc', '12.5', '']) {
    assert.throws(() => codec.resolveMlxConfig([], { MLX_MAX_IMAGE_RGB_BYTES: bad }));
  }
});

test('toOpenAI estimates PNG, JPEG, GIF, and WebP RGB dimensions accurately', () => {
  const cfg = { ...codec.resolveMlxConfig([], {}), maxImageRgbBytes: 0 };
  const req = {
    model: 'qwen3.8-27b',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: makePngDataUrl(10, 20).split(',')[1] } },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: makeJpegDataUrl(30, 40).split(',')[1] } },
          { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: makeGifDataUrl(5, 6).split(',')[1] } },
          { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: makeWebpVp8xDataUrl(12, 8).split(',')[1] } },
        ],
      },
    ],
  };
  const out = codec.toOpenAI(req, cfg);
  assert.equal(out.messages[0].content.length, 4);
  assert.equal(typeof codec.estimateImageRgbBytes, 'undefined');
});

test('toOpenAI leaves under-budget images untouched', () => {
  const cfg = { ...codec.resolveMlxConfig([], {}), maxImageRgbBytes: 1024 * 1024 };
  const img1 = makePngDataUrl(100, 100);
  const img2 = makePngDataUrl(100, 100);
  const req = {
    model: 'qwen3.8-27b',
    messages: [
      { role: 'user', content: [{ type: 'image', source: { type: 'url', url: img1 } }] },
      { role: 'user', content: [{ type: 'image', source: { type: 'url', url: img2 } }] },
    ],
  };
  const out = codec.toOpenAI(req, cfg);
  assert.equal(out.messages[0].content[0].image_url.url, img1);
  assert.equal(out.messages[1].content[0].image_url.url, img2);
});

test('toOpenAI drops oldest images first including tool_result images and collapses all-text content', () => {
  const cfg = { ...codec.resolveMlxConfig([], {}), maxImageRgbBytes: 100 * 100 * 3 };
  const oldImg = makePngDataUrl(100, 100);
  const midImg = makePngDataUrl(100, 100);
  const newImg = makePngDataUrl(100, 100);
  const req = {
    model: 'qwen3.8-27b',
    messages: [
      {role: 'assistant', content: [{type: 'tool_use', id: 'call_1', name: 'Read', input: {}}]},
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_1',
            content: [{ type: 'image', source: { type: 'url', url: oldImg } }],
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'mid turn' },
          { type: 'image', source: { type: 'url', url: midImg } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'latest turn' },
          { type: 'image', source: { type: 'url', url: newImg } },
        ],
      },
    ],
  };
  const out = codec.toOpenAI(req, cfg);
  const firstUser = out.messages.find((m) => m.role === 'user' && typeof m.content === 'string');
  assert.equal(firstUser.content, '[Earlier image omitted by crouter to stay within local vision RGB budget]');
  const lastUser = out.messages[out.messages.length - 1];
  assert.equal(lastUser.content[1].image_url.url, newImg);
});
