// Hourly sync (Vercel Schedules, private function target: no public URL):
// ad spend from Google Ads + Meta, and calls from CallRail, last 3 days each.
// Backfill is the admin's "Sync now" button (90 days).
const { handleSchedule } = require('@vercel/schedules');
const adspend = require('../lib/adspend');
const callrail = require('../lib/callrail');

exports.POST = handleSchedule(async (meta) => {
  const [spend, calls] = await Promise.all([adspend.sync(3), callrail.sync(3)]);
  console.log('[spend-sync]', meta.executionId, JSON.stringify({ ...spend, callrail: calls }));
});
