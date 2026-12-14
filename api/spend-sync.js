// Hourly sync (Vercel Schedules, private function target: no public URL):
// ad spend from Google Ads + Meta, calls from CallRail (last 3 days), Calendly booking status.
// Backfill is the admin's "Sync now" button (90 days).
const { handleSchedule } = require('@vercel/schedules');
const adspend = require('../lib/adspend');
const callrail = require('../lib/callrail');
const calendly = require('../lib/calendly');

exports.POST = handleSchedule(async (meta) => {
  const [spend, calls, cal] = await Promise.all([adspend.sync(3), callrail.sync(3), calendly.refresh()]);
  console.log('[spend-sync]', meta.executionId, JSON.stringify({ ...spend, callrail: calls, calendly: cal }));
});
