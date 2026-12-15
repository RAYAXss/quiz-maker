'use strict';

/* Local server: same API as on Vercel, plus the static pages. `npm start` */

const path = require('path');
const express = require('express');
const { createApp } = require('./app');
const pages = require('./routes.json');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC = path.join(__dirname, 'public');

const app = createApp();

// Same page rewrites as vercel.json.
for (const [route, file] of Object.entries(pages)) {
  app.get(route, (req, res) => res.sendFile(path.join(PUBLIC, file)));
}
app.use(express.static(PUBLIC, { extensions: ['html'] }));

if (require.main === module) {
  if (!process.env.ADMIN_PASSWORD) console.warn('⚠  ADMIN_PASSWORD non défini : le mot de passe admin est « admin ».');
  app.listen(PORT, () => console.log(`Quiz prêt sur http://localhost:${PORT}  (animateur : /admin)`));
}

module.exports = app;
