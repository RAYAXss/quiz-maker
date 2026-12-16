'use strict';

// Vercel serverless entry point: every /api/* request is rewritten here (see vercel.json).
const { createApp } = require('../app');

module.exports = createApp();
