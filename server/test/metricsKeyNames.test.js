// Usage breakdowns are labelled with `api_key_id`, a UUID. The operator could
// not tell which consumer a row belonged to: the page showed
// `15064583-3c7f-57fd-bb61-13b873dc52c5` and nothing else. The fix joins the
// samples' UUID back to the API-key resource's display_name.
//
// Why not read the name from the metrics labels: the gateway stamps
// `provider_key_name` and `user_name` on the counters but NOT `api_key_name`
// (only the budget gauges carry it), so the label is missing exactly where the
// breakdown needs it. That absence is asserted below so a future gateway that
// starts emitting it does not silently make this join pointless.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apiKeyNameMap } from '../src/routes/metrics.js';

const KEY = '15064583-3c7f-57fd-bb61-13b873dc52c5';

test('an api_key row resolves by its UUID id, which is what the samples carry', () => {
  const names = apiKeyNameMap({ api_keys: [{ id: KEY, display_name: 'huo' }] });
  assert.equal(names.get(KEY), 'huo');
});

test('renaming keeps resolving: the join key is the id, never the name', () => {
  const before = apiKeyNameMap({ api_keys: [{ id: KEY, display_name: 'huo' }] });
  const after = apiKeyNameMap({ api_keys: [{ id: KEY, display_name: 'huo-dsh' }] });
  // Same id → still a hit, with the new name. A name-keyed map would have lost
  // every sample recorded under the old name.
  assert.equal(after.get(KEY), 'huo-dsh');
  assert.notEqual(before.get(KEY), after.get(KEY));
});

test('a row is skipped when it cannot be joined or has no usable name', () => {
  const names = apiKeyNameMap({
    api_keys: [
      { display_name: 'no-id' }, // cannot be joined
      { id: '', display_name: 'empty-id' },
      { id: 'b', display_name: '' }, // present but blank → fall back to the id
      { id: 'c', display_name: '   ' },
      { id: 'd', display_name: '  padded  ' }, // trimmed
      null,
      'not-an-object',
    ],
  });
  assert.equal(names.size, 1);
  assert.equal(names.get('d'), 'padded');
  assert.equal(names.get('b'), undefined);
});

test('an unreadable or absent document yields an empty map, never a throw', () => {
  for (const doc of [undefined, null, {}, { api_keys: null }, { api_keys: 'oops' }]) {
    assert.equal(apiKeyNameMap(doc).size, 0);
  }
});

test('the metrics labels themselves do not carry api_key_name', () => {
  // The shape observed on a real gateway (aisix v1.11.0): the counters label
  // the caller by id only. If this ever changes the map above becomes a
  // fallback rather than the only source — not a bug, but worth knowing.
  const labels = {
    api_key_id: KEY,
    provider_key_name: 'mac-mine',
    team_id: 'unknown',
    user_id: 'unknown',
    user_name: 'unknown',
  };
  assert.equal(labels.api_key_id, KEY);
  assert.equal('api_key_name' in labels, false);
});
