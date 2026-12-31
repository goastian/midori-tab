import assert from 'node:assert/strict'
import test from 'node:test'

import AdsService, {
  REWARDS_INTEREST_STATE_KEY,
  VISITOR_ID_KEY,
  impressionRetryDelayMs,
  isDecisionActive,
  retryAfterDelayMs,
} from '../src/services/AdsService.js'

function memoryStorage(seed = {}) {
  const state = { ...seed }
  return {
    state,
    async get(key) {
      return Object.prototype.hasOwnProperty.call(state, key) ? state[key] : null
    },
    async set(key, value) {
      state[key] = value
    },
    async remove(key) {
      delete state[key]
    },
    async keys() {
      return Object.keys(state)
    },
  }
}

function makeFetch(responses) {
  const calls = []
  const queue = [...responses]
  const fn = async (url, opts = {}) => {
    calls.push({ url: String(url), opts })
    const next = queue.shift()
    if (!next) throw new Error('no more responses queued')
    if (next instanceof Error) throw next
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: new Headers(next.headers),
      async json() {
        return next.body
      },
      body: null,
    }
  }
  fn.calls = calls
  return fn
}

function makeService(options = {}) {
  const storage = options.storage || memoryStorage()
  const fetchFn = options.fetchFn || makeFetch([])
  return {
    storage,
    fetchFn,
    service: new AdsService({
      baseUrl: 'https://ads.astian.org',
      storage,
      fetchFn,
      now: options.now || (() => Date.now()),
      sleepFn: options.sleepFn || (async () => {}),
      ...options.extra,
    }),
  }
}

test('fetchNewTabAds returns a fresh signed decision', async () => {
  const { storage, fetchFn, service } = makeService({
    fetchFn: makeFetch([{ status: 200, body: fakeAdResponse() }]),
  })

  const result = await service.fetchNewTabAds({ device_type: 'desktop', country: 'US', language: 'en' })

  assert.equal(result.source, 'fresh')
  assert.equal(result.ad.ad_id, 42)
  assert.ok(Number.isFinite(result.latency_ms))
  assert.equal(fetchFn.calls.length, 1)
  assert.match(fetchFn.calls[0].url, /\/api\/v1\/ads\/newtab\?/)
  assert.match(fetchFn.calls[0].url, /device_type=desktop/)
  assert.equal(new URL(fetchFn.calls[0].url).searchParams.has('country'), false)
  assert.match(fetchFn.calls[0].url, /language=en/)
})

function fakeAdResponse(overrides = {}) {
  return {
    contract_version: 'ads-channel-v1',
    format_id: 'newtab_icon_v1',
    channel: 'midori_tab',
    placement: 'new_tab',
    ad_id: 42,
    title: 'Private Search',
    icon_url: 'https://ads.astian.org/img/icon.png',
    image_url: 'https://ads.astian.org/img/icon.png',
    destination_url: 'https://ads.astian.org/api/v1/ads/click/abc',
    impression_token: 'jwt-token',
    attribution_token: 'attr-token',
    opportunity_id: 'opp-1',
    request_id: 'req-1',
    decision_id: 'dec-1',
    expires_at: Math.floor((Date.now() + 60 * 60 * 1000) / 1000),
    disclosure_required: true,
    sponsor_label: 'Sponsored',
    billing: {
      model: 'vcpm',
      funding_type: 'prepaid',
      amount_micros: 1_000_000,
      currency: 'USD',
    },
    transparency: {
      data_used: ['browsing_history'],
      frequency_cap_per_day: 3,
      feedback_enabled: true,
      legacy: false,
    },
    ...overrides,
  }
}

