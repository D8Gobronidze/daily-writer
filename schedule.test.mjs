import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planFor, slotTime, styleOn } from './schedule.mjs';

const at = (iso) => new Date(iso);

test('10 AM Eastern, in winter and in summer', () => {
  assert.equal(slotTime('2027-01-05').toISOString(), '2027-01-05T15:00:00.000Z');
  assert.equal(slotTime('2027-07-06').toISOString(), '2027-07-06T14:00:00.000Z');
  // The clocks change on Sunday 2027-03-14.
  assert.equal(slotTime('2027-03-11').toISOString(), '2027-03-11T15:00:00.000Z');
  assert.equal(slotTime('2027-03-16').toISOString(), '2027-03-16T14:00:00.000Z');
});

test('Tuesdays answer a question; Thursdays take turns, with one myth post a month', () => {
  assert.equal(styleOn('2027-01-05'), 'question');
  assert.deepEqual(['2027-01-07', '2027-01-14', '2027-01-21', '2027-01-28', '2027-02-04'].map(styleOn), ['myth', 'standard', 'refresh', 'standard', 'myth']);
  assert.equal(styleOn('2026-12-31'), 'refresh'); // a fifth Thursday
  assert.deepEqual(['2027-01-04', '2027-01-06', '2027-01-08', '2027-01-09', '2027-01-10'].map(styleOn), [null, null, null, null, null]);
});

test('a post is written the day before and waits for its time', () => {
  assert.equal(planFor([], at('2027-01-04T09:59:00Z')), null); // Monday 4:59 AM
  const plan = planFor([], at('2027-01-04T10:00:00Z')); // Monday 5 AM
  assert.deepEqual([plan.at.toISOString(), plan.style, plan.late], ['2027-01-05T15:00:00.000Z', 'question', false]);
  assert.equal(planFor([], at('2027-01-09T15:00:00Z')), null); // Saturday
});

test('one post per time: a second try writes nothing', () => {
  const monday = [{ createdAt: '2027-01-04T16:30:00Z' }];
  assert.equal(planFor(monday, at('2027-01-04T19:00:00Z')), null);
  assert.equal(planFor(monday, at('2027-01-05T15:01:00Z')), null);
  assert.equal(planFor(monday, at('2027-01-06T16:00:00Z')).style, 'myth'); // Wednesday, for Thursday
});

test('a refresh counts as that day\'s post', () => {
  const runs = [{ createdAt: '2026-11-08T21:00:00Z', refreshedAt: '2027-01-20T16:00:00Z' }];
  assert.equal(planFor(runs, at('2027-01-20T19:00:00Z')), null);
  assert.equal(planFor([{ createdAt: '2026-11-08T21:00:00Z', refreshedAt: null }], at('2027-01-20T19:00:00Z')).style, 'refresh');
});

test('a missed time is made up the same day, not later', () => {
  assert.equal(planFor([], at('2027-01-06T01:30:00Z')).late, true); // Tuesday 8:30 PM
  assert.equal(planFor([], at('2027-01-06T05:00:00Z')), null); // Wednesday midnight
  // A late Tuesday post doesn't use up Thursday's.
  assert.equal(planFor([{ createdAt: '2027-01-06T04:50:00Z' }], at('2027-01-06T16:00:00Z')).style, 'myth');
});
