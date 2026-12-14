// Hourly ad spend sync (Vercel Schedules, private function target: no public URL).
// Pulls the last 3 days from Google Ads and Meta into Redis. Backfill is the admin's "Sync now" button.
const { handleSchedule } = require('@vercel/schedules');
const adspend = require('../lib/adspend');

exports.POST = handleSchedule(async (meta) => {
  const status = await adspend.sync(3);
  console.log('[spend-sync]', meta.executionId, JSON.stringify(status));
});
