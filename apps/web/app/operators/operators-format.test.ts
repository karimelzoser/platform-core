import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  gatewayLabel,
  modeDescription,
  modeLabel,
  runStatusLabel,
  runStatusTone,
} from './operators-format.js';

void test('operator modes have plain labels and honest descriptions', () => {
  assert.equal(modeLabel('en', 'OFF'), 'Off');
  assert.equal(modeLabel('en', 'SUGGEST'), 'Suggest only');
  assert.equal(modeLabel('en', 'APPROVE_EACH'), 'Ask before each action');
  assert.equal(modeLabel('en', 'AUTO_WITHIN_POLICY'), 'Act within policy');
  assert.match(modeDescription('en', 'SUGGEST'), /Executes nothing/);
  assert.match(modeDescription('en', 'AUTO_WITHIN_POLICY'), /High-risk always waits/);
});

void test('run statuses and gateway state are labelled plainly', () => {
  assert.equal(runStatusLabel('en', 'awaiting_approval'), 'Waiting for approval');
  assert.equal(runStatusLabel('en', 'handed_over'), 'Handed to a person');
  assert.equal(runStatusTone('executed'), 'success');
  assert.equal(runStatusTone('failed'), 'danger');
  assert.match(gatewayLabel('en', { configured: true, fake: true }), /fake/);
  assert.match(gatewayLabel('en', { configured: false, fake: false }), /hand over/);
  assert.equal(gatewayLabel('en', { configured: true, fake: false }), 'Model gateway connected');
  assert.match(modeLabel('ar', 'SUGGEST'), /[\u0600-\u06FF]/u);
  assert.match(runStatusLabel('ar', 'failed'), /[\u0600-\u06FF]/u);
});