for (const [model, scope] of [['cpa', 'confirmed_action'], ['cpi', 'confirmed_acquisition']]) {
  test(`result pilot negotiates and validates ${model} decisions`, async () => {
    const payload = fakeAdResponse({
      contract_version: 'ads-channel-v2',
      ...(model === 'cpi' ? { attribution_token: null, destination: { type: 'app_landing', platform: 'android' } } : {}),
      billing: {
        model, currency: 'USD', amount_micros: 100_001, funding_type: 'prepaid',
        charge_scope: scope, impression_charge_micros: 0, click_charge_micros: 0,
      },
    })
    const { service, fetchFn } = makeService({
      extra: { resultPilot: true },
      fetchFn: makeFetch([
        { status: 200, body: payload },
        { status: 200, body: { ...payload, billing: { ...payload.billing, click_charge_micros: 1 } } },
      ]),
    })
    const first = await service.fetchNewTabAds()
    assert.equal(first.ad?.billing.model, model)
    assert.equal(fetchFn.calls[0].opts.headers['X-Ads-Contract'], 'ads-channel-v2')
    assert.equal(fetchFn.calls[0].opts.headers['X-Ads-Billing-Models'], 'vcpm,cpa,cpi')
    assert.equal(fetchFn.calls[0].opts.headers['X-Ads-Platform'], 'web')
    assert.equal((await service.fetchNewTabAds()).ad, null)

    const legacy = makeService({ fetchFn: makeFetch([{ status: 200, body: payload }]) })
    assert.equal((await legacy.service.fetchNewTabAds()).ad, null)
  })
}

test('fetchNewTabAds persists a visitor id used on the request', async () => {
  const storage = memoryStorage()
  const fetchFn = makeFetch([{ status: 200, body: fakeAdResponse() }])
  const service = new AdsService({
    baseUrl: 'https://ads.astian.org',
    storage,
    fetchFn,
  })

  await service.fetchNewTabAds()
  const visitorId = storage.state[VISITOR_ID_KEY]
  assert.ok(typeof visitorId === 'string' && visitorId.length > 10)
  assert.match(fetchFn.calls[0].url, new RegExp(`visitor_id=${visitorId}`))
})

test('fetchNewTabAds attaches the active Midori Rewards token to the ad decision request', async () => {
  const storage = memoryStorage({
    [REWARDS_INTEREST_STATE_KEY]: { status: 'active', rewardToken: 'reward-token' },
  })
  const fetchFn = makeFetch([{ status: 200, body: fakeAdResponse() }])
  const service = new AdsService({ baseUrl: 'https://ads.astian.org', storage, fetchFn })

  await service.fetchNewTabAds()

  assert.equal(fetchFn.calls[0].opts.headers['X-Wallet-Token'], 'reward-token')
})

test('fetchNewTabAds returns null ad with source none on 204', async () => {
  const { service, fetchFn } = makeService({
    fetchFn: makeFetch([{ status: 204, body: null }]),
  })

  const result = await service.fetchNewTabAds()

  assert.equal(result.source, 'none')
  assert.equal(result.ad, null)
})

test('fetchNewTabAds returns none when no campaign is available', async () => {
  const { service, fetchFn } = makeService({
    fetchFn: makeFetch([{ status: 404, body: { message: 'No ad' } }]),
  })

  const result = await service.fetchNewTabAds()

  assert.equal(result.source, 'none')
  assert.equal(result.ad, null)
})

test('fetchNewTabAds reports an error without blocking on network failure', async () => {
  const { service } = makeService({
    fetchFn: makeFetch([new Error('offline')]),
  })

  const result = await service.fetchNewTabAds()

  assert.equal(result.source, 'error')
  assert.equal(result.ad, null)
  assert.ok(typeof result.error === 'string')
})

test('fetchNewTabAds rejects malformed responses that fail the contract', async () => {
  const { service } = makeService({
    fetchFn: makeFetch([{ status: 200, body: { contract_version: 'ads-channel-v1', title: 'broken' } }]),
  })

  const result = await service.fetchNewTabAds()

  assert.equal(result.source, 'none')
  assert.equal(result.ad, null)
})

