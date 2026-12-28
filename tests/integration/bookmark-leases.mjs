// Build the Chrome extension first, then run node --test tests/integration/bookmark-leases.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { openContextWithRetry } from '../../scripts/measure-newtab.mjs';

test('a bookmark leaving and re-entering the viewport requests a new lease', async () => {
  const session = await openContextWithRetry({ engine: 'chromium',
    chromiumArgs: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost'] });
  try {
    const origin = 'https://ads.astian.org';
    const icon = origin + '/test-icon.png';
    const initialVersion = 'a'.repeat(64);
    const calls = [];
    let decisions = 0;
    const page = await session.context.newPage();
    await page.route(/^https?:/, async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin || !url.pathname.startsWith('/api/v1/ads/')) return route.abort();
      const path = url.pathname.slice('/api/v1/ads/'.length);
      const body = req.postDataJSON();
      const headers = await req.allHeaders();
      calls.push({ path, body, headers });
      if (path === 'newtab/catalog') {
        if (headers['if-none-match'] === '"bookmarks"') return route.fulfill({ status: 304 });
        return route.fulfill({ headers: { ETag: '"bookmarks"', 'Content-Type': 'application/json' },
          json: { contract_version: 'ads-bookmarks-v1', bookmarks: [{ key: 'fase1', title: 'Catalog',
            url: 'https://example.org', icon_url: icon, default: true, suggested: true, category: 'general' }] } });
      }
      if (path === 'newtab' || path === 'newtab/lease') {
        decisions++;
        const same = decisions === 2;
        return route.fulfill({ json: { contract_version: 'ads-channel-v1', ad_id: 42,
          creative_contract: 'ads-creative-v1', creative_unchanged: same, creative_version: decisions < 3 ? initialVersion : 'b'.repeat(64),
          decision_id: 'decision-' + decisions, opportunity_id: 'opportunity-' + decisions,
          request_id: 'request-' + decisions, impression_token: 'token-' + decisions, attribution_token: 'attr-' + decisions,
          expires_at: Math.floor(Date.now() / 1000) + 3600, destination_url: origin + '/api/v1/ads/click/test',
          billing: { model: 'vcpm', funding_type: 'house', amount_micros: 0, currency: 'USD' }, transparency: null,
          ...(same ? {} : { title: decisions === 1 ? 'First creative' : 'Updated creative', icon_url: icon, image_url: icon,
            bookmark_key: 'fase1', placement: 'new_tab', channel: 'midori_tab', format_id: 'newtab_icon_v1',
            disclosure_required: false, sponsor_label: null }) } });
      }
      return route.fulfill({ status: 201, json: {} });
    });
    const card = page.locator('[data-ads-bookmark="fase1"]');
    const impression = token => page.waitForRequest(req => req.url().endsWith('/ads/impression') && req.postDataJSON()?.impression_token === token);
    const ended = token => page.waitForRequest(req => req.url().endsWith('/ads/interaction') && req.postDataJSON()?.impression_token === token);
    const first = impression('token-1');
    await page.goto(session.url);
    await first;
    for (const i of [1, 2]) {
      const finish = ended('token-' + i);
      await card.evaluate(el => { el.style.transform = 'translateY(400vh)'; });
      await finish;
      const next = impression('token-' + (i + 1));
      await card.evaluate(el => { el.style.transform = ''; });
      await next;
    }
    assert.equal(await card.locator('.speed-dial-title').textContent(), 'Updated creative');
    assert.equal(decisions, 3);
    const leases = calls.filter(c => c.path === 'newtab/lease');
    assert.deepEqual(leases.map(c => c.body.creative_version), [initialVersion, initialVersion]);
    assert.equal(calls.filter(c => c.path === 'newtab/catalog').length, 1);
    assert.equal(new Set(calls.filter(c => c.path === 'interaction').map(c => c.body.event_id)).size, 2);
    const revalidated = page.waitForResponse(res => res.url().includes('/newtab/catalog?') && res.status() === 304);
    await page.reload();
    await revalidated;
    assert.equal(calls.filter(c => c.path === 'newtab/catalog').length, 2);
  } finally { await session.close(); }
});
