// The Slack webhook URL from env. Tolerates a pasted "Sample curl request" or stray quotes/spaces
// by pulling out the https://hooks.slack.com/services/... part.
module.exports = function slackUrl() {
  const raw = String(process.env.SLACK_WEBHOOK_URL || '');
  const m = /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/.exec(raw);
  return m ? m[0] : '';
};
