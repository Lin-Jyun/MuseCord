import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPublicChannelId } from '../../src/publicChannels.ts';

const GUILD = '4110000000000000001';
const CATEGORY = '4130000000000000003';
const CHANNEL = '4120000000000000002';
const guilds = [{ id: GUILD, name: '測試伺服器' }];
const categories = [{ id: CATEGORY, guild_id: GUILD, name: '文字頻道' }];

test('public channel hint: a server ID is flagged with the server name', () => {
  const r = checkPublicChannelId(GUILD, guilds, [], categories);
  assert.equal(r?.kind, 'guild');
  assert.match(r!.message, /測試伺服器/);
  assert.match(r!.message, /伺服器 ID/);
});

test('public channel hint: an allowlisted server the bot has not reported is flagged too', () => {
  assert.equal(checkPublicChannelId(GUILD, [], [GUILD], [])?.kind, 'guild');
});

test('public channel hint: a category ID is flagged with the category name', () => {
  const r = checkPublicChannelId(CATEGORY, guilds, [GUILD], categories);
  assert.equal(r?.kind, 'category');
  assert.match(r!.message, /文字頻道/);
  assert.match(r!.message, /類別/);
});

test('public channel hint: real or unknown channel IDs pass', () => {
  assert.equal(checkPublicChannelId(CHANNEL, guilds, [GUILD], categories), null);
  assert.equal(checkPublicChannelId(CATEGORY, guilds, [GUILD], []), null, 'old daemon without category data');
});
