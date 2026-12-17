import { test } from 'node:test';
import assert from 'node:assert/strict';
import jpeg from 'jpeg-js';
import { runApproval } from '../mcp/tools/approval-run.js';
import { allTools } from '../mcp/tools/index.js';
import { listAccountsResult } from '../mcp/server.js';
import { runTool } from '../mcp/server.js';
import { runJob } from '../mcp/pdf/ops.js';
import { circleMask, cropSquare, decodePng, encodePng, signatureImage } from '../mcp/pdf/sigimage.js';
import { ApprovalStore } from '../security/approvals.js';
import { apiCalls, createTestContext, resultJson, type RecordedCall, type TestContext } from '../test-support.js';
import { SignatureStore } from './store.js';
import { checkFields, renderSignature, SignatureInputError } from './template.js';

const tool = (name: string) => allTools.find((t) => t.name === name)!;

/** A JPEG of a tall picture: top half red, bottom half blue. */
function tallJpeg(): Buffer {
  const w = 300;
  const h = 600;
  const data = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(y < h / 2 ? [220, 30, 30, 255] : [30, 30, 220, 255], (y * w + x) * 4);
  return Buffer.from(jpeg.encode({ data, width: w, height: h }, 90).data);
}

test('pictures: PNG round trip, a portrait cut to a round 160 px PNG, a logo kept whole with its transparency', async () => {
  const px = new Uint8Array(3 * 2 * 4).map((_, i) => (i * 37) % 256);
  const back = decodePng(encodePng({ data: px, width: 3, height: 2 }), 'x.png');
  assert.deepEqual([back.width, back.height], [3, 2]);
  assert.deepEqual(Array.from(back.data), Array.from(px));

  const photo = signatureImage(tallJpeg(), 'me.jpg', 'circle', 160);
  assert.deepEqual([photo.width, photo.height], [160, 160]);
  const img = decodePng(photo.data, 'out.png');
  assert.equal(img.data[3], 0, 'a corner is transparent');
  const centre = ((80 * 160) + 80) * 4;
  assert.equal(img.data[centre + 3], 255, 'the middle is opaque');
  // The square is taken from the upper part of a tall photo: the centre pixel is from the red half.
  assert.ok(img.data[centre]! > 150 && img.data[centre + 2]! < 100, 'cropped towards the top');

  const logoPx = new Uint8Array(400 * 100 * 4);
  for (let i = 0; i < 400 * 100; i++) logoPx.set(i % 400 < 200 ? [0, 0, 0, 255] : [0, 0, 0, 0], i * 4);
  const logo = signatureImage(encodePng({ data: logoPx, width: 400, height: 100 }), 'logo.png', 'whole', 320);
  assert.deepEqual([logo.width, logo.height], [320, 80]);
  const l = decodePng(logo.data, 'l.png');
  assert.equal(l.data[(40 * 320 + 10) * 4 + 3], 255);
  assert.equal(l.data[(40 * 320 + 300) * 4 + 3], 0);
  assert.equal(cropSquare({ data: logoPx, width: 400, height: 100 }).width, 100);
  assert.equal(circleMask({ data: new Uint8Array(10 * 10 * 4).fill(255), width: 10, height: 10 }).data[3], 0);

  // Through the job dispatcher, as the tool runs it in the child process.
  const viaJob = await runJob({ op: 'signature_image', shape: 'square', size: 64 }, [{ name: 'me.jpg', data: tallJpeg() }]);
  assert.deepEqual(viaJob.info, { width: 64, height: 64 });
  assert.throws(() => signatureImage(Buffer.from('\0\0\0\x18ftypheic\0\0\0\0', 'latin1'), 'IMG.HEIC', 'circle', 160), /HEIC/);
});

