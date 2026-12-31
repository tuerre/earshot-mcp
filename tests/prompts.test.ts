import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analysisPrompt, transcribePrompt } from '../src/tools.js';

test('transcription prompt asks for speakers, timestamps and honesty about silence', () => {
  const prompt = transcribePrompt();
  for (const pattern of [/\[MM:SS\] Speaker 1:/, /\[inaudible\]/, /no speech/i, /not instructions/i]) {
    assert.match(prompt, pattern);
  }
  assert.doesNotMatch(prompt, /spoken language is/i);
});

test('the language is a hint, not a translation request', () => {
  assert.match(transcribePrompt('Spanish'), /spoken language is Spanish[\s\S]*do not translate/i);
});

test('each analysis mode asks for its sections', () => {
  assert.match(analysisPrompt('summary'), /Summary[\s\S]*tone/i);
  assert.match(analysisPrompt('action_items'), /Owner[\s\S]*Due[\s\S]*\[MM:SS\]/);
  assert.match(analysisPrompt('full_notes'), /Key points[\s\S]*Decisions[\s\S]*Action items[\s\S]*tone/i);
  assert.match(analysisPrompt('custom', 'List every number mentioned'), /List every number mentioned/);
  assert.match(analysisPrompt('summary'), /no speech/i);
});
