// Tells people outside the app about an alarm by sending JSON to a web address.
function createAlarmWebhook({ url, logger, fetchImpl = fetch, timeoutMs = 5000 }) {
  return async (alarm) => {
    if (!url) return false;
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(alarm),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return true;
    } catch (error) {
      // The address can contain a secret, so it is never logged.
      logger.error({ component: 'alarm', reason: error.name === 'Error' ? error.message : error.name }, 'the alarm could not be sent');
      return false;
    }
  };
}

module.exports = { createAlarmWebhook };