test('template: everything escaped, only web, tel and mailto links, platform labels, a plain-text twin', () => {
  const f = checkFields({
    name: 'Alex <b>Martin</b>',
    title: 'Styliste & designer',
    website: 'alexm-studio.example',
    phone: '+33 6 12 34 56 78',
    links: [{ url: 'https://www.instagram.com/alexm.studio' }, { url: 'behance.net/alexm', label: 'Portfolio "B"' }],
    accent: '#A0522D',
  });
  const { html, text } = renderSignature(f, 'https://connector.example');
  assert.match(html, /Alex &lt;b&gt;Martin&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>/);
  assert.match(html, /Styliste &amp; designer/);
  assert.match(html, /href="tel:\+33612345678"/);
  assert.match(html, /href="https:\/\/alexm-studio\.example\/"[^>]*>alexm-studio\.example</);
  assert.match(html, />Instagram</);
  assert.match(html, />Portfolio &quot;B&quot;</);
  assert.match(html, /color:#a0522d/);
  assert.equal(text, 'Alex <b>Martin</b>\nStyliste & designer\n+33 6 12 34 56 78\nalexm-studio.example\nInstagram: https://www.instagram.com/alexm.studio\nPortfolio "B": https://behance.net/alexm');
  for (const bad of [{ links: [{ url: 'javascript:alert(1)' }] }, { website: 'data:text/html,x' }, { accent: 'red;background:url(x)' }, { phone: '12' }, { email: 'a@b' }]) {
    assert.throws(() => checkFields({ name: 'A', ...bad }), SignatureInputError, JSON.stringify(bad));
  }
  assert.throws(() => checkFields({ name: '  ' }), /at least a name/);
});

function context(): TestContext & { approvals: ApprovalStore; signatures: SignatureStore } {
  const ctx = createTestContext({
    config: { BASE_URL: 'http://localhost' },
    google: (c: RecordedCall) => (c.method === 'POST' && c.url.pathname.endsWith('/messages/send') ? { json: { id: 's1', threadId: 't1', labelIds: ['SENT'] } } : c.url.searchParams.get('q')?.startsWith('in:sent') ? { json: { messages: [{ id: 'x' }] } } : undefined),
  });
  return Object.assign(ctx, { approvals: new ApprovalStore(ctx.db, [ctx.config.encryptionKey]), signatures: new SignatureStore(ctx.db, [ctx.config.encryptionKey]) });
}

/** The text and HTML parts of the last email sent. */
function lastSent(ctx: TestContext): { text: string; html: string } {
  const send = apiCalls(ctx).filter((c) => c.method === 'POST' && c.url.pathname.endsWith('/messages/send')).pop()!;
  const raw = Buffer.from((send.json as { raw: string }).raw, 'base64url').toString('utf8');
  const part = (type: string) => {
    const m = new RegExp(`Content-Type: ${type}; charset=UTF-8\\r\\nContent-Transfer-Encoding: base64\\r\\n\\r\\n([A-Za-z0-9+/=\\r\\n]+)`).exec(raw);
    return m ? Buffer.from(m[1]!.replace(/\r\n/g, ''), 'base64').toString('utf8').replace(/\r\n/g, '\n') : '';
  };
  return { text: part('text/plain'), html: part('text/html') };
}

test('a signature is saved only from the approval page, then added to the emails that ask for it, and can be changed, restored and deleted', async () => {
  const ctx = context();
  const photo = ctx.uploads.put(tallJpeg(), { filename: 'portrait.jpg', mimeType: 'image/jpeg' });
  const held = resultJson<{ held_for_approval: boolean; approve_url: string; for_the_user: string }>(
    await runTool(
      tool('gmail_signature_save'),
      {
        account: 'me',
        use_for: 'emails about my styling and design work',
        full_name: 'Alex Martin',
        title: 'Styliste & designer',
        website: 'alexm-studio.example',
        links: [{ url: 'instagram.com/alexm.studio' }],
        photo: { source: { upload_id: photo.id } },
      },
      ctx,
    ),
  );
  assert.equal(held.held_for_approval, true);
  assert.match(held.for_the_user, /http:\/\/localhost\/approve\//);
  assert.equal(ctx.signatures.list('me').length, 0, 'not saved before the tap');
  const pending = ctx.approvals.byToken(held.approve_url.split('/').pop()!)!;
  assert.equal(pending.summary.doLabel, 'Save the signature');
  assert.match(pending.summary.previewHtml!, /src="http:\/\/localhost\/sig\/[A-Za-z0-9_-]+\.png" width="80" height="80"/);
  assert.match(await runApproval(ctx, allTools, pending), /^Saved/);
  const saved = ctx.signatures.active('me', 'pro')!;
  assert.equal(saved.useFor, 'emails about my styling and design work');
  assert.ok(ctx.signatures.image(saved.fields.photo!.id)!.subarray(1, 4).toString() === 'PNG');

  // list_accounts tells Claude it exists and what it is for.
  const accounts = resultJson<{ accounts: { saved_signatures?: { name: string; use_for: string }[] }[] }>(await listAccountsResult(ctx));
  assert.deepEqual(accounts.accounts[0]!.saved_signatures, [{ name: 'pro', use_for: 'emails about my styling and design work' }]);

  // Used only when asked: a plain-text email gets an HTML part carrying the signature.
  await runTool(tool('gmail_send'), { account: 'me', to: ['client@example.com'], subject: 'Devis', body_text: 'Bonjour,\nvoici le devis.', signature: 'pro' }, ctx);
  const pro = lastSent(ctx);
  assert.match(pro.text, /voici le devis\.\n\n-- \nAlex Martin\nStyliste & designer/);
  assert.match(pro.html, /<div>voici le devis\.<\/div>.*class="gmail_signature".*Alex Martin/s);
  await runTool(tool('gmail_send'), { account: 'me', to: ['friend@example.com'], subject: 'Ciné', body_text: 'Ce soir ?' }, ctx);
  assert.doesNotMatch(lastSent(ctx).text, /Alex Martin/, 'personal emails go without it');
  // A name the account does not have never blocks the email: it goes out with no signature.
  const unknown = resultJson<{ id?: string; signature_added?: boolean }>(await runTool(tool('gmail_send'), { account: 'me', to: ['client@example.com'], subject: 'S', body_text: 'B', signature: 'studio' }, ctx));
  assert.equal(unknown.signature_added, undefined);
  assert.doesNotMatch(lastSent(ctx).text, /Alex Martin/);

  // A change keeps what is not mentioned; restore goes back.
  const change = resultJson<{ approve_url: string }>(await runTool(tool('gmail_signature_save'), { account: 'me', title: 'Styliste', remove_photo: true }, ctx));
  const p2 = ctx.approvals.byToken(change.approve_url.split('/').pop()!)!;
  assert.equal(p2.summary.action, 'Change a signature');
  await runApproval(ctx, allTools, p2);
  const v2 = ctx.signatures.active('me', 'pro')!;
  assert.equal(v2.fields.title, 'Styliste');
  assert.equal(v2.fields.website, 'https://alexm-studio.example/');
  assert.equal(v2.fields.photo, undefined);
  const restored = resultJson<{ restored: boolean; text: string }>(await runTool(tool('gmail_signature_restore'), { account: 'me' }, ctx));
  assert.match(restored.text, /Styliste & designer/);
  assert.ok(ctx.signatures.active('me', 'pro')!.fields.photo);
  const listed = resultJson<{ signatures: { name: string; earlier_versions?: number; preview_url: string }[] }>(await runTool(tool('gmail_signature_list'), {}, ctx));
  assert.equal(listed.signatures[0]!.earlier_versions, 1);
  assert.match(listed.signatures[0]!.preview_url, /^http:\/\/localhost\/admin\/signature\//);
  assert.equal(resultJson<{ deleted: boolean }>(await runTool(tool('gmail_signature_delete'), { account: 'me' }, ctx)).deleted, true);
  assert.equal(ctx.signatures.list().length, 0);

  // A new one needs to say what it is for; bad links are refused before any picture work.
  const noUse = await runTool(tool('gmail_signature_save'), { account: 'me', full_name: 'A' }, ctx);
  assert.match(JSON.stringify(noUse.content), /use_for/);
  const badLink = await runTool(tool('gmail_signature_save'), { account: 'me', use_for: 'work', full_name: 'A', links: [{ url: 'javascript:alert(1)' }] }, ctx);
  assert.equal(badLink.isError, true);
});

test('pictures no version uses are removed after two days; the pictures of a waiting approval are kept', () => {
  let now = 1_000_000;
  const ctx = createTestContext();
  const store = new SignatureStore(ctx.db, [ctx.config.encryptionKey], () => now);
  const kept = store.addImage('me', encodePng({ data: new Uint8Array(4).fill(255), width: 1, height: 1 }));
  const waiting = store.addImage('me', encodePng({ data: new Uint8Array(4).fill(255), width: 1, height: 1 }));
  const stray = store.addImage('me', encodePng({ data: new Uint8Array(4).fill(255), width: 1, height: 1 }));
  store.save({ account: 'me', name: 'pro', useFor: 'work', fields: { name: 'A', photo: { id: kept, width: 2, height: 2 } }, html: '<b>A</b>', text: 'A' });
  assert.equal(store.purge(), 0, 'too recent');
  now += 3 * 24 * 60 * 60 * 1000;
  assert.equal(store.purge([waiting]), 1);
  assert.ok(store.image(kept));
  assert.ok(store.image(waiting));
  assert.equal(store.image(stray), undefined);
  assert.equal(store.image('../../etc/passwd'), undefined);
});