test('isDecisionActive gates expired decisions with an expiry safety margin', () => {
  // now() is ms; expires_at is in seconds (the service multiplies it by 1000).
  const now = () => 1_000_000

  assert.equal(
    isDecisionActive({ expires_at: 1031 }, now, 30_000),
    true,
  )
  assert.equal(
    isDecisionActive({ expires_at: 1029 }, now, 30_000),
    false,
  )
})

test('retryAfterDelayMs parses header seconds and HTTP dates', () => {
  const now = () => Date.now()
  const seconds = retryAfterDelayMs({
    headers: { get: () => '3' },
  }, now)
  assert.ok(Number.isFinite(seconds) && seconds >= 2000 && seconds <= 5000)

  const dateHeader = retryAfterDelayMs({
    headers: { get: () => new Date(now() + 4000).toUTCString() },
  }, now)
  assert.ok(Number.isFinite(dateHeader) && dateHeader >= 3000 && dateHeader <= 5000)

  const missing = retryAfterDelayMs({ headers: { get: () => null } }, now)
  assert.equal(missing, null)
})

test('impressionRetryDelayMs applies exponential backoff with jitter', () => {
  const random = () => 0
  const backoff = impressionRetryDelayMs({ attempt: 3, random })
  assert.ok(backoff >= 50 && backoff <= 5000)
  const fast = impressionRetryDelayMs({ attempt: 1, random: () => 0.5 })
  assert.ok(fast >= 50 && fast <= 5000)
})

test('trackImpression POSTs the signed decision once with keepalive', async () => {
  const { fetchFn, service } = makeService({
    fetchFn: makeFetch([{ status: 200, body: null }]),
  })
  const ad = fakeAdResponse()

  const accepted = await service.trackImpression('jwt-token', {
    expiresAt: ad.expires_at,
  })

  assert.equal(accepted, true)
  assert.equal(fetchFn.calls.length, 1)
  assert.equal(fetchFn.calls[0].opts.method, 'POST')
  assert.match(fetchFn.calls[0].url, /\/api\/v1\/ads\/impression$/)
  assert.equal(fetchFn.calls[0].opts.keepalive, true)
})

test('trackImpression does not fire when the decision is expired', async () => {
  const { fetchFn, service } = makeService({
    fetchFn: makeFetch([{ status: 200, body: null }]),
  })
  const expired = Math.floor((Date.now() - 60 * 60 * 1000) / 1000)

  const accepted = await service.trackImpression('jwt-token', { expiresAt: expired })

  assert.equal(accepted, false)
  assert.equal(fetchFn.calls.length, 0)
})

test('trackClientEvent only accepts the allow-listed event types', async () => {
  const { fetchFn, service } = makeService({
    fetchFn: makeFetch([{ status: 200, body: null }]),
  })
  const ad = fakeAdResponse()

  const invalid = await service.trackClientEvent('nope', 'jwt-token', { expiresAt: ad.expires_at })
  assert.equal(invalid, false)
  assert.equal(fetchFn.calls.length, 0)

  const valid = await service.trackClientEvent('ad_dismissed', 'jwt-token', { expiresAt: ad.expires_at })
  assert.equal(valid, true)
  assert.equal(fetchFn.calls.length, 1)
  assert.match(fetchFn.calls[0].url, /\/api\/v1\/ads\/client-event$/)
})


