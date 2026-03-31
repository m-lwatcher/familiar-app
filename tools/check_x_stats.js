/**
 * Tool: check_x_stats
 * Description: Check Quirk's X account stats (followers, tweets, likes)
 * Created: 2026-03-28
 */

const { execSync } = require('child_process');

module.exports = {
  name: 'check_x_stats',
  description: "Check X account stats (followers, tweets, likes)",

  async run(user, args = {}) {
    const handle = args.handle || 'quirky_qui70435';
    const result = execSync(
      `/home/linuxbrew/.linuxbrew/bin/xurl /2/users/by/username/${handle}?user.fields=public_metrics`,
      { timeout: 10000 }
    ).toString();
    const data = JSON.parse(result);
    return data.data?.public_metrics || {};
  }
};
