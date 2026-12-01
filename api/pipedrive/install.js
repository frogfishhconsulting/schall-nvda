// Branded install link: https://intc.schallfirm.com/api/pipedrive/install
// Sends the firm's admin to Pipedrive's approval screen for our private app.
const { REDIRECT_URI } = require('../../lib/pipedrive');
module.exports = (req, res) => {
  if (!process.env.PIPEDRIVE_CLIENT_ID) return res.status(500).send('Not configured');
  const url = 'https://oauth.pipedrive.com/oauth/authorize?' + new URLSearchParams({
    client_id: process.env.PIPEDRIVE_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
  }).toString();
  res.setHeader('Location', url);
  res.status(302).end();
};