test('catalog revalidation and lease renewal retain only the creative between exposures', async () => {
  const key = 'midori'
  const bookmark = { key, title: 'Midori', url: 'https://example.org', icon_url: 'https://ads.astian.org/icon',
    category: 'general', default: true, suggested: true }
  const version = 'a'.repeat(64)
  const first = fakeAdResponse({ creative_version: version, creative_contract: 'ads-creative-v1', bookmark_key: key })
  const compact = { contract_version: first.contract_version, ad_id: first.ad_id, creative_contract: first.creative_contract,
    creative_version: version, creative_unchanged: true, decision_id: 'dec-2', impression_token: 'token-2',
    attribution_token: 'attr-2', opportunity_id: 'opp-2', request_id: 'req-2', expires_at: first.expires_at,
    billing: first.billing, transparency: first.transparency, destination_url: first.destination_url }
  const changed = { ...first, title: 'Changed', creative_version: 'b'.repeat(64), decision_id: 'dec-3',
    impression_token: 'token-3' }
  const { service, fetchFn, storage } = makeService({ fetchFn: makeFetch([
    { status: 200, headers: { ETag: '"one"' }, body: { contract_version: 'ads-bookmarks-v1', bookmarks: [bookmark] } },
    { status: 304 }, { status: 200, body: first }, { status: 200, body: compact }, { status: 200, body: changed },
  ]) })
  const catalog = await service.fetchBookmarkCatalog()
  assert.deepEqual(await service.fetchBookmarkCatalog(), catalog)
  assert.equal(fetchFn.calls[1].opts.headers['If-None-Match'], '"one"')
  const results = []
  for (let i = 0; i < 3; i++) results.push(await service.fetchNewTabAds({ bookmark_key: key }))
  assert.deepEqual(results.map(result => result.ad.decision_id), ['dec-1', 'dec-2', 'dec-3'])
  assert.deepEqual(results.map(result => result.ad.title), [first.title, first.title, 'Changed'])
  assert.deepEqual(results.map(result => result.source), ['fresh', 'cached', 'fresh'])
  assert.deepEqual(fetchFn.calls.slice(2).map(call => [new URL(call.url).pathname.split('/').pop(), call.opts.method]),
    [['newtab', 'GET'], ['lease', 'POST'], ['lease', 'POST']])
  assert.equal(JSON.parse(fetchFn.calls[3].opts.body).creative_version, version)
  assert.doesNotMatch(JSON.stringify(storage.state), /decision_id|impression_token/)
})

for (const status of [429, 503]) {
  test(`interaction retries ${status} after the server delay with the same ID`, async () => {
    const sleeps = []
    const { service, fetchFn } = makeService({ fetchFn: makeFetch([
      { status, headers: { 'Retry-After': '9' } }, { status: 201 },
    ]), sleepFn: async ms => sleeps.push(ms) })
    assert.equal(await service.trackBookmarkAction(fakeAdResponse(), 'bookmark_removed'), true)
    assert.deepEqual(sleeps, [9000])
    assert.equal(fetchFn.calls[0].opts.body, fetchFn.calls[1].opts.body)
    assert.ok(JSON.parse(fetchFn.calls[0].opts.body).event_id)
  })
}

test('permanent errors and Retry-After beyond the lease make a single event attempt', async () => {
  for (const reply of [{ status: 422 }, { status: 429, headers: { 'Retry-After': '99999' } }]) {
    const { service, fetchFn } = makeService({ fetchFn: makeFetch([reply]) })
    assert.equal(await service.trackImpression('token', { expiresAt: fakeAdResponse().expires_at }), false)
    assert.equal(fetchFn.calls.length, 1)
  }
})

test('delivery retries rejected requests with identical visitor context and stops on 403', async () => {
  for (const status of [429, 503]) {
    const sleeps = []
    const { service, fetchFn } = makeService({ fetchFn: makeFetch([
      { status, headers: { 'Retry-After': '2' } }, { status: 204 },
    ]), sleepFn: async ms => sleeps.push(ms) })
    assert.equal((await service.fetchNewTabAds({ bookmark_key: 'one' })).source, 'none')
    assert.deepEqual(sleeps, [2000])
    assert.equal(fetchFn.calls[0].url, fetchFn.calls[1].url)
  }
  const { service, fetchFn } = makeService({ fetchFn: makeFetch([{ status: 403 }]) })
  assert.equal((await service.fetchNewTabAds()).source, 'error')
  assert.equal(fetchFn.calls.length, 1)
})
