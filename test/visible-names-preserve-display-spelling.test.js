'use strict';
const assert = require('node:assert/strict');
const { oauthConsent } = require('../server/views');
const render = display_name => oauthConsent({ client: { name: 'Example' }, share: { host: 'example.test' }, viewer: { username: 'alex', display_name }, fields: { redirect_uri: 'https://example.test/callback' } });
assert.match(render('Alex'), /as @Alex\./);
assert.match(render(null), /as @alex\./);
assert.match(render('<Alex>'), /as @&lt;Alex&gt;\./);
console.log('Visible names preserve display spelling and lowercase addresses');
