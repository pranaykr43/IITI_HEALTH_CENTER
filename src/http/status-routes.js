const express = require('express');
const { present } = require('../services/status-presenter');

function createStatusRouter({ monitor, clinicTimeZone }) {
  const router = express.Router();
  const view = () => ({ status: present(monitor.report(), clinicTimeZone) });
  router.get('/status', (req, res) => res.set('Cache-Control', 'no-store').render('status', { title: 'Live status', ...view() }));
  // The same content without the page around it, for the automatic refresh.
  router.get('/status/live', (req, res) => res.set('Cache-Control', 'no-store').render('partials/status-live', view()));
  return router;
}

module.exports = { createStatusRouter };
